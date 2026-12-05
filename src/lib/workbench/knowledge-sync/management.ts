import { PrismaPermissionPolicyRepository } from '@/lib/auth/action';
import { isPlatformAdmin, projectRoleForUser } from '@/lib/auth/authorization';
import { evaluatePermission } from '@/lib/auth/permissions';
import { prisma } from '@/lib/db/client';
import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';

// The same live authority is required for an interactive mutation and for use of a stored grant.
export async function requireWikiManager(workspaceId: string, actorId: string) {
  await recheckWorkbenchActor(workspaceId, actorId, 'read');
  if (workspaceId === 'account:' + actorId) return;
  const role = await projectRoleForUser(actorId, workspaceId);
  const denied = () => new WorkbenchProblem(403, '请由当前空间管理员管理飞书资料分支。');
  if (!role) throw denied();
  const [user, policy] = await Promise.all([
    prisma.authUser.findUnique({ where: { id: actorId }, select: { role: true } }),
    new PrismaPermissionPolicyRepository().resolvePolicy({ userId: actorId, projectId: workspaceId }),
  ]);
  if (!user) throw denied();
  const decision = evaluatePermission({
    action: 'project.services.manage',
    project: { id: workspaceId, role },
    actor: { id: actorId, platformRole: isPlatformAdmin(user) ? 'admin' : 'member' },
    policy,
  });
  if (decision.allowed || (role === 'owner' && decision.reason === 'PROFILE_NOT_GRANTED')) return;
  throw denied();
}

export async function canManageWiki(workspaceId: string, actorId: string) {
  try {
    await requireWikiManager(workspaceId, actorId);
    return true;
  } catch (error) {
    if (error instanceof WorkbenchProblem && [403, 404].includes(error.status)) return false;
    throw error;
  }
}
