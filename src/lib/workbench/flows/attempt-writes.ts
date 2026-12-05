import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import type { AgentTrace } from '@/lib/workbench/agents/trace';
import { FlowError } from './design';
import type { Claim } from './execution';

async function withAttemptClaim(claim: Claim, write: (tx: Prisma.TransactionClient) => Promise<void>) {
  const { run, node, token } = claim;
  await prisma.$transaction(async (tx) => {
    // Serialize with cancel/expiry/finish on the same parent lock. A delayed worker cannot append to history.
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM workbench_flow_runs
      WHERE workspace_id=${run.workspaceId} AND id=${run.id} AND status='running' AND ready_at>clock_timestamp()
        AND node_claims @> ${JSON.stringify([{ nodeId: node.id, token }])}::jsonb FOR NO KEY UPDATE`;
    if (!rows.length) throw new FlowError('节点执行权已失效', 409);
    await write(tx);
  });
}

export function recordAttemptInput(claim: Claim, attempt: number, instruction: string, context: string) {
  const { run, node } = claim;
  return withAttemptClaim(claim, async (tx) => {
    const changed =
      await tx.$executeRaw`UPDATE workbench_flow_attempts SET instruction=${instruction}, context=${context},
        dispatched_at=clock_timestamp()
      WHERE workspace_id=${run.workspaceId} AND run_id=${run.id} AND node_id=${node.id} AND attempt=${attempt}
        AND dispatched_at IS NULL AND status='running'`;
    if (changed !== 1) throw new FlowError('节点尝试已派发或不存在', 409);
  });
}

export function beginDatabaseRetry(claim: Claim) {
  const { run, node } = claim;
  return withAttemptClaim(claim, async (tx) => {
    const changed =
      await tx.$executeRaw`UPDATE workbench_flow_attempts SET status='retried',finished_at=clock_timestamp()
      WHERE workspace_id=${run.workspaceId} AND run_id=${run.id} AND node_id=${node.id} AND attempt=1 AND status='running'`;
    if (changed !== 1) throw new FlowError('节点尝试已结束或不存在', 409);
    await tx.$executeRaw`INSERT INTO workbench_flow_attempts(workspace_id,run_id,node_id,attempt)
      VALUES (${run.workspaceId},${run.id},${node.id},2)`;
  });
}

export function recordAttemptEvent(claim: Claim, attempt: number, event: AgentTrace) {
  const { run, node } = claim;
  return withAttemptClaim(claim, async (tx) => {
    const count = await tx.$executeRaw`INSERT INTO workbench_flow_attempt_events
      (workspace_id,run_id,node_id,attempt,stage,turn,kind,name,model_attempt,tool_operation,duration_ms)
      SELECT workspace_id,run_id,node_id,attempt,${event.stage},${event.turn},${event.kind},${event.name},
        ${event.kind === 'model' ? event.attempt : null}::int,${event.kind === 'model' ? null : event.operationId}::text,
        ${event.kind === 'model' ? null : event.durationMs}::int
      FROM workbench_flow_attempts WHERE workspace_id=${run.workspaceId} AND run_id=${run.id}
        AND node_id=${node.id} AND attempt=${attempt} AND dispatched_at IS NOT NULL AND status='running'`;
    if (count !== 1) throw new FlowError('节点尝试已结束或不存在', 409);
  });
}
