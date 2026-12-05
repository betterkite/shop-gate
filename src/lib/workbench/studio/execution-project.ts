import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { requireAction } from '@/lib/auth/action';
import { prisma } from '@/lib/db/client';
import { requireWorkbenchAccess, WorkbenchProblem } from '../access';
import type { Draft, Scope } from './contracts';

export async function executionProject(h: Headers, scope: Scope, app: Draft, requestId: string) {
  if (scope.workspaceId !== 'account:' + scope.actorId)
    throw new WorkbenchProblem(403, '仅可在本人的个人应用中创建执行项目。');
  await requireWorkbenchAccess(h, scope.workspaceId, 'run');
  if (app.projectId) return app.projectId;
  const actor = await requireAction({ headers: h, action: 'project.create' });
  if (!actor.session || actor.actorUserId !== scope.actorId)
    throw new WorkbenchProblem(403, '请使用自己的账号创建项目。');

  // Stable across retries, tabs and a lost acknowledgement between provisioning and linking.
  const digest = createHash('sha256')
    .update(JSON.stringify([scope.workspaceId, app.id]))
    .digest('hex');
  const projectId = 'studio-' + digest.slice(0, 40);
  const available = async () => {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { ownerId: true, status: true },
    });
    if (!project) return false;
    if (project.ownerId !== scope.actorId) throw new WorkbenchProblem(409, '执行项目编号已被占用。');
    if (project.status === 'initializing') throw new WorkbenchProblem(409, '项目正在初始化，请稍后重试。');
    return true;
  };
  if (await available()) return projectId;
  const headers = new Headers(h);
  headers.set('content-type', 'application/json');
  headers.delete('content-length');
  headers.set('idempotency-key', projectId + ':' + requestId);
  // Invoke the normal handler in process so ownership, provisioning, quota and audit use one path.
  const { POST } = await import('@/app/api/projects/route');
  const response = await POST(
    new NextRequest('http://localhost/api/projects', {
      method: 'POST',
      headers,
      body: JSON.stringify({ projectId, name: app.title }),
    }),
  );
  if (!response.ok) {
    if ((response.status === 409 || response.status >= 500) && (await available())) return projectId;
    const result = await response.json().catch(() => null);
    throw new WorkbenchProblem(
      response.status,
      response.status < 500 && typeof result?.message === 'string'
        ? result.message
        : '执行项目创建未完成，请重试。',
    );
  }
  return projectId;
}
