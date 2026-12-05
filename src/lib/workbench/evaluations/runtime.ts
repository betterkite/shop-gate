import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem, recheckWorkbenchActor } from '@/lib/workbench/access';
import { AgentStudioError, limits } from '@/lib/workbench/agents/contracts';
import { executeAgentRelease } from '@/lib/workbench/agents/runtime';
import { QuotaError } from '@/lib/quota/service';
import { budget, scoreAnswer, type Snapshot } from './contracts';

type Claim = { runId: string; ordinal: number; attempts: number; workspaceId: string; actorId: string; snapshot: Snapshot };
async function claimNext(lease: string, runId?: string) {
  // Only the earliest unfinished cell of a run is eligible. Separate workers
  // can advance independent runs without racing a baseline and its candidate.
  const [row] = await prisma.$queryRaw<Claim[]>`WITH next AS (
    SELECT c.run_id, c.ordinal FROM workbench_evaluation_cells c
    WHERE (${runId ?? null}::text IS NULL OR c.run_id = ${runId ?? null}::text)
      AND c.state IN ('queued','running') AND c.available_at <= clock_timestamp()
      AND NOT EXISTS (SELECT 1 FROM workbench_evaluation_cells p WHERE p.run_id = c.run_id
        AND p.ordinal < c.ordinal AND p.state IN ('queued','running'))
    ORDER BY c.available_at, c.run_id, c.ordinal LIMIT 1 FOR UPDATE OF c SKIP LOCKED
  ), claimed AS (
    UPDATE workbench_evaluation_cells c SET state = 'running', attempts = attempts + 1, lease = ${lease},
      available_at = clock_timestamp() + INTERVAL '135 seconds'
    FROM next WHERE c.run_id = next.run_id AND c.ordinal = next.ordinal
    RETURNING c.run_id, c.ordinal, c.attempts
  )
  SELECT c.run_id AS "runId", c.ordinal, c.attempts, r.workspace_id AS "workspaceId",
    r.actor_id AS "actorId", r.snapshot FROM claimed c JOIN workbench_evaluation_runs r ON r.id = c.run_id`;
  return row;
}

export function createEvaluationWorker(execute: typeof executeAgentRelease, onlyRunId?: string) {
  return async function tick(): Promise<number> {
    const lease = randomUUID();
    const claim = await claimNext(lease, onlyRunId);
    if (!claim) return 0;
    const { runId, ordinal, snapshot, workspaceId, actorId } = claim;
    const versions = snapshot.releases.length;
    const sample = snapshot.suite.cases[Math.floor(ordinal / versions)];
    const release = snapshot.releases[ordinal % versions];
    let result: { text: string; checks: boolean[]; score: number } | undefined;
    let failure: string | undefined;
    try {
      if (claim.attempts > budget.attempts) throw new WorkbenchProblem(409, '后台任务已多次中断，本项停止运行。');
      await recheckWorkbenchActor(workspaceId, actorId, 'run');
      if (snapshot.skillTrial) await recheckWorkbenchActor(workspaceId, actorId, 'edit');
      const { text } = await execute({
        workspaceId, actorId, agentId: release.agentId, version: release.version,
        instruction: sample.instruction, context: sample.context,
        ...(snapshot.skillTrial && {skillTrial: {runId, ordinal}}),
        signal: AbortSignal.timeout(limits.timeoutMs + 5000), operationId: `evaluation:${runId}:${ordinal}`,
      });
      if (!text.trim() || !text.isWellFormed() || text.includes('\0') || text.length > limits.output) {
        throw new WorkbenchProblem(502, '模型未返回有效答复。');
      }
      result = { text, ...scoreAnswer(sample.checks, text) };
    } catch (error) {
      const known = error instanceof WorkbenchProblem || error instanceof QuotaError ||
        (error instanceof AgentStudioError && (error.operationFinal || error.status !== 409));
      if (!known && claim.attempts < budget.attempts) {
        // A lost acknowledgement can leave a live provider operation. Its key
        // survives retries; wait past its reconciliation window before replay.
        await prisma.$executeRaw`UPDATE workbench_evaluation_cells SET state = 'queued', lease = NULL,
          available_at = clock_timestamp() + INTERVAL '125 seconds'
          WHERE run_id = ${runId} AND ordinal = ${ordinal} AND lease = ${lease}`;
        return 1;
      }
      failure = error instanceof QuotaError ? '执行账号配额不足或用量结算失败。' :
        known && error instanceof Error ? error.message : '模型执行状态无法确认，本项停止运行。';
    }
    // Persist outside the provider catch. An ambiguous DB commit leaves either
    // an immutable result or an expiring lease; neither permits a new operation ID.
    await prisma.$executeRaw`UPDATE workbench_evaluation_cells SET state = ${result ? 'scored' : 'error'}, lease = NULL,
      output = ${result?.text ?? null}, checks = ${result ? JSON.stringify(result.checks) : null}::jsonb,
      score = ${result?.score ?? null}, failure = ${failure ?? null}, finished_at = clock_timestamp()
      WHERE run_id = ${runId} AND ordinal = ${ordinal} AND lease = ${lease} AND available_at > clock_timestamp()`;
    return 1;
  };
}

export const tickEvaluations: () => Promise<number> = createEvaluationWorker(executeAgentRelease);
