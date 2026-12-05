import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { projectRoleForUser } from '@/lib/auth/authorization';
import { prisma } from '@/lib/db/client';
import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { catalogFor } from '@/lib/workbench/connections/catalog';
import { boundTarget, lockedBinding, type Tx } from '@/lib/workbench/connections/store';
import type { Hook, Registration, Scope } from './contracts';

export async function checkMember({ workspaceId, actorId }: Scope, mode: 'run' | 'read' | 'deliver') {
  if (!workspaceId.startsWith('account:')) {
    const role = await projectRoleForUser(actorId, workspaceId);
    if (!role || (mode !== 'read' && role === 'viewer'))
      throw new WorkbenchProblem(403, '成员缺少当前空间的相应权限。');
  }
  await recheckWorkbenchActor(workspaceId, actorId, mode);
}

export async function checkDestination(tx: Tx, workspaceId: string, connectionId: string) {
  const binding = await lockedBinding(tx, workspaceId, connectionId);
  if (!binding.enabled || boundTarget(binding, catalogFor(workspaceId)).item.capability !== 'deliver')
    throw new WorkbenchProblem(422, '请选择当前空间已启用的投递连接。');
  return binding;
}

export async function registerHook(scope: Scope, input: Registration) {
  await checkMember(scope, 'run');
  const { workspaceId, actorId } = scope;
  if (input.action === 'todo') await checkMember({ workspaceId, actorId: input.assigneeId }, 'read');
  else await checkMember(scope, 'deliver');
  return prisma.$transaction(async (tx) => {
    const [release] = await tx.$queryRaw<{ name: string }[]>`SELECT name FROM workbench_flow_versions
      WHERE workspace_id=${workspaceId} AND flow_id=${input.flowId} AND version=${input.version}`;
    if (!release) throw new WorkbenchProblem(404, '当前空间找不到此发布版本。');
    const binding =
      input.action === 'notify' ? await checkDestination(tx, workspaceId, input.connectionId) : null;
    const assignee = input.action === 'todo' ? input.assigneeId : null;
    await tx.$executeRaw`INSERT INTO workbench_flow_hooks
      (id,workspace_id,actor_id,flow_id,version,event_kind,assignee_id,connection_id,catalog_id,connection_revision)
      VALUES (${randomUUID()},${workspaceId},${actorId},${input.flowId},${input.version},${input.event},
        ${assignee},${binding?.id ?? null},${binding?.catalog_id ?? null},${binding?.revision ?? null})
      ON CONFLICT DO NOTHING`;
    const [hook] = await tx.$queryRaw<Hook[]>`SELECT * FROM workbench_flow_hooks
      WHERE workspace_id=${workspaceId} AND actor_id=${actorId} AND flow_id=${input.flowId}
        AND version=${input.version} AND event_kind=${input.event}
        AND assignee_id IS NOT DISTINCT FROM ${assignee} AND connection_id IS NOT DISTINCT FROM ${binding?.id ?? null}`;
    return hook;
  });
}

export async function setHookEnabled(scope: Scope, id: string, enabled: boolean, consent = false) {
  if (enabled) await checkMember(scope, 'run');
  const selector = Prisma.sql`workspace_id=${scope.workspaceId} AND actor_id=${scope.actorId} AND id=${id}`;
  const [existing] = await prisma.$queryRaw<Hook[]>`SELECT * FROM workbench_flow_hooks WHERE ${selector}`;
  if (!existing) throw new WorkbenchProblem(404, '找不到此触发规则。');
  if (enabled && existing.assignee_id) await checkMember({ ...scope, actorId: existing.assignee_id }, 'read');
  if (enabled && existing.connection_id) {
    if (!consent) throw new WorkbenchProblem(422, '启用前请确认允许向绑定连接发送通知。');
    await checkMember(scope, 'deliver');
  }
  return prisma.$transaction(async (tx) => {
    const [hook] = await tx.$queryRaw<
      Hook[]
    >`SELECT * FROM workbench_flow_hooks WHERE ${selector} FOR UPDATE`;
    if (enabled && hook.connection_id) {
      const binding = await checkDestination(tx, scope.workspaceId, hook.connection_id);
      if (binding.catalog_id !== hook.catalog_id || binding.revision !== hook.connection_revision)
        throw new WorkbenchProblem(409, '投递连接版本已变更。');
    }
    await tx.$executeRaw`UPDATE workbench_flow_hooks SET enabled=${enabled} WHERE id=${id}`;
    if (!enabled)
      await tx.$executeRaw`UPDATE workbench_hook_deliveries SET state='skipped', reason='规则已暂停', updated_at=now()
      WHERE hook_id=${id} AND state='queued'`;
    return { id, enabled };
  });
}

export async function handleTodo(scope: Scope, id: string) {
  await checkMember(scope, 'read');
  if (!/^[1-9][0-9]{0,18}$/.test(id)) throw new WorkbenchProblem(404, '待办不存在。');
  const changed = await prisma.$executeRaw`UPDATE workbench_hook_deliveries d SET state='handled',
    updated_at=CASE WHEN d.state='handled' THEN d.updated_at ELSE now() END
    FROM workbench_flow_hooks h WHERE d.hook_id=h.id AND h.workspace_id=${scope.workspaceId}
      AND h.assignee_id=${scope.actorId} AND d.id=${id}::numeric AND d.state IN ('todo','handled')`;
  if (!changed) throw new WorkbenchProblem(404, '待办不存在。');
  return { id, state: 'handled' };
}
