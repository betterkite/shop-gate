import { Prisma } from '@prisma/client';
import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { AgentStudioError, limits } from '@/lib/workbench/agents/contracts';
import { executeAgentRelease } from '@/lib/workbench/agents/runtime';
import { readConnection } from '@/lib/workbench/connections/runtime';
import { beginDatabaseRetry, recordAttemptEvent, recordAttemptInput } from './attempt-writes';
import { FlowError } from './design';
import { checkServiceRun } from './service-member';
import { checkedOutput, claimNext, finishClaim, materials, ownsClaim, type Claim } from './execution';

export { enqueueFlow, getFlowOutcome } from './store';

async function execute(claim: Claim, signal: AbortSignal, attempt: number) {
  const { run, node } = claim;
  if (run.serviceBinding) await checkServiceRun(run, run.serviceBinding);
  else await recheckWorkbenchActor(run.workspaceId, run.actorId, 'run');
  if (!(await ownsClaim(claim))) throw new FlowError('节点执行权已失效');
  signal.throwIfAborted();
  const scope = { workspaceId: run.workspaceId, actorId: run.actorId, signal, operationId: run.id + ':' + node.id };
  const upstream = checkedOutput(materials(run, node));
  if (node.kind === 'agent') {
    const context = node.dependsOn.length ? '任务输入\n' + run.input + '\n\n上游结果\n' + upstream : upstream;
    if (context.length > limits.context) throw new FlowError('任务输入与上游结果合计超过智能体上下文限制');
    const instruction = node.role ? '角色：' + node.role + '\n' + node.instruction : node.instruction;
    await recordAttemptInput(claim, attempt, instruction, context);
    const result = await executeAgentRelease({
      ...scope, agentId: node.agentId, version: node.version, instruction, context,
      recordTrace: event => recordAttemptEvent(claim, attempt, event),
    });
    return checkedOutput(result.text);
  }
  if (node.kind === 'connector') {
    const result = await readConnection({ ...scope, connectionId: node.connectionId, input: upstream });
    return checkedOutput(result.text);
  }
  return upstream;
}

async function executeClaim(claim: Claim, signal: AbortSignal) {
  try { return await execute(claim, signal, 1); }
  catch (error) {
    // The real agent ledger keys admission and settlement by run + node. A
    // rolled-back admission can start, and a committed result can be settled,
    // under the same operation ID. Leave ambiguous adapter errors to review.
    if (claim.node.kind !== 'agent' || !(error instanceof Prisma.PrismaClientKnownRequestError) ||
      !(error.code === 'P2034' || (error.code === 'P2010' && ['40001','40P01'].includes(String(error.meta?.code))))) throw error;
    await beginDatabaseRetry(claim);
    return execute(claim, signal, 2);
  }
}

async function workOne(claim: Awaited<ReturnType<typeof claimNext>>) {
  if (!claim) return 0;
  if (claim === 'expired') return 1;
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 75000);
  let checking = false;
  const watch = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      if (!(await ownsClaim(claim))) controller.abort();
      else if (claim.run.serviceBinding) await checkServiceRun(claim.run, claim.run.serviceBinding);
    }
    catch { controller.abort(); }
    finally { checking = false; }
  }, 1000);
  let result: { output: string } | { error: string };
  try {
    const stopped = new Promise<never>((_, reject) => controller.signal.addEventListener('abort',
      () => reject(new FlowError('执行已中止，请核对节点结果')), { once: true }));
    const output = await Promise.race([executeClaim(claim, controller.signal), stopped]);
    if (claim.run.serviceBinding) await checkServiceRun(claim.run, claim.run.serviceBinding);
    controller.signal.throwIfAborted();
    result = { output };
  } catch (error) {
    result = { error: error instanceof FlowError || error instanceof WorkbenchProblem || error instanceof AgentStudioError ? error.message : '节点执行失败，请检查成员权限、绑定版本和输入' };
  } finally {
    clearTimeout(deadline);
    clearInterval(watch);
  }
  await finishClaim(claim, result);
  return 1;
}

// Commit the first claim before looking for the second. Otherwise SKIP LOCKED
// can skip the only run even though it still has an independent, ready sibling.
export async function tickFlows(): Promise<number> {
  const first = await claimNext();
  if (!first) return 0;
  // A fast branch can release its dependents immediately while the slower slot
  // is occupied. Follow only this immutable DAG (at most 32 steps) during a pass.
  let initialSteps = 2;
  async function slot(initial: ReturnType<typeof claimNext>) {
    let claim: Awaited<typeof initial>;
    let count: number;
    try {
      claim = await initial;
      count = await workOne(claim);
    } finally {
      initialSteps--;
    }
    if (!claim || claim === 'expired') return count;
    while (initialSteps > 0) {
      const next = await claimNext(claim.run);
      if (!next) break;
      count += await workOne(next);
    }
    return count;
  }
  const slots = await Promise.allSettled([slot(Promise.resolve(first)), slot(claimNext())]);
  let completed = 0;
  for (const result of slots) {
    if (result.status === 'rejected') throw result.reason;
    completed += result.value;
  }
  return completed;
}
