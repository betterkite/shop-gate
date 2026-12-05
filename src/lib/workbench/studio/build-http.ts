import { after } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db/client';
import { createApplicationGenerationRuntime } from '@/lib/generation/generation-runtime';
import { quotaErrorResponse } from '@/lib/quota/http';
import { QuotaExceededError } from '@/lib/quota/service';
import { PiAgentGenerationDispatchSession } from '@/lib/services/pi-agent-generation-dispatch-session';
import {
  PiAgentGenerationDispatchError,
  reconcileExpiredPiAgentGenerationJobs,
} from '@/lib/services/pi-agent-generation-dispatch-store';
import { requireWorkbenchAccess, WorkbenchProblem, workbenchError } from '../access';
import { limitedBody } from '../connections/bounded-text';
import { invalidBrowserMutation } from '../request-origin';
import { queryObject } from '../projects/contracts';
import { scopeQuery } from './contracts';
import { studioAccess } from './http';
import { readDraft, missing } from './store';
import { buildCommand } from './build-contract';
import { admitBuild, buildHistory } from './build-store';
import { reconcileStudioBuildUsage } from './build-accounting';

const headers = { 'Cache-Control': 'private, no-store' };
const listQuery = scopeQuery.extend({
  appId: z.uuid(),
  offset: z.coerce.number().int().min(0).max(1000000).default(0),
});
const resume = z.strictObject({ action: z.literal('resume'), appId: z.uuid(), requestId: z.uuid() });
const command = z.union([buildCommand, resume]);

async function launchInline(projectId: string, requestId: string) {
  const job = await prisma.agentGenerationJob.findUnique({
    where: { requestId_projectId: { requestId, projectId } },
    select: { id: true, status: true, executionEnvelope: true, selectedModel: true, cliPreference: true },
  });
  if (!job || !['pending', 'retry_wait'].includes(job.status)) return;
  let session: PiAgentGenerationDispatchSession;
  try {
    session = await PiAgentGenerationDispatchSession.claimExisting({ projectId, requestId });
  } catch (e) {
    if (
      e instanceof QuotaExceededError ||
      (e instanceof PiAgentGenerationDispatchError &&
        [
          'GENERATION_PROJECT_BUSY',
          'GENERATION_DISPATCH_BUSY',
          'GENERATION_DISPATCH_CONFLICT',
          'GENERATION_DISPATCH_NOT_AVAILABLE',
          'GENERATION_DISPATCH_TERMINAL',
          'GENERATION_DISPATCH_CANCELLED',
        ].includes(e.code))
    )
      return;
    throw e;
  }
  try {
    await session.run(() =>
      createApplicationGenerationRuntime().execute({ ...job, jobId: job.id, projectId, requestId }),
    );
  } finally {
    session.dispose();
  }
}

export async function listBuilds(req: Request) {
  try {
    const q = listQuery.parse(queryObject(new URL(req.url).searchParams));
    const scope = await studioAccess(req.headers, q.workspace_id, 'read');
    await readDraft(req.headers, scope, q.appId);
    return Response.json(await buildHistory(scope, q.appId, q.offset), { headers });
  } catch (e) {
    return workbenchError(e);
  }
}

export async function submitBuild(req: Request) {
  try {
    if (invalidBrowserMutation(req)) throw new WorkbenchProblem(403, '请求来源无效。');
    const q = scopeQuery.parse(queryObject(new URL(req.url).searchParams));
    const scope = await studioAccess(req.headers, q.workspace_id, 'run');
    await requireWorkbenchAccess(req.headers, q.workspace_id, 'edit');
    if (req.headers.get('content-type')?.split(';')[0].trim() !== 'application/json')
      throw new WorkbenchProblem(415, '请提交 JSON 内容。');
    let raw: string;
    try {
      raw = await limitedBody(req, 224 * 1024);
    } catch (e) {
      if (e instanceof RangeError) throw new WorkbenchProblem(413, '请求内容过大。');
      throw new WorkbenchProblem(422, '请输入有效的 UTF-8 文本。');
    }
    const c = command.parse(JSON.parse(raw));
    const { app } = await readDraft(req.headers, scope, c.appId, 'base' in c ? c.base : undefined);
    const projectId = app.projectId;
    if (!projectId) throw new WorkbenchProblem(409, '请先关联执行项目。');
    await studioAccess(req.headers, projectId, 'run');
    let response: { requestId: string; replay: boolean };
    if ('action' in c) {
      const [row] = await prisma.$queryRaw<
        { id: string }[]
      >`SELECT request_id AS id FROM workbench_studio_builds
        WHERE request_id=${c.requestId} AND project_id=${projectId} AND workspace_id=${scope.workspaceId}
        AND app_id=${c.appId} AND actor_id=${scope.actorId}`;
      if (!row) throw missing();
      response = { requestId: row.id, replay: true };
    } else {
      response = await admitBuild(scope, projectId, c);
    }
    if (process.env.PI_AGENT_DISPATCH_MODE !== 'worker')
      after(async () => {
        await launchInline(projectId, response.requestId);
        await reconcileExpiredPiAgentGenerationJobs({ projectId });
        await reconcileStudioBuildUsage(projectId);
      });
    return Response.json(response, { status: 202, headers });
  } catch (e) {
    return quotaErrorResponse(e) ?? workbenchError(e);
  }
}
