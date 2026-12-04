import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { AgentStudioError, limits } from '@/lib/workbench/agents/contracts';
import { executeAgentRelease } from '@/lib/workbench/agents/runtime';
import { readConnection } from '@/lib/workbench/connections/runtime';
import { FlowError } from './design';
import { checkedOutput, claimNext, finishClaim, materials, ownsClaim, type Claim } from './execution';

export { enqueueFlow, getFlowOutcome } from './store';

async function execute(claim: Claim, signal: AbortSignal) {
  const { run, node } = claim;
  await recheckWorkbenchActor(run.workspaceId, run.actorId, 'run');
  if (!(await ownsClaim(claim))) throw new FlowError('节点执行权已失效');
  signal.throwIfAborted();
  const scope = { workspaceId: run.workspaceId, actorId: run.actorId, signal, operationId: run.id + ':' + node.id };
  const upstream = checkedOutput(materials(run, node));
  if (node.kind === 'agent') {
    const context = node.dependsOn.length ? '任务输入\n' + run.input + '\n\n上游结果\n' + upstream : upstream;
    if (context.length > limits.context) throw new FlowError('任务输入与上游结果合计超过智能体上下文限制');
    const instruction = node.role ? '角色：' + node.role + '\n' + node.instruction : node.instruction;
    const result = await executeAgentRelease({ ...scope, agentId: node.agentId, version: node.version, instruction, context });
    return checkedOutput(result.text);
  }
  if (node.kind === 'connector') {
    const result = await readConnection({ ...scope, connectionId: node.connectionId, input: upstream });
    return checkedOutput(result.text);
  }
  return upstream;
}

async function workOne() {
  const claim = await claimNext();
  if (!claim) return 0;
  if (claim === 'expired') return 1;
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 75000);
  let checking = false;
  const watch = setInterval(async () => {
    if (checking) return;
    checking = true;
    try { if (!(await ownsClaim(claim))) controller.abort(); }
    catch { controller.abort(); }
    finally { checking = false; }
  }, 1000);
  let result: { output: string } | { error: string };
  try {
    const stopped = new Promise<never>((_, reject) => controller.signal.addEventListener('abort',
      () => reject(new FlowError('执行已中止，请核对节点结果')), { once: true }));
    result = { output: await Promise.race([execute(claim, controller.signal), stopped]) };
  } catch (error) {
    result = { error: error instanceof FlowError || error instanceof WorkbenchProblem || error instanceof AgentStudioError ? error.message : '节点执行失败，请检查成员权限、绑定版本和输入' };
  } finally {
    clearTimeout(deadline);
    clearInterval(watch);
  }
  await finishClaim(claim, result);
  return 1;
}

// Keep a worker pass bounded even when new runs arrive continuously.
export async function tickFlows(): Promise<number> {
  const counts = await Promise.all([workOne(), workOne()]);
  return counts.reduce<number>((total, count) => total + count, 0);
}
