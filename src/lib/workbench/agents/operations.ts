import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { assertStructuralQuotaCapacity, createTransactionalQuotaService, QuotaError } from '@/lib/quota/service';
import { AgentStudioError, limits, type AgentScope, type ScopedInput } from './contracts';

export type ExecutionInput = AgentScope & ScopedInput & {
  agentId: string; version: number; operationId: string; signal: AbortSignal;
};
const metric = 'llm.total_tokens.monthly';
const reservationKey = (id: string) => `workbench-agent:${id}:tokens`;
const busy = () => new AgentStudioError(409, '此运行已提交，正在执行或核对用量。请使用相同的操作编号查询结果。');
type Operation = {
  id: string; input_hash: string; state: 'running' | 'accounting' | 'complete' | 'failed';
  actor_id: string; workspace_id: string; tokens: bigint; result_text: string | null;
  failure: string | null; finished_at: Date | null;
};

export async function startOperation(input: ExecutionInput, checkProvider: () => void) {
  const { workspaceId, operationId, actorId, agentId, version, instruction, context } = input;
  const hash = createHash('sha256').update(JSON.stringify([actorId, agentId, version, instruction, context])).digest('hex');
  return prisma.$transaction(async tx => {
    const id = randomUUID();
    const inserted = await tx.$executeRaw`INSERT INTO workbench_agent_operations
      (id, workspace_id, operation_id, actor_id, agent_id, version, input_hash)
      VALUES (${id}, ${workspaceId}, ${operationId}, ${actorId}, ${agentId}, ${version}, ${hash})
      ON CONFLICT (workspace_id, operation_id) DO NOTHING`;
    if (inserted) {
      checkProvider();
      // Structural concurrency is evaluated under the same actor lock as the other PI entry points.
      await tx.$queryRaw`SELECT id FROM auth_users WHERE id = ${actorId} FOR UPDATE`;
      const [running] = await tx.$queryRaw<{ count: bigint }[]>`SELECT count(*) AS count FROM workbench_agent_operations
        WHERE actor_id = ${actorId} AND state = 'running' AND id <> ${id}
        AND started_at >= CURRENT_TIMESTAMP - INTERVAL '2 minutes'`;
      const jobs = await tx.agentGenerationJob.count({ where: { status: 'running', request: { actorUserId: actorId } } });
      const analyses = await tx.agentRun.count({ where: { actorUserId: actorId, biRequestId: { not: null },
        status: { in: ['running', 'waiting', 'reconciling'] } } });
      await assertStructuralQuotaCapacity(tx, { actorUserId: actorId, metric: 'agent.concurrent',
        current: running.count + BigInt(jobs + analyses) });
      const quota = createTransactionalQuotaService(tx);
      const owner = { actorUserId: actorId, projectId: workspaceId.startsWith('account:') ? null : workspaceId };
      await quota.consume({ ...owner, metric: 'agent.requests.daily', quantity: 1,
        idempotencyKey: `workbench-agent:${id}:daily`, sourceType: 'workbench_agent', sourceId: id });
      await quota.reserve({ ...owner,
        metric, quantity: limits.inputTokens + limits.outputTokens,
        reservationTtlSeconds: 180, idempotencyKey: reservationKey(id),
      });
      return { id, fresh: true };
    }
    const [existing] = await tx.$queryRaw<Pick<Operation, 'id' | 'input_hash'>[]>`SELECT id, input_hash
      FROM workbench_agent_operations WHERE workspace_id = ${workspaceId} AND operation_id = ${operationId}`;
    if (!existing || existing.input_hash !== hash) throw new AgentStudioError(409, '该操作编号已用于其他输入或版本。');
    return { id: existing.id, fresh: false };
  });
}

export async function recordObservedUsage(id: string, total: bigint) {
  // Absolute, cumulative provider reports make a lost write acknowledgement safe to retry.
  const count = await prisma.$executeRaw`UPDATE workbench_agent_operations SET tokens = GREATEST(tokens, ${total})
    WHERE id = ${id} AND state = 'running'`;
  if (!count) throw busy();
}

export async function stageOutcome(id: string, text: string | null, failure: string | null, tokens: bigint) {
  await prisma.$executeRaw`UPDATE workbench_agent_operations SET state = 'accounting', finished_at = CURRENT_TIMESTAMP,
    tokens = GREATEST(tokens, ${tokens}), result_text = ${text}, failure = ${failure}
    WHERE id = ${id} AND state = 'running'`;
}

async function account(tx: Prisma.TransactionClient, row: Operation) {
  const quota = createTransactionalQuotaService(tx);
  const reservationIdempotencyKey = reservationKey(row.id);
  if (row.tokens === 0n) {
    await quota.release({ reservationIdempotencyKey });
    return;
  }
  const event = {
    sourceType: 'workbench_agent', sourceId: row.id, occurredAt: row.finished_at!,
    usageEventIdempotencyKey: `workbench-agent:${row.id}:usage`,
  };
  try {
    await quota.settle({ ...event, reservationIdempotencyKey, actualQuantity: row.tokens });
  } catch (error) {
    if (!(error instanceof QuotaError) || !['QUOTA_RESERVATION_EXPIRED', 'QUOTA_RESERVATION_INACTIVE',
      'QUOTA_SETTLEMENT_EXCEEDS_RESERVATION'].includes(error.code)) throw error;
    // Delayed reconciliation records measured usage, including after the hold expires.
    await quota.recordUsage({ ...event, actorUserId: row.actor_id,
      projectId: row.workspace_id.startsWith('account:') ? null : row.workspace_id,
      metric, quantity: row.tokens, idempotencyKey: event.usageEventIdempotencyKey });
    await quota.release({ reservationIdempotencyKey });
  }
}

export async function finishOrReplay(id: string): Promise<{ text: string }> {
  const row = await prisma.$transaction(async tx => {
    // A crashed dispatcher is never re-elected. After the hard runtime deadline
    // plus drain time, retries can close the hold using durable provider reports.
    await tx.$executeRaw`UPDATE workbench_agent_operations SET state = 'accounting',
      failure = '运行中断，已保留用量记录。', finished_at = CURRENT_TIMESTAMP
      WHERE id = ${id} AND state = 'running' AND started_at < CURRENT_TIMESTAMP - INTERVAL '2 minutes'`;
    const [current] = await tx.$queryRaw<Operation[]>`SELECT * FROM workbench_agent_operations
      WHERE id = ${id} FOR UPDATE`;
    if (!current || current.state === 'running') throw busy();
    if (current.state === 'accounting') {
      await account(tx, current);
      await tx.$executeRaw`UPDATE workbench_agent_operations SET state = ${current.failure ? 'failed' : 'complete'}
        WHERE id = ${id}`;
    }
    return current;
  });
  if (row.failure || !row.result_text) throw new AgentStudioError(502, row.failure ?? '模型未返回有效结果。', true);
  return { text: row.result_text };
}

export { reservationKey };
