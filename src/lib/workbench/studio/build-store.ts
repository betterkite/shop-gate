import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { getProjectLlmConfig } from '@/lib/config/llm';
import { assertAgentPendingCapacity, lockAgentRequestActor } from '@/lib/services/agent-request-admission';
import { enqueuePiAgentGenerationJob } from '@/lib/services/pi-agent-generation-dispatch-store';
import { createTransactionalQuotaService } from '@/lib/quota/service';
import { WorkbenchProblem } from '../access';
import type { RateBook } from '../governance/store';
import { validateModelPins } from '../model-connections/runtime';
import { modelProfile } from '../model-connections/profile';
import { buildKind, priceReceipt, type BuildCommand, type BuildReceipt } from './build-contract';
import type { Scope } from './contracts';
import { missing } from './store';

const conflict = () => new WorkbenchProblem(409, '此请求编号已用于其他草稿、模型或输入。');
const publicColumns = Prisma.sql`b.request_id AS "requestId", b.base_version AS base,
  b.project_id AS "projectId",b.workspace_id AS "workspaceId",b.actor_id AS "actorId",
  b.created_at AS "createdAt",left(b.instruction,120) AS instruction,j.status AS state, CASE WHEN j.status IN ('failed','interrupted','cancelled') THEN
    CASE WHEN j.error_code='STUDIO_BUILD_FAILED' THEN j.error_message
      WHEN j.status='cancelled' THEN '构建已取消。'
      ELSE '项目生成任务已中断。请核对已记录用量后重新提交。' END END AS failure,
  b.result_version AS "resultVersion", b.advanced_head AS "advancedHead",
  b.requested_model AS "requestedModel", b.reported_model AS "reportedModel",
  b.wire_model AS "wireModel", b.protocol, b.connection_pin AS model,
  b.usage, b.meter_final AS "usageFinal", b.rates, b.accounted_at IS NOT NULL AS final`;

export async function buildHistory(s: Scope, appId: string, offset: number) {
  const rows = await prisma.$queryRaw<
    (Omit<BuildReceipt, 'rate' | 'estimatedYuan' | 'createdAt'> & {
      createdAt: Date;
      rates: RateBook;
      final: boolean;
    })[]
  >`
    SELECT ${publicColumns} FROM workbench_studio_builds b JOIN agent_generation_jobs j
      ON j.request_id=b.request_id AND j.project_id=b.project_id
    WHERE b.workspace_id=${s.workspaceId} AND b.app_id=${appId} AND b.actor_id=${s.actorId}
    ORDER BY b.created_at DESC,b.request_id LIMIT 21 OFFSET ${offset}`;
  return {
    rows: rows.slice(0, 20).map(({ rates, final, ...row }) => {
      const quote = priceReceipt(row, rates);
      return {
        ...row,
        createdAt: row.createdAt.toISOString(),
        ...quote,
        estimatedYuan: final && row.usageFinal ? quote.estimatedYuan : null,
      };
    }),
    more: rows.length > 20,
  };
}

// Public queue entries carry an opaque request reference. The private prompt and
// immutable file selection live with the draft and are resolved by the worker.
export async function admitBuild(scope: Scope, projectId: string, c: BuildCommand) {
  const paths = [...c.paths].sort();
  const hash = createHash('sha256')
    .update(
      JSON.stringify([
        scope.workspaceId,
        scope.actorId,
        c.appId,
        projectId,
        c.base,
        c.instruction,
        paths,
        c.model && [c.model.id, c.model.revision, c.model.model],
      ]),
    )
    .digest('hex');
  return prisma.$transaction(async (tx) => {
    await lockAgentRequestActor(tx, scope.actorId);
    const [existing] = await tx.$queryRaw<{ input_hash: string }[]>`SELECT input_hash
      FROM workbench_studio_builds WHERE request_id=${c.requestId}`;
    if (existing) {
      if (existing.input_hash !== hash) throw conflict();
      return { requestId: c.requestId, replay: true };
    }
    if (await tx.userRequest.findUnique({ where: { id: c.requestId }, select: { id: true } }))
      throw conflict();
    const [app] = await tx.$queryRaw<{ head: number; paths: string[] }[]>`SELECT a.head,
      ARRAY(SELECT f->>'path' FROM jsonb_array_elements(v.bundle->'files') f) AS paths
      FROM workbench_studio_apps a JOIN workbench_studio_versions v
        ON (v.workspace_id,v.app_id,v.version)=(a.workspace_id,a.id,${c.base}::int)
      WHERE a.workspace_id=${scope.workspaceId} AND a.owner_id=${scope.actorId} AND a.id=${c.appId}
        AND a.project_id=${projectId} FOR UPDATE OF a`;
    if (!app) throw missing();
    if (!paths.every((p) => app.paths.includes(p))) throw new WorkbenchProblem(422, '所选文件不在该版本中。');
    await assertAgentPendingCapacity(tx, scope.actorId);
    const project = await tx.project.findUniqueOrThrow({
      where: { id: projectId },
      select: { selectedModel: true },
    });
    const selected = c.model?.model ?? getProjectLlmConfig(project.selectedModel).model;
    const profile = modelProfile(selected);
    if (c.model) await validateModelPins(scope.workspaceId, [c.model], tx);
    await tx.userRequest.create({
      data: {
        id: c.requestId,
        projectId,
        actorUserId: scope.actorId,
        instruction: '应用工坊构建',
        status: 'pending',
      },
    });
    await tx.$executeRaw`INSERT INTO workbench_studio_builds
      (request_id,project_id,workspace_id,app_id,actor_id,base_version,input_hash,instruction,selected_paths,
      requested_model,wire_model,protocol,connection_pin,rates)
      VALUES (${c.requestId},${projectId},${scope.workspaceId},${c.appId},${scope.actorId},${c.base},
      ${hash},${c.instruction},${JSON.stringify(paths)}::jsonb,${selected},${profile.wireModel},${profile.protocol},
      ${c.model ? JSON.stringify(c.model) : null}::jsonb,
      COALESCE((SELECT rates FROM workbench_space_policies WHERE workspace_id=${scope.workspaceId}),'{}'::jsonb))`;
    await createTransactionalQuotaService(tx).consume({
      actorUserId: scope.actorId,
      projectId,
      metric: 'agent.requests.daily',
      quantity: 1,
      idempotencyKey: 'studio:' + c.requestId + ':daily',
      sourceType: 'studio_build',
      sourceId: c.requestId,
      metadata: { workspaceId: scope.workspaceId, appId: c.appId, base: c.base, model: selected },
    });
    await enqueuePiAgentGenerationJob(
      {
        projectId,
        requestId: c.requestId,
        instruction: '应用工坊构建',
        selectedModel: selected,
        executionEnvelope: { kind: buildKind, schemaVersion: 1, requestId: c.requestId },
        maxAttempts: 1,
      },
      tx,
    );
    return { requestId: c.requestId, replay: false };
  });
}
