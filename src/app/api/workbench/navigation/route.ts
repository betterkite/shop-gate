import { prisma } from '@/lib/db/client';
import { requireWorkbenchAccess, workbenchError, WorkbenchProblem } from '@/lib/workbench/access';
import { requireOwner } from '@/lib/workbench/governance/store';
import { requireManager } from '@/lib/workbench/model-connections/store';
import { workbenchSections } from '@/lib/workbench/navigation';

async function permitted(check: Promise<void>) {
  try {
    await check;
    return true;
  } catch (error) {
    if (error instanceof WorkbenchProblem && (error.status === 403 || error.status === 404)) return false;
    throw error;
  }
}

export async function GET(request: Request) {
  try {
    const scope = await requireWorkbenchAccess(
      request.headers,
      new URL(request.url).searchParams.get('workspace_id'),
      'read',
    );
    const personal = scope.workspaceId === 'account:' + scope.actorId;
    const [project, budget, models] = await Promise.all([
      personal
        ? null
        : prisma.project.findUnique({ where: { id: scope.workspaceId }, select: { name: true } }),
      permitted(requireOwner(scope)),
      permitted(requireManager(scope)),
    ]);
    if (!personal && !project) throw new WorkbenchProblem(404, '找不到这个工作空间。');
    const paths = workbenchSections
      .map((section) => section.path)
      .filter(
        (path) =>
          (path !== '/workbench/governance' || budget) && (path !== '/workbench/model-connections' || models),
      );
    return Response.json(
      { name: project?.name ?? '个人空间', paths },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return workbenchError(error);
  }
}
