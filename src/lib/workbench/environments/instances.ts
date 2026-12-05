import { AsyncLocalStorage } from 'node:async_hooks';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { projectRoleForUser } from '@/lib/auth/authorization';
import { recheckWorkbenchActor, WorkbenchProblem } from '../access';
import { boundTarget, lockedBinding, type Tx } from '../connections/store';
import { catalogFor, type Target } from '../connections/catalog';
import { hasProjectFiles } from './registry';

type Scope = { workspaceId: string; actorId: string };
type Identity = Scope & { chatId: string };
// Set only by the worker that claimed a persisted private turn.
export const environmentChat = new AsyncLocalStorage<Identity>();

export async function isEnvironmentOwner(s: Scope) {
  return (
    s.workspaceId === 'account:' + s.actorId ||
    (await projectRoleForUser(s.actorId, s.workspaceId)) === 'owner'
  );
}

export async function environmentDefault(ws: string) {
  const [row] = await prisma.$queryRaw<{ id: string | null; revision: number }[]>`SELECT
    connection_id AS id, revision FROM workbench_environment_defaults WHERE workspace_id=${ws}`;
  return row ?? { id: null, revision: 0 };
}

export async function saveEnvironmentDefault(s: Scope, id: string | null, revision: number) {
  await recheckWorkbenchActor(s.workspaceId, s.actorId, 'edit');
  if (!(await isEnvironmentOwner(s))) throw new WorkbenchProblem(403, '请由空间负责人设置默认运行环境。');
  return prisma.$transaction(async (tx) => {
    if (id) {
      const row = await lockedBinding(tx, s.workspaceId, id);
      const target = boundTarget(row, catalogFor(s.workspaceId));
      if (!row.enabled || !target.runner || !hasProjectFiles(target.runner))
        throw new WorkbenchProblem(409, '请选择本空间已启用的项目文件环境。');
    }
    const changed =
      revision === 0
        ? await tx.$executeRaw`INSERT INTO workbench_environment_defaults(workspace_id,connection_id,revision,updated_by)
          VALUES (${s.workspaceId},${id},1,${s.actorId}) ON CONFLICT DO NOTHING`
        : await tx.$executeRaw`UPDATE workbench_environment_defaults SET connection_id=${id},revision=revision+1,updated_by=${s.actorId}
          WHERE workspace_id=${s.workspaceId} AND revision=${revision}`;
    if (changed !== 1) throw new WorkbenchProblem(409, '默认环境已更新，请重新载入。');
    return { id, revision: revision + 1 };
  });
}

// On retry keep the claimed environment even if the workspace default has changed.
export async function defaultForOperation(s: Scope, operationId: string) {
  const [old] = await prisma.$queryRaw<
    { id: string }[]
  >`SELECT connection_id AS id FROM workbench_connection_operations
    WHERE workspace_id=${s.workspaceId} AND actor_id=${s.actorId} AND operation_id=${operationId} AND kind='read'`;
  const id = old?.id ?? (await environmentDefault(s.workspaceId)).id;
  if (!id) throw new WorkbenchProblem(409, '请先选择项目环境，或由负责人设置空间默认环境。');
  return id;
}

export async function createInstance(
  tx: Tx,
  s: Scope & { connectionId: string },
  id: string,
  target: Target,
) {
  const chat = environmentChat.getStore();
  const chatId = chat?.workspaceId === s.workspaceId && chat.actorId === s.actorId ? chat.chatId : null;
  await tx.$executeRaw`INSERT INTO workbench_environment_instances
    (id,workspace_id,connection_id,actor_id,chat_id,environment_label,runner_kind,runner_revision,expires_at)
    VALUES (${id},${s.workspaceId},${s.connectionId},${s.actorId},${chatId},${target.item.label},${target.runner!.kind},${target.revision},
      clock_timestamp()+${target.runner!.leaseSeconds ?? 12}::int*interval '1 second')`;
}

