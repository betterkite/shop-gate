import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { PrismaPermissionPolicyRepository, requireAction } from '@/lib/auth/action';
import { AuthorizationError, isActiveBan, isPlatformAdmin, type ProjectRole } from '@/lib/auth/authorization';
import { evaluatePermission, type PermissionAction } from '@/lib/auth/permissions';
import { prisma } from '@/lib/db/client';

export type WorkbenchMode = 'read' | 'edit' | 'run' | 'deliver';
export type WorkbenchAccess = { workspaceId: string; actorId: string; sessionId: string };
const capability: Record<WorkbenchMode, PermissionAction> = {
  read: 'workbench.read',
  edit: 'workbench.edit',
  run: 'workbench.run',
  deliver: 'workbench.deliver',
};
const projectCapability: Record<WorkbenchMode, PermissionAction> = {
  read: 'project.read',
  edit: 'project.update',
  run: 'agent.run',
  deliver: 'project.update',
};

export class WorkbenchProblem extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Scheduled jobs have no browser session. Resolve current account and membership for every execution. */
export async function recheckWorkbenchActor(workspaceId: string, actorId: string, mode: WorkbenchMode, additionalProjectActions: readonly PermissionAction[] = []) {
  if (!Object.hasOwn(capability, mode)) throw new WorkbenchProblem(403, '此操作需要工作台权限。');
  if (!/^[a-zA-Z0-9_.:-]{1,120}$/.test(workspaceId)) throw new WorkbenchProblem(400, '工作空间编号无效。');
  const user = await prisma.authUser.findUnique({
    where: { id: actorId },
    select: {
      id: true,
      role: true,
      banned: true,
      banExpires: true,
      mustChangePassword: true,
    },
  });
  if (!user || user.mustChangePassword || isActiveBan(user))
    throw new WorkbenchProblem(403, '当前账号无法执行此操作。');
  const personal = workspaceId.startsWith('account:');
  const admin = isPlatformAdmin(user);
  let role: ProjectRole | null = null;
  if (personal) {
    if (workspaceId !== 'account:' + actorId) throw new WorkbenchProblem(404, '找不到这个工作空间。');
  } else {
    const project = await prisma.project.findUnique({
      where: { id: workspaceId },
      select: {
        ownerId: true,
        memberships: { where: { userId: actorId }, select: { role: true }, take: 1 },
      },
    });
    const membership = project?.memberships[0]?.role;
    role =
      admin || project?.ownerId === actorId
        ? 'owner'
        : membership === 'owner' || membership === 'editor' || membership === 'viewer'
          ? membership
          : null;
    if (!project || !role) throw new WorkbenchProblem(404, '找不到这个工作空间。');
  }
  if (admin) return;
  const policy = await new PrismaPermissionPolicyRepository().resolvePolicy({
    userId: actorId,
    ...(!personal && { projectId: workspaceId }),
  });
  const actions = new Set<PermissionAction>(['workbench.read', capability[mode]]);
  if (!personal) {
    actions.add('project.read');
    actions.add(projectCapability[mode]);
    for (const action of additionalProjectActions) actions.add(action);
  }
  for (const action of actions) {
    if (
      !evaluatePermission({
        action,
        policy,
        actor: { id: actorId, platformRole: admin ? 'admin' : 'member' },
        ...(role && { project: { id: workspaceId, role } }),
      }).allowed
    )
      throw new WorkbenchProblem(403, '你没有在当前工作空间执行此操作的权限。');
  }
}

export async function requireWorkbenchAccess(
  headers: Headers,
  requested: string | null | undefined,
  mode: WorkbenchMode = 'read',
): Promise<WorkbenchAccess> {
  const actor = await requireAction({ headers, action: 'workbench.read' });
  const session = actor.session?.session;
  if (!session?.id || actor.localSystemAdmin) {
    throw new AuthorizationError('AUTHENTICATION_REQUIRED', 401, '请使用自己的账号登录工作台。');
  }
  const workspaceId = requested ?? 'account:' + actor.actorUserId;
  await recheckWorkbenchActor(workspaceId, actor.actorUserId, mode);
  const live = await prisma.authSession.findFirst({
    where: { id: session.id, userId: actor.actorUserId, impersonatedBy: null, expiresAt: { gt: new Date() } },
    select: { id: true },
  });
  if (!live) throw new AuthorizationError('AUTHENTICATION_REQUIRED', 401, '请使用自己的账号登录工作台。');
  return { workspaceId, actorId: actor.actorUserId, sessionId: session.id };
}

export function workbenchError(error: unknown): Response {
  let status = 500;
  let message = '工作台暂时无法完成此操作。请稍后重试。';
  if (error instanceof AuthorizationError || error instanceof WorkbenchProblem) {
    status = error.status;
    message = error.message;
  } else if (error instanceof z.ZodError || error instanceof SyntaxError) {
    status = 422;
    message = '输入内容无效，请核对后重新提交。';
  } else if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const code = error.meta?.code;
    if (code === 'SG101' || code === 'SG102' || code === 'SG103') {
      status = 409;
      message = code === 'SG101' ? '当前空间剩余的本月文本预算不足以运行这次任务。' :
        code === 'SG102' ? '当前空间剩余的本月图片预算不足以确认这个方案。' : '当前空间的文件存储额度不足。';
    }
    if (error.code === 'P2002' || error.code === 'P2034') {
      status = 409;
      message = '内容已变化，请刷新后重试。';
    }
    if (error.code === 'P2025') {
      status = 404;
      message = '记录不存在或已被移除。';
    }
  }
  return Response.json(
    { success: false, message, error: message },
    { status, headers: { 'Cache-Control': 'no-store' } },
  );
}
