import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { createTransactionalQuotaService, QuotaError } from '@/lib/quota/service';
import { lockAgentRequestActor } from '@/lib/services/agent-request-admission';
import { priceReceipt, type BuildReceipt } from './build-contract';
import type { RateBook } from '../governance/store';

export const tokenHold = (id: string) => 'studio:' + id + ':tokens';

// Called after either outcome, independently of permission to save a draft. A
// cancelled call may already have incurred usage. Never dispatch a model here.
export async function settleBuildUsage(id: string) {
  return prisma.$transaction(async (tx) => {
    const [owner] = await tx.$queryRaw<
      { actor_id: string }[]
    >`SELECT actor_id FROM workbench_studio_builds WHERE request_id=${id}`;
    if (!owner) return;
    await lockAgentRequestActor(tx, owner.actor_id);
    const [row] = await tx.$queryRaw<
      (Pick<
        BuildReceipt,
        | 'projectId'
        | 'workspaceId'
        | 'usage'
        | 'wireModel'
        | 'requestedModel'
        | 'reportedModel'
        | 'protocol'
        | 'usageFinal'
      > & { rates: RateBook; started_at: Date | null; invoked: boolean })[]
    >`SELECT b.project_id AS "projectId",
      b.workspace_id AS "workspaceId",b.wire_model AS "wireModel",b.requested_model AS "requestedModel",
      b.reported_model AS "reportedModel",b.meter_final AS "usageFinal",b.protocol,b.rates,b.usage,b.started_at,b.invoked
      FROM workbench_studio_builds b JOIN agent_generation_jobs j ON j.request_id=b.request_id AND j.project_id=b.project_id
      WHERE b.request_id=${id} AND b.accounted_at IS NULL AND j.status IN ('completed','failed','interrupted','cancelled')
      FOR UPDATE OF b`;
    if (!row) return;
    const { rate, estimatedYuan } = priceReceipt(row, row.rates);
    const metadata = {
      workspaceId: row.workspaceId,
      model: row.reportedModel,
      requestedModel: row.requestedModel,
      usage: row.usage ? { ...row.usage } : null,
      usageFinal: row.usageFinal,
      invoked: row.invoked,
      estimatedYuan: row.usageFinal ? estimatedYuan : null,
      rate,
    };
    const event = {
      sourceType: 'studio_build',
      sourceId: id,
      metadata,
      usageEventIdempotencyKey: 'studio:' + id + ':usage',
      occurredAt: row.started_at ?? new Date(),
    };
    if (row.started_at) {
      const quota = createTransactionalQuotaService(tx),
        reservationIdempotencyKey = tokenHold(id);
      if (row.usage?.totalTokens) {
        try {
          await quota.settle({ ...event, reservationIdempotencyKey, actualQuantity: row.usage.totalTokens });
        } catch (error) {
          if (
            !(error instanceof QuotaError) ||
            ![
              'QUOTA_RESERVATION_EXPIRED',
              'QUOTA_RESERVATION_INACTIVE',
              'QUOTA_SETTLEMENT_EXCEEDS_RESERVATION',
            ].includes(error.code)
          )
            throw error;
          await quota.recordUsage({
            ...event,
            actorUserId: owner.actor_id,
            projectId: row.projectId,
            metric: 'llm.total_tokens.monthly',
            quantity: row.usage.totalTokens,
            idempotencyKey: event.usageEventIdempotencyKey,
          });
          await quota.release({ reservationIdempotencyKey });
        }
      } else if (!row.invoked || (row.usageFinal && row.usage)) {
        await quota.release({ reservationIdempotencyKey });
      }
    }
    await tx.$executeRaw`UPDATE usage_events SET metadata=metadata || ${JSON.stringify(metadata)}::jsonb
      WHERE source_type='studio_build' AND source_id=${id} AND metric='agent.requests.daily'`;
    await tx.$executeRaw`UPDATE workbench_studio_builds SET accounted_at=now() WHERE request_id=${id}`;
  });
}

/** Recover a worker loss between fenced completion and accounting. Give an in-flight,
 * cancelled transport its full timeout to report a last observation. */
export async function reconcileStudioBuildUsage(projectId?: string) {
  const ids = await prisma.$queryRaw<
    { id: string }[]
  >`SELECT b.request_id AS id FROM workbench_studio_builds b
    JOIN agent_generation_jobs j ON j.project_id=b.project_id AND j.request_id=b.request_id
    WHERE b.accounted_at IS NULL AND j.status IN ('completed','failed','interrupted','cancelled')
    AND j.completed_at < (clock_timestamp() AT TIME ZONE 'UTC')-interval '2 minutes' ${projectId ? Prisma.sql`AND b.project_id=${projectId}` : Prisma.empty}
    ORDER BY j.completed_at LIMIT 32`;
  for (const { id } of ids) await settleBuildUsage(id);
}

export async function reserveBuildTokens(
  tx: Prisma.TransactionClient,
  id: string,
  actorId: string,
  workspaceId: string,
  projectId: string,
  planned: number,
) {
  const [policy] = await tx.$queryRaw<{ cap: bigint | null }[]>`SELECT monthly_tokens AS cap
    FROM workbench_space_policies WHERE workspace_id=${workspaceId} FOR UPDATE`;
  if (policy?.cap != null) {
    const [row] = await tx.$queryRaw<{ used: bigint }[]>`SELECT wb_monthly_tokens(${workspaceId}) AS used`;
    if (row.used + BigInt(planned) > policy.cap)
      throw new QuotaError('STUDIO_SPACE_BUDGET', '当前空间本月模型预算不足。', 429);
  }
  await createTransactionalQuotaService(tx).reserve({
    actorUserId: actorId,
    projectId,
    metric: 'llm.total_tokens.monthly',
    quantity: planned,
    reservationTtlSeconds: 180,
    idempotencyKey: tokenHold(id),
  });
}
