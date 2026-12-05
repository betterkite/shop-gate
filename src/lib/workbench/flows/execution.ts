import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { recheckWorkbenchActor } from '@/lib/workbench/access';
import { FlowError } from './design';
import { lockedRun, recordEvent, type Actor, type RunRow } from './store';
import { isTerminal, type FlowNode, type NodeProgress } from './types';

type Tx = Prisma.TransactionClient;
export type Claim = { run: RunRow; node: FlowNode; token: string };
// Use both slots for one DAG when possible, including across worker processes.
const flowSlots = 2;
const leaseMs = 90_000;

function readyNode(run: RunRow) {
  if (run.legacyClaimId || run.nodeClaims.length >= flowSlots) return undefined;
  const done = new Set(run.progress.filter(p => p.status === 'completed').map(p => p.id));
  const pending = new Set(run.progress.filter(p => p.status === 'pending').map(p => p.id));
  return run.nodes.find(n => pending.has(n.id) && n.dependsOn.every(id => done.has(id)));
}

export function materials(run: RunRow, node: FlowNode) {
  if (!node.dependsOn.length) return run.input;
  const outputs = node.dependsOn.map(id => {
    const progress = run.progress.find(p => p.id === id);
    if (progress?.status !== 'completed' || progress.output === undefined) throw new FlowError('上游节点尚未完成');
    return { name: run.nodes.find(n => n.id === id)!.name, text: progress.output };
  });
  return outputs.length === 1 ? outputs[0].text : outputs.map(o => o.name + '\n' + o.text).join('\n\n');
}

export function checkedOutput(value: string) {
  if (typeof value !== 'string' || value.length > 32000 || value.includes('\0') || !value.isWellFormed()) {
    throw new FlowError('节点结果格式无效或超过 32,000 字符');
  }
  return value;
}

// All writers merge into the latest snapshot under the parent row lock. Keep the
// oldest lease on the original columns so a legacy worker waits for its timeout.
async function persist(tx: Tx, run: RunRow) {
  const oldest = run.nodeClaims[0];
  const primaryToken = oldest?.token ?? run.legacyClaimId;
  const deadline = oldest ? new Date(oldest.expiresAt) : run.readyAt;
  const nextCheck = primaryToken ? deadline : run.databaseTime;
  const parallelReadyAt = oldest && readyNode(run) ? run.databaseTime : null;
  await tx.$executeRaw`UPDATE workbench_flow_runs SET status=${run.status}, progress=${JSON.stringify(run.progress)}::jsonb,
    claim_id=${primaryToken}, node_claims=${JSON.stringify(run.nodeClaims)}::jsonb,
    ready_at=${nextCheck}, parallel_ready_at=${parallelReadyAt},
    updated_at=clock_timestamp() WHERE workspace_id=${run.workspaceId} AND id=${run.id}`;
}

async function advance(tx: Tx, run: RunRow, actor: Actor) {
  const artifact = run.nodes.find(n => n.kind === 'artifact')!;
  const result = run.progress.find(p => p.id === artifact.id)!;
  if (result.status === 'completed') {
    run.status = 'completed';
    await tx.$executeRaw`UPDATE workbench_flow_runs SET output=${result.output}
      WHERE workspace_id=${run.workspaceId} AND id=${run.id}`;
    await recordEvent(tx, actor, run.id, null, 'completed', '最终成果已生成');
  } else {
    run.status = run.legacyClaimId || run.nodeClaims.length || readyNode(run) ? 'running' : 'waiting';
  }
  await persist(tx, run);
}

async function stopRun(tx: Tx, run: RunRow, actor: Actor, status: 'failed' | 'cancelled', reason: string) {
  run.status = status;
  run.nodeClaims = [];
  run.legacyClaimId = null;
  for (const entry of run.progress) {
    if (!['pending', 'waiting', 'running'].includes(entry.status)) continue;
    const wasRunning = entry.status === 'running';
    entry.status = status === 'cancelled' || wasRunning ? 'cancelled' : 'skipped';
    const detail = wasRunning ? '节点执行权已撤销' : status === 'cancelled' ? '运行已取消' : '运行已失败，停止此节点';
    await recordEvent(tx, actor, run.id, entry.id, entry.status, detail);
  }
  await recordEvent(tx, actor, run.id, null, status, reason);
  await persist(tx, run);
}

async function failNode(tx: Tx, run: RunRow, actor: Actor, entry: NodeProgress, reason: string) {
  entry.status = 'failed';
  await recordEvent(tx, actor, run.id, entry.id, 'failed', reason);
  await stopRun(tx, run, actor, 'failed', reason);
}

export async function cancelRun(actor: Actor, runId: string) {
  return prisma.$transaction(async tx => {
    const run = await lockedRun(tx, actor.workspaceId, runId);
    if (run.status === 'cancelled') return;
    if (isTerminal(run.status)) throw new FlowError('任务已结束', 409);
    await stopRun(tx, run, actor, 'cancelled', '成员取消了运行');
  });
}

