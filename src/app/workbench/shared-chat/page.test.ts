import { randomUUID } from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { readShared } from '@/lib/workbench/chat/controls';
import Page from './page';

vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/lib/workbench/access', async original => ({
  ...await original<typeof import('@/lib/workbench/access')>(), requireWorkbenchAccess: vi.fn(),
}));
vi.mock('@/lib/workbench/chat/controls', () => ({ readShared: vi.fn() }));

it('uses the authenticated reader for a shared page and hides the transcript on a denied later page', async () => {
  const scope = { workspaceId: 'team', actorId: 'session-reader', sessionId: 'session' };
  const id = randomUUID();
  vi.mocked(requireWorkbenchAccess).mockResolvedValue(scope);
  vi.mocked(readShared).mockResolvedValueOnce({
    title: '成员标题', agent: '助手', turns: [{ seq: 1, question: '成员问题', answer: '成员答复' }], more: false,
  }).mockRejectedValueOnce(new WorkbenchProblem(404, '共享已结束或链接无效。'));
  const query = { workspace_id: scope.workspaceId, id, actorId: 'forged-owner' };
  const first = renderToStaticMarkup(await Page({ searchParams: Promise.resolve(query) }));
  expect(requireWorkbenchAccess).toHaveBeenCalledWith(expect.any(Headers), scope.workspaceId, 'read');
  expect(readShared).toHaveBeenNthCalledWith(1, scope, id, undefined);
  expect(first).toContain('成员答复');
  const denied = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ ...query, before: '2' }) }));
  expect(readShared).toHaveBeenNthCalledWith(2, scope, id, 2);
  expect(denied).toContain('共享已结束或链接无效');
  expect(denied).not.toMatch(/成员标题|成员问题|成员答复/);
});