export type EnvironmentInstance = {
  id: string;
  label: string;
  kind: 'local' | 'ssh' | 'k3s';
  status: string;
  started: Date;
  expires: Date;
  ended: Date | null;
  chatId: string | null;
};
export async function listInstances(s: Scope, chatId?: string) {
  await recheckWorkbenchActor(s.workspaceId, s.actorId, 'read');
  const owner = !chatId && (await isEnvironmentOwner(s));
  return prisma.$queryRaw<
    EnvironmentInstance[]
  >`SELECT id,environment_label AS label,runner_kind AS kind,status,
    created_at AS started,expires_at AS expires,finished_at AS ended,
    CASE WHEN actor_id=${s.actorId} THEN chat_id END AS "chatId"
    FROM workbench_environment_instances WHERE workspace_id=${s.workspaceId}
    ${owner ? Prisma.empty : Prisma.sql`AND actor_id=${s.actorId}`}
    ${chatId ? Prisma.sql`AND chat_id=${chatId}` : Prisma.empty}
    ORDER BY created_at DESC,id DESC LIMIT 50`;
}

export async function stopInstance(s: Scope, id: string) {
  await recheckWorkbenchActor(s.workspaceId, s.actorId, 'run');
  const owner = await isEnvironmentOwner(s);
  const [row] = await prisma.$queryRaw<{ status: string }[]>`UPDATE workbench_environment_instances SET
    status=CASE WHEN status='running' THEN 'stopping' ELSE status END
    WHERE id=${id} AND workspace_id=${s.workspaceId} AND (${owner} OR actor_id=${s.actorId}) RETURNING status`;
  if (!row) throw new WorkbenchProblem(404, '找不到可管理的运行实例。');
  return row;
}

export async function canContinue(id: string) {
  const [r] = await prisma.$queryRaw<
    { active: boolean }[]
  >`SELECT status='running' AND expires_at>clock_timestamp() AS active
    FROM workbench_environment_instances WHERE id=${id}`;
  return r?.active === true;
}

export async function monitorInstance<T>(
  id: string,
  signal: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
) {
  const stop = new AbortController();
  const combined = AbortSignal.any([signal, stop.signal]);
  let checking = false;
  let monitorError: unknown;
  async function check() {
    if (checking || stop.signal.aborted) return;
    checking = true;
    try {
      if (!(await canContinue(id))) stop.abort();
    } catch (error) {
      monitorError = error;
      stop.abort();
    } finally {
      checking = false;
    }
  }
  await check();
  combined.throwIfAborted();
  const timer = setInterval(() => void check(), 250);
  try {
    return await run(combined);
  } finally {
    clearInterval(timer);
    if (monitorError) throw monitorError;
  }
}

// Lock the instance before persisting the connection receipt. A committed stop wins over a late reply.
export async function finishInstance(tx: Tx, id: string, success: boolean) {
  const [row] = await tx.$queryRaw<{ status: string }[]>`UPDATE workbench_environment_instances SET
    status=CASE WHEN status='stopping' THEN 'stopped' WHEN expires_at<=clock_timestamp() THEN 'expired'
      WHEN ${success} THEN 'succeeded' ELSE 'failed' END,finished_at=clock_timestamp()
    WHERE id=${id} AND status IN ('running','stopping') RETURNING status`;
  return row?.status;
}

// If the owning worker disappeared, fence future replies and mark its operation failed.
// No claim about a remote OS process is inferred from the missing acknowledgement.
export async function reapEnvironmentInstances() {
  return prisma.$executeRaw`WITH overdue AS (
    SELECT id FROM workbench_environment_instances WHERE status IN ('running','stopping')
    AND expires_at < clock_timestamp()-interval '10 seconds' ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
  ), lost AS (UPDATE workbench_environment_instances i SET status='unconfirmed',finished_at=clock_timestamp()
    FROM overdue WHERE i.id=overdue.id RETURNING i.id)
    UPDATE workbench_connection_operations o SET status='failed',finished_at=clock_timestamp(),result_text=NULL
    FROM lost WHERE o.id=lost.id AND o.status='pending'`;
}