export async function reviewNode(actor: Actor, runId: string, nodeId: string, approve: boolean, note: string) {
  await recheckWorkbenchActor(actor.workspaceId, actor.actorId, 'run');
  return prisma.$transaction(async tx => {
    const run = await lockedRun(tx, actor.workspaceId, runId);
    const node = run.nodes.find(n => n.id === nodeId);
    const entry = run.progress.find(p => p.id === nodeId);
    if (node?.kind !== 'review' || entry?.status !== 'waiting' || isTerminal(run.status)) throw new FlowError('此节点当前无法审批', 409);
    if (node.assignee && node.assignee !== actor.actorId) throw new FlowError('此节点已指派给其他成员', 403);
    if (!approve) {
      await failNode(tx, run, actor, entry, '审核退回' + (note ? ' · ' + note : ''));
      return;
    }
    entry.status = 'completed';
    entry.output = checkedOutput(materials(run, node));
    await recordEvent(tx, actor, runId, nodeId, 'completed', '审核通过' + (note ? ' · ' + note : ''));
    await advance(tx, run, actor);
  });
}

export async function claimNext(onlyRun?: Pick<RunRow, 'workspaceId' | 'id'>): Promise<Claim | 'expired' | null> {
  const scope = onlyRun ? Prisma.sql`AND workspace_id=${onlyRun.workspaceId} AND id=${onlyRun.id}` : Prisma.empty;
  return prisma.$transaction(async tx => {
    const [candidate] = await tx.$queryRaw<{ id: string; workspaceId: string }[]>`SELECT id, workspace_id AS "workspaceId"
      FROM workbench_flow_runs WHERE status IN ('pending','running') ${scope}
        AND LEAST(ready_at,parallel_ready_at) <= statement_timestamp()
      ORDER BY LEAST(ready_at,parallel_ready_at),created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if (!candidate) return null;
    const run = await lockedRun(tx, candidate.workspaceId, candidate.id);
    const oldest = run.nodeClaims[0];
    if ((oldest || run.legacyClaimId) && run.readyAt <= run.databaseTime) {
      // The adapter may already have acted. Preserve the evidence and require an explicit rerun.
      const abandoned = oldest ? run.progress.find(p => p.id === oldest.nodeId) : run.progress.find(p => p.status === 'running');
      if (!abandoned) throw new Error('Active flow lease has no corresponding step');
      await failNode(tx, run, run, abandoned, '执行租约已到期，请核对结果后重新运行');
      return 'expired';
    }
    const node = readyNode(run);
    if (!node) return null;
    const token = randomUUID();
    run.nodeClaims.push({ nodeId: node.id, token, expiresAt: run.databaseTime.getTime() + leaseMs });
    run.nodeClaims.sort((a, b) => a.expiresAt - b.expiresAt);
    run.progress.find(p => p.id === node.id)!.status = 'running';
    run.status = 'running';
    await persist(tx, run);
    if (node.kind === 'agent') {
      await tx.$executeRaw`INSERT INTO workbench_flow_attempts(workspace_id,run_id,node_id,attempt)
        VALUES (${run.workspaceId},${run.id},${node.id},1)`;
    }
    await recordEvent(tx, run, run.id, node.id, 'running', '开始执行');
    return { run, node, token };
  });
}

export async function ownsClaim(claim: Claim, tx: Tx = prisma) {
  const [row] = await tx.$queryRaw<{ alive: boolean }[]>`SELECT EXISTS (SELECT 1 FROM workbench_flow_runs
    WHERE workspace_id=${claim.run.workspaceId} AND id=${claim.run.id} AND status='running'
    AND ready_at > clock_timestamp()
    AND (node_claims @> ${JSON.stringify([{ nodeId: claim.node.id, token: claim.token }])}::jsonb OR
      (node_claims = '[]'::jsonb AND claim_id = ${claim.token}
       AND progress @> ${JSON.stringify([{ id: claim.node.id, status: 'running' }])}::jsonb))) AS alive`;
  return row.alive;
}

export async function finishClaim(claim: Claim, result: { output: string } | { error: string }) {
  await prisma.$transaction(async tx => {
    const run = await lockedRun(tx, claim.run.workspaceId, claim.run.id);
    if (!(await ownsClaim(claim, tx))) return;
    const entry = run.progress.find(p => p.id === claim.node.id)!;
    run.nodeClaims = run.nodeClaims.filter(lease => lease.token !== claim.token);
    run.legacyClaimId = null;
    if ('error' in result) {
      await failNode(tx, run, run, entry, result.error);
      return;
    }
    if (claim.node.kind === 'review') {
      entry.status = 'waiting';
      await recordEvent(tx, run, run.id, entry.id, 'waiting', '等待成员审核');
    } else {
      entry.status = 'completed';
      entry.output = result.output;
      await recordEvent(tx, run, run.id, entry.id, 'completed', '节点已完成');
    }
    await advance(tx, run, run);
  });
}
