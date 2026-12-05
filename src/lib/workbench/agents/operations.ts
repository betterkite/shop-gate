import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { assertStructuralQuotaCapacity, createTransactionalQuotaService, QuotaError } from '@/lib/quota/service';
import { AgentStudioError, limits, type AgentScope, type ScopedInput } from './contracts';

import type { AgentTrace } from './trace';
import type { ModelUsage, TokenBudget } from './meter';

import type { ChatExecution } from '@/lib/workbench/chat/events/contracts';
import type { SkillTrialContext } from '@/lib/workbench/library/skill-loading/contracts';

export type ExecutionInput = AgentScope & ScopedInput & {
  recordTrace?: (event: AgentTrace) => Promise<void>;
  agentId: string; version: number; operationId: string; signal: AbortSignal; chatTurnId?: string; chat?: ChatExecution; skillTrial?: SkillTrialContext;
};
const metric = 'llm.total_tokens.monthly';
const reservationKey = (id: string) => `workbench-agent:${id}:tokens`;
const busy = () => new AgentStudioError(409, '此运行已提交，正在执行或核对用量。请使用相同的操作编号查询结果。');
type Operation = {
  id: string; input_hash: string; state: 'running' | 'accounting' | 'complete' | 'failed';
  actor_id: string; workspace_id: string; tokens: bigint; result_text: string | null;
  failure: string | null; finished_at: Date | null;
};

export async function startOperation(input: ExecutionInput, checkProvider: () => void, budget: TokenBudget = limits) {
  const { workspaceId, operationId, actorId, agentId, version, instruction, context } = input;
  const identity: unknown[] = [actorId, agentId, version, instruction, context];
  if (input.chat && (input.chat.answers.length || input.chat.redo)) identity.push({ answers: input.chat.answers, redo: input.chat.redo });
  if (budget.maxCostCents !== undefined && input.chatTurnId) identity.push({ chatTurnId: input.chatTurnId });
  if (input.skillTrial) identity.push({ skillTrial: input.skillTrial });
  const hash = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  return prisma.$transaction(async tx => {
    // Serialize admissions and settlements for this actor before taking operation or quota locks.
    // NO KEY UPDATE also conflicts with other PI admission locks while allowing foreign-key checks.
    await tx.$queryRaw`SELECT id FROM auth_users WHERE id = ${actorId} FOR NO KEY UPDATE`;
    const id = randomUUID();
    const inserted = await tx.$executeRaw`INSERT INTO workbench_agent_operations
      (id, workspace_id, operation_id, actor_id, agent_id, version, input_hash)
      VALUES (${id}, ${workspaceId}, ${operationId}, ${actorId}, ${agentId}, ${version}, ${hash})
      ON CONFLICT (workspace_id, operation_id) DO NOTHING`;
    if (inserted) {
      checkProvider();
      if (budget.maxCostCents !== undefined) {
        const turn = input.chatTurnId ? 'chat:' + input.chatTurnId : 'operation:' + operationId;
        const [ledger] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO workbench_agent_turn_budgets
          (id,workspace_id,actor_id,agent_id,version,turn_key,cap_cents,remaining_cents,rates)
          SELECT id,workspace_id,actor_id,agent_id,version,${turn},${budget.maxCostCents},${budget.maxCostCents},rate_snapshot
          FROM workbench_agent_operations WHERE id=${id}
          ON CONFLICT (workspace_id,actor_id,agent_id,version,turn_key) DO UPDATE SET turn_key=excluded.turn_key RETURNING id`;
        await tx.$executeRaw`UPDATE workbench_agent_operations SET turn_budget_id=${ledger.id},
          rate_snapshot=(SELECT rates FROM workbench_agent_turn_budgets WHERE id=${ledger.id}) WHERE id=${id}`;
      }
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
        idempotencyKey: `workbench-agent:${id}:daily`, sourceType: 'workbench_agent', sourceId: id,
        metadata: { workspaceId, agentId, version } });
      await quota.reserve({ ...owner,
        metric, quantity: budget.inputTokens + budget.outputTokens,
        reservationTtlSeconds: 180, idempotencyKey: reservationKey(id),
      });
      return { id, fresh: true };
    }
    const [existing] = await tx.$queryRaw<Pick<Operation, 'id' | 'input_hash'>[]>`SELECT id, input_hash
      FROM workbench_agent_operations WHERE workspace_id = ${workspaceId} AND operation_id = ${operationId}`;
    if (!existing || existing.input_hash !== hash) throw new AgentStudioError(409, '该操作编号已用于其他输入或版本。');
    return { id: existing.id, fresh: false };
  }).catch(error => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2010' && error.meta?.code === 'SG101') {
      throw new AgentStudioError(429, '当前工作空间的每月模型预算不足。');
    }
    throw error;
  });
}

function attribution(calls: ModelUsage[]) {
  const measured = calls.filter(call => call.usageReported);
  return JSON.stringify({
    calls, inputTokens: measured.reduce((sum, call) => sum + call.inputTokens, 0),
    outputTokens: measured.reduce((sum, call) => sum + call.outputTokens, 0),
    unreportedAttempts: calls.length - measured.length,
  });
}

export async function recordObservedUsage(id: string, total: bigint, calls?: ModelUsage[]) {
  if (calls) {
    // The daily request event exists before dispatch and survives a dispatcher crash.
    // Update only its attribution, in the same statement as the cumulative recovery counter.
    const count = await prisma.$executeRaw`WITH observed AS (
      UPDATE workbench_agent_operations SET tokens = ${total}
      WHERE id = ${id} AND state = 'running' AND tokens <= ${total} RETURNING id
    ) UPDATE usage_events e SET metadata = e.metadata || ${attribution(calls)}::jsonb
      FROM observed WHERE e.source_id = observed.id AND e.source_type = 'workbench_agent' AND e.metric = 'agent.requests.daily'`;
    if (count !== 1) throw busy();
    return;
  }
  // Absolute, cumulative provider reports make a lost write acknowledgement safe to retry.
  const count = await prisma.$executeRaw`UPDATE workbench_agent_operations SET tokens = GREATEST(tokens, ${total})
    WHERE id = ${id} AND state = 'running'`;
  if (!count) throw busy();
}

export async function stageOutcome(id: string, text: string | null, failure: string | null, tokens: bigint, calls?: ModelUsage[]) {
  if (calls) {
    await prisma.$executeRaw`WITH staged AS (
      UPDATE workbench_agent_operations SET state = 'accounting', finished_at = CURRENT_TIMESTAMP,
        tokens = GREATEST(tokens, ${tokens}), result_text = ${text}, failure = ${failure}
      WHERE id = ${id} AND state = 'running' RETURNING id
    ) UPDATE usage_events e SET metadata = e.metadata || ${attribution(calls)}::jsonb
      FROM staged WHERE e.source_id = staged.id AND e.source_type = 'workbench_agent' AND e.metric = 'agent.requests.daily'`;
    return;
  }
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
  const [request] = await tx.$queryRaw<{ metadata: Prisma.InputJsonObject }[]>`SELECT metadata FROM usage_events
    WHERE source_type = 'workbench_agent' AND source_id = ${row.id} AND metric = 'agent.requests.daily'`;
  const event = {
    metadata: request?.metadata ?? {},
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
    // Resolve the owner without locking the operation; take its row lock only after the actor lock.
    await tx.$queryRaw`SELECT u.id FROM auth_users u JOIN workbench_agent_operations op ON op.actor_id = u.id
      WHERE op.id = ${id} FOR NO KEY UPDATE OF u`;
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
