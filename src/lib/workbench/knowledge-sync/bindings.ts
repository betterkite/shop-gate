import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { AgentStudioError, pageSize } from '@/lib/workbench/agents/contracts';
import { getDraft, listAgents } from '@/lib/workbench/agents/registry';
import { canManageWiki, requireWikiManager } from './management';
import { boundBranch, wikiBranches } from './catalog';

export interface AgentKnowledgeScope {
  workspaceId: string;
  actorId: string;
  agentId: string;
}
export interface WikiBinding {
  id: string;
  workspaceId: string;
  agentId: string;
  branchId: string;
  revision: string;
  createdBy: string;
}
export const bindingFields = Prisma.sql`id, workspace_id AS "workspaceId", agent_id AS "agentId",
  branch_id AS "branchId", branch_revision AS revision, created_by AS "createdBy"`;
export const missing = () => new WorkbenchProblem(404, '当前助手没有这个知识来源。');

export async function agentChoice(workspaceId: string, agentId: string) {
  try {
    const agent = await getDraft(workspaceId, agentId);
    return { id: agent.id, name: agent.definition.name };
  } catch (error) {
    if (error instanceof AgentStudioError && error.status === 404) throw missing();
    throw error;
  }
}
export async function agentChoices(workspaceId: string, offset: number) {
  const rows = await listAgents(workspaceId, offset);
  return {
    agents: rows.slice(0, pageSize).map((agent) => ({ id: agent.id, name: agent.definition.name })),
    nextOffset: rows.length > pageSize ? offset + pageSize : null,
  };
}

export async function bindWiki(scope: AgentKnowledgeScope, branchId: string, revision: string) {
  await requireWikiManager(scope.workspaceId, scope.actorId);
  const branch = boundBranch(scope.workspaceId, branchId, revision);
  const [binding] = await prisma.$queryRaw<
    { id: string; revision: string; createdBy: string }[]
  >`INSERT INTO workbench_wiki_bindings
    (workspace_id, id, agent_id, branch_id, branch_revision, created_by)
    SELECT workspace_id, ${randomUUID()}, id, ${branch.id}, ${branch.revision}, ${scope.actorId}
    FROM workbench_agents WHERE workspace_id = ${scope.workspaceId} AND id = ${scope.agentId}
    ON CONFLICT (workspace_id, agent_id, branch_id) DO UPDATE SET branch_id = EXCLUDED.branch_id
    RETURNING id, branch_revision AS revision, created_by AS "createdBy"`;
  if (!binding) throw missing();
  if (binding.createdBy !== scope.actorId && !(await canManageWiki(scope.workspaceId, binding.createdBy)))
    throw new WorkbenchProblem(409, '原授权者已无管理权限，请先撤销旧授权，再重新绑定。');
  if (binding.revision !== revision) throw new WorkbenchProblem(409, '请先解除旧授权，再绑定当前分支。');
  return { id: binding.id };
}

export async function revokeWiki(scope: AgentKnowledgeScope, bindingId: string) {
  await requireWikiManager(scope.workspaceId, scope.actorId);
  const count = await prisma.$executeRaw`DELETE FROM workbench_wiki_bindings
    WHERE workspace_id = ${scope.workspaceId} AND agent_id = ${scope.agentId} AND id = ${bindingId}`;
  if (!count) throw missing();
  return { revoked: true };
}

export async function bindingStatus(workspaceId: string, agentId: string) {
  const branches = wikiBranches(workspaceId);
  const rows = await prisma.$queryRaw<
    (WikiBinding & {
      checked: Date | null;
      due: Date;
      error: string | null;
      running: boolean;
      staged: boolean;
      nodes: number;
    })[]
  >`SELECT ${bindingFields}, checked_at AS checked, next_check_at AS due, last_error AS error,
    COALESCE(lease_until > now(), false) AS running,
    EXISTS (SELECT 1 FROM workbench_wiki_scan s WHERE s.workspace_id = b.workspace_id AND s.binding_id = b.id) AS staged,
    (SELECT count(*)::int FROM workbench_wiki_nodes n WHERE n.workspace_id = b.workspace_id AND n.binding_id = b.id) AS nodes
    FROM workbench_wiki_bindings b WHERE workspace_id = ${workspaceId} AND agent_id = ${agentId} ORDER BY branch_id`;
  const managers = new Map<string, boolean>();
  for (const actor of new Set(rows.map((r) => r.createdBy)))
    managers.set(actor, await canManageWiki(workspaceId, actor));
  return rows.map((row) => {
    const branch = branches.find((item) => item.id === row.branchId && item.revision === row.revision);
    return {
      id: row.id,
      branchId: row.branchId,
      label: branch?.label ?? row.branchId,
      current: Boolean(branch && managers.get(row.createdBy)),
      checked: row.checked?.toISOString() ?? null,
      due: row.due.toISOString(),
      error: row.error,
      pending: row.running || row.staged,
      nodes: row.nodes,
    };
  });
}
