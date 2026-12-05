import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { utcDatabaseClock } from '@/lib/db/utc-clock';
import type { PiAgentModelProvider, PiAgentModelRequest } from '@/lib/agent/types';
import type { DataAgentGenerationJobInput } from '@/lib/data-agent';
import { projectRoleForUser } from '@/lib/auth/authorization';
import { QuotaError } from '@/lib/quota/service';
import { lockAgentRequestActor } from '@/lib/services/agent-request-admission';
import { currentPiAgentGenerationDispatchSession } from '@/lib/services/pi-agent-generation-dispatch-session';
import {
  finishPiAgentGenerationJob,
  type PiAgentGenerationDispatchFence,
} from '@/lib/services/pi-agent-generation-dispatch-store';
import { WorkbenchProblem, recheckWorkbenchActor } from '../access';
import { configuredProvider } from '../agents/model';
import { AgentStudioError, limits } from '../agents/contracts';
import { validateModelPins, makeBoundProvider } from '../model-connections/runtime';
import { buildEnvelope, type BuildCommand, type BuildReceipt } from './build-contract';
import { modelRequest, generateBundle } from './build-model';
import { reserveBuildTokens, settleBuildUsage } from './build-accounting';
import { bundleSchema, type Bundle, type Source } from './contracts';
import { insertVersion, nextVersion } from './store';

type Input = Pick<
  BuildReceipt,
  'requestId' | 'workspaceId' | 'projectId' | 'actorId' | 'requestedModel' | 'base'
> & {
  appId: string;
  instruction: string;
  paths: string[];
  pin: BuildCommand['model'];
  bundle: Bundle;
  title: string;
  source: Source;
};

async function permissions(b: Input) {
  await recheckWorkbenchActor(b.workspaceId, b.actorId, 'edit');
  await recheckWorkbenchActor(b.workspaceId, b.actorId, 'run');
  const role = await projectRoleForUser(b.actorId, b.projectId);
  if (!role || (b.workspaceId.startsWith('account:') && role !== 'owner'))
    throw new WorkbenchProblem(403, '关联项目的访问权限已变化。');
  await recheckWorkbenchActor(
    b.projectId,
    b.actorId,
    'run',
    b.source.kind === 'template' ? [] : ['project.source.read'],
  );
  if (b.pin) await validateModelPins(b.workspaceId, [b.pin]);
}

function publicFailure(e: unknown) {
  if (e instanceof WorkbenchProblem || e instanceof AgentStudioError) return e.message;
  if (e instanceof QuotaError) return '当前模型预算或配额不足。';
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.meta?.code === 'SG103')
    return '空间文件存储额度不足，无法保存产物。';
  return '构建未完成。请核对模型连接和运行回执后重新提交。';
}

async function commit(
  b: Input,
  fence: PiAgentGenerationDispatchFence,
  result: Bundle | null,
  failure: string | null,
) {
  await prisma.$transaction(async (tx) => {
    const status = result ? 'completed' : 'failed';
    const terminal = await finishPiAgentGenerationJob(
      {
        projectId: b.projectId,
        requestId: b.requestId,
        fence,
        status,
        ...(failure && { errorCode: 'STUDIO_BUILD_FAILED', errorMessage: failure }),
      },
      tx,
    );
    if (terminal.status !== status) return;
    const [state] = await tx.$queryRaw<
      { result_version: number | null }[]
    >`SELECT result_version FROM workbench_studio_builds
      WHERE request_id=${b.requestId} FOR UPDATE`;
    if (result && state.result_version === null) {
      const [app] = await tx.$queryRaw<
        { head: number }[]
      >`SELECT head FROM workbench_studio_apps WHERE workspace_id=${b.workspaceId}
        AND owner_id=${b.actorId} AND id=${b.appId} AND project_id=${b.projectId} FOR UPDATE`;
      if (!app) throw new WorkbenchProblem(409, '草稿或关联项目已变化。');
      const version = await nextVersion(tx, b, b.appId);
      await insertVersion(tx, b, b.appId, version, b.title, result, null, b.source);
      const advance = app.head === b.base;
      if (advance)
        await tx.$executeRaw`UPDATE workbench_studio_apps SET head=${version}, updated_at=now()
        WHERE workspace_id=${b.workspaceId} AND id=${b.appId}`;
      await tx.$executeRaw`UPDATE workbench_studio_builds SET result_version=${version},advanced_head=${advance}
        WHERE request_id=${b.requestId}`;
    }
    await tx.userRequest.updateMany({
      where: { id: b.requestId, projectId: b.projectId, actorUserId: b.actorId },
      data: { status, completedAt: new Date(), errorMessage: failure },
    });
  });
}

