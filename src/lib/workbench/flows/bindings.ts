import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { resolveAgentRelease } from '@/lib/workbench/agents/registry';
import { AgentStudioError, limits } from '@/lib/workbench/agents/contracts';
import { listConnectionChoices } from '@/lib/workbench/connections/store';
import { FlowError } from './design';
import type { FlowNode } from './types';

export async function validateBindings(workspaceId: string, nodes: FlowNode[]) {
  const connections = nodes.some(n => n.kind === 'connector') ? await listConnectionChoices(workspaceId, 'read') : [];
  for (const node of nodes) {
    if (node.kind === 'agent') {
      const prompt = node.role ? '角色：' + node.role + '\n' + node.instruction : node.instruction;
      if (prompt.length > limits.instruction) throw new FlowError(node.name + ' 的角色和指令合计超过智能体长度限制');
      try { await resolveAgentRelease(workspaceId, node.agentId, node.version); }
      catch (err) {
        if (err instanceof AgentStudioError && err.status === 404) throw new FlowError(node.name + ' 引用了不可用的智能体版本');
        throw err;
      }
    }
    if (node.kind === 'connector' && !connections.some(c => c.id === node.connectionId)) {
      throw new FlowError(node.name + ' 需要当前工作空间中已启用的只读连接');
    }
    if (node.kind === 'review' && node.assignee) {
      try { await recheckWorkbenchActor(workspaceId, node.assignee, 'run'); }
      catch (err) {
        if (err instanceof WorkbenchProblem && [403,404].includes(err.status)) throw new FlowError(node.name + ' 的审批成员缺少工作空间运行权限');
        throw err;
      }
    }
  }
}
