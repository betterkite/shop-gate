import type { Prisma } from '@prisma/client';
import { requireAction, PrismaPermissionPolicyRepository } from '@/lib/auth/action';
import { AuthorizationError, isPlatformAdmin } from '@/lib/auth/authorization';
import { evaluatePermission, type PermissionAction } from '@/lib/auth/permissions';
import { prisma } from '@/lib/db/client';
import {
  requireWorkbenchAccess,
  WorkbenchProblem,
  type WorkbenchAccess,
  type WorkbenchMode,
} from '@/lib/workbench/access';

export const unavailable = () => new WorkbenchProblem(404, '未找到这项项目成果，或当前账号无权查看。');
export function projectFilter(a: WorkbenchAccess): Prisma.ProjectWhereInput {
  if (a.workspaceId === 'account:' + a.actorId) return { ownerId: a.actorId };
  return {
    id: a.workspaceId,
    OR: [
      { ownerId: a.actorId },
      { memberships: { some: { userId: a.actorId, role: { in: ['owner', 'editor', 'viewer'] } } } },
    ],
  };
}
export async function projectAccess(
  headers: Headers,
  workspace: string,
  id: string,
  mode: WorkbenchMode = 'read',
) {
  const access = await requireWorkbenchAccess(headers, workspace, mode);
  if (!workspace.startsWith('account:') && workspace !== id) throw unavailable();
  const project = await prisma.project.findFirst({
    where: { AND: [projectFilter(access), { id }] },
    select: {
      id: true,
      name: true,
      status: true,
      repoPath: true,
      previewPort: true,
      previewUrl: true,
      lastActiveAt: true,
    },
  });
  if (!project) throw unavailable();
  const actor = await requireAction({ headers, action: 'project.read', projectId: id });
  if (actor.actorUserId !== access.actorId) throw unavailable();
  return { access, project };
}
export async function allowed(headers: Headers, action: PermissionAction, project?: string) {
  try {
    await requireAction({ headers, action, projectId: project });
    return true;
  } catch (err) {
    if (err instanceof AuthorizationError && [403, 404].includes(err.status)) return false;
    throw err;
  }
}
export async function projectDirectory(headers: Headers, workspace: string, query: string, page: number) {
  const access = await requireWorkbenchAccess(headers, workspace, 'read');
  if (workspace.startsWith('account:')) {
    const user = await prisma.authUser.findUniqueOrThrow({
      where: { id: access.actorId },
      select: { role: true },
    });
    const policy = await new PrismaPermissionPolicyRepository().resolvePolicy({ userId: access.actorId });
    if (
      !evaluatePermission({
        action: 'project.read',
        actor: { id: access.actorId, platformRole: isPlatformAdmin(user) ? 'admin' : 'member' },
        project: { id: 'owned-projects', role: 'owner' },
        policy,
      }).allowed
    )
      throw new WorkbenchProblem(403, '当前账号缺少查看项目的权限。');
  }
  const where = {
    ...projectFilter(access),
    ...(query && { name: { contains: query, mode: 'insensitive' as const } }),
  };
  const [rows, total] = await prisma.$transaction(
    [
      prisma.project.findMany({
        where,
        select: { id: true, name: true, status: true, lastActiveAt: true },
        orderBy: [{ lastActiveAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * 20,
        take: 20,
      }),
      prisma.project.count({ where }),
    ],
    { isolationLevel: 'RepeatableRead' },
  );
  return {
    rows,
    total,
    canCreate: workspace.startsWith('account:') && (await allowed(headers, 'project.create')),
  };
}
