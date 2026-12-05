import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem, recheckWorkbenchActor } from '@/lib/workbench/access';
import { listConnectionChoices } from '@/lib/workbench/connections/store';
import type { History, Hook, Scope } from './contracts';
import { checkMember } from './store';

export async function hookDashboard(
  scope: Scope,
  before?: string | null,
  view: 'history' | 'todos' = 'history',
) {
  await checkMember(scope, 'read');
  if (before != null && !/^[1-9][0-9]{0,18}$/.test(before)) throw new WorkbenchProblem(422, '历史游标无效。');
  const { workspaceId, actorId } = scope;
  async function allowed(mode: 'edit' | 'run' | 'deliver') {
    try {
      if (mode === 'edit') await recheckWorkbenchActor(workspaceId, actorId, 'edit');
      else await checkMember(scope, mode);
      return true;
    } catch (error) {
      if (error instanceof WorkbenchProblem && [403, 404].includes(error.status)) return false;
      throw error;
    }
  }
  const canPause = await allowed('edit');
  const canManage = canPause && (await allowed('run'));
  const canNotify = canManage && (await allowed('deliver'));
  const scopeFilter =
    view === 'todos'
      ? Prisma.sql`h.assignee_id=${actorId} AND d.state='todo'`
      : Prisma.sql`(h.actor_id=${actorId} OR (h.assignee_id=${actorId} AND d.state IN ('todo','handled')))`;
  const [rules, entries, releases, connections, project] = await Promise.all([
    prisma.$queryRaw<(Hook & { name: string; destination: string })[]>`SELECT h.*,v.name,
      COALESCE(c.label,h.assignee_id) AS destination FROM workbench_flow_hooks h
      JOIN workbench_flow_versions v USING (workspace_id,flow_id,version)
      LEFT JOIN workbench_connections c ON (c.workspace_id,c.id)=(h.workspace_id,h.connection_id)
      WHERE h.workspace_id=${workspaceId} AND h.actor_id=${actorId} ORDER BY h.created_at DESC,h.id`,
    prisma.$queryRaw<
      History[]
    >`SELECT d.id::text,d.hook_id,d.source_event::text,d.state,d.reason,d.receipt,d.run_id,d.node_id,
      v.name,h.version,h.event_kind,e.created_at AS occurred_at,
      CASE WHEN h.actor_id=${actorId} THEN left(e.detail,500) END AS source_detail,d.updated_at,h.assignee_id,COALESCE(c.label,h.assignee_id) AS destination
      FROM workbench_hook_deliveries d JOIN workbench_flow_hooks h ON h.id=d.hook_id
      JOIN workbench_flow_versions v USING (workspace_id,flow_id,version) JOIN workbench_flow_events e ON e.id=d.source_event
      LEFT JOIN workbench_connections c ON (c.workspace_id,c.id)=(h.workspace_id,h.connection_id)
      WHERE h.workspace_id=${workspaceId} AND ${scopeFilter}
      ${before ? Prisma.sql`AND d.id<${before}::numeric` : Prisma.empty} ORDER BY d.id DESC LIMIT 31`,
    canManage
      ? prisma.$queryRaw<{ flow_id: string; version: number; name: string }[]>`SELECT flow_id,version,name
      FROM workbench_flow_versions WHERE workspace_id=${workspaceId} ORDER BY name,flow_id,version DESC`
      : [],
    canNotify ? listConnectionChoices(workspaceId, 'deliver') : [],
    canManage && !workspaceId.startsWith('account:')
      ? prisma.project.findUnique({
          where: { id: workspaceId },
          select: {
            owner: { select: { id: true, name: true } },
            memberships: {
              where: { role: { in: ['owner', 'editor', 'viewer'] } },
              select: { user: { select: { id: true, name: true } } },
            },
          },
        })
      : null,
  ]);
  const members = new Map([[actorId, actorId]]);
  if (project?.owner) members.set(project.owner.id, project.owner.name);
  for (const { user } of project?.memberships ?? []) members.set(user.id, user.name);
  return {
    rules,
    rows: entries.slice(0, 30),
    next: entries.length > 30 ? entries[29].id : null,
    canPause,
    canManage,
    canNotify,
    releases,
    connections,
    members: [...members].map(([id, name]) => ({ id, name })),
  };
}