type Provider = PiAgentModelProvider & {
  inputBytes?(r: PiAgentModelRequest): number;
  costInputBytes?(r: PiAgentModelRequest): number;
};
export async function executeStudioBuild(job: DataAgentGenerationJobInput) {
  const envelope = buildEnvelope.parse(job.executionEnvelope);
  const session = currentPiAgentGenerationDispatchSession();
  if (
    !session ||
    envelope.requestId !== job.requestId ||
    session.fence.jobId !== job.jobId ||
    session.fence.requestId !== job.requestId ||
    session.fence.projectId !== job.projectId
  )
    throw new Error('Studio build requires its claimed project generation job.');
  const fence = session.fence;
  const [b] = await prisma.$queryRaw<
    Input[]
  >`SELECT b.request_id AS "requestId",b.project_id AS "projectId",b.workspace_id AS "workspaceId",
    b.actor_id AS "actorId",b.app_id AS "appId",b.base_version AS base,b.requested_model AS "requestedModel",
    b.connection_pin AS pin,b.instruction,b.selected_paths AS paths,v.bundle,v.title,COALESCE(v.source,a.source) AS source
    FROM workbench_studio_builds b JOIN workbench_studio_apps a ON (a.workspace_id,a.id,a.owner_id,a.project_id)=(b.workspace_id,b.app_id,b.actor_id,b.project_id)
    JOIN workbench_studio_versions v ON (v.workspace_id,v.app_id,v.version)=(b.workspace_id,b.app_id,b.base_version)
    JOIN user_requests r ON (r.id,r.project_id,r.actor_user_id)=(b.request_id,b.project_id,b.actor_id)
    WHERE b.project_id=${job.projectId} AND b.request_id=${job.requestId}`;
  if (!b || job.selectedModel !== b.requestedModel) throw new Error('Studio build identity mismatch.');
  try {
    await permissions(b);
    const base = bundleSchema.parse(b.bundle);
    const provider: Provider = b.pin
      ? makeBoundProvider(b, b.requestedModel, b.pin)
      : configuredProvider(b.requestedModel);
    const req = modelRequest(b.requestedModel, b.instruction, base, b.paths);
    const wireBytes =
      provider.costInputBytes?.(req) ??
      provider.inputBytes?.(req) ??
      Buffer.byteLength(JSON.stringify(req.messages)) + 512;
    if (wireBytes > limits.inputTokens)
      throw new WorkbenchProblem(422, '构建材料超过模型输入限制，请减少所选文件。');
    const planned = wireBytes + limits.outputTokens;
    const claimed = await prisma.$transaction(async (tx) => {
      await lockAgentRequestActor(tx, b.actorId);
      const [active] = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM agent_generation_jobs WHERE id=${fence.jobId}::uuid
        AND status='running' AND lease_owner=${fence.leaseOwner} AND fencing_token=${fence.fencingToken}
        AND lease_expires_at>${utcDatabaseClock} FOR UPDATE`;
      if (!active) return false;
      const [state] = await tx.$queryRaw<
        { started_at: Date | null }[]
      >`SELECT started_at FROM workbench_studio_builds
        WHERE request_id=${b.requestId} FOR UPDATE`;
      if (state.started_at) return false;
      await reserveBuildTokens(tx, b.requestId, b.actorId, b.workspaceId, b.projectId, planned);
      await tx.$executeRaw`UPDATE workbench_studio_builds SET started_at=now(),planned_tokens=${planned},invoked=true
        WHERE request_id=${b.requestId}`;
      return true;
    });
    if (!claimed) return;
    const result = await generateBundle(provider, req, base, async (model, usage, final = false) => {
      await prisma.$executeRaw`UPDATE workbench_studio_builds SET reported_model=${model},usage=${usage ? JSON.stringify(usage) : null}::jsonb,
        meter_final=${final} WHERE request_id=${b.requestId} AND accounted_at IS NULL`;
    });
    await permissions(b);
    await commit(b, fence, result, null);
  } catch (error) {
    await commit(b, fence, null, publicFailure(error));
  }
  session.markTerminal();
  await settleBuildUsage(b.requestId);
}
