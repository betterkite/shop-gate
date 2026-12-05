import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GET as list, POST as create } from '@/app/api/workbench/library/route';
import { GET as detail, POST as change } from '@/app/api/workbench/library/[id]/route';
import { GET as download } from '@/app/api/workbench/library/[id]/download/route';
import { POST as upload } from '@/app/api/workbench/library/import/route';
import { pdfFixture, workbookFixture } from '@/lib/workbench/documents/report-fixtures.test-support';
import { searchLibrary } from '@/lib/workbench/library/runtime';
import { referencePath, SNIPPET_LENGTH } from '@/lib/workbench/library/types';

const session = vi.hoisted(() => ({ actor: 'editor' }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-test-actor': session.actor }) }));
vi.mock('next/navigation', async (importActual) => ({
  ...(await importActual<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
let db: PrismaClient;
vi.mock('@/lib/db/client', () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, property) {
        const value = Reflect.get(db, property);
        return typeof value === 'function' ? value.bind(db) : value;
      },
    },
  ),
}));
vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));
vi.mock('@/lib/workbench/access', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/workbench/access')>()),
  requireWorkbenchAccess: vi.fn(async (headers: Headers, workspaceId: string, mode: string) => {
    const actorId = headers.get('x-test-actor');
    const shared = workspaceId === 'team' && ['editor', 'viewer'].includes(actorId || '');
    if (!actorId || (!shared && workspaceId !== 'account:' + actorId)) throw new Error('forbidden');
    if (mode === 'edit' && actorId === 'viewer') throw new Error('forbidden');
    return { workspaceId, actorId, sessionId: 'session' };
  }),
  workbenchError: (error: Error) =>
    Response.json({ error: error.message }, { status: error.message === 'forbidden' ? 403 : 500 }),
}));

function request(
  workspace: string,
  actor: string,
  options: { body?: BodyInit; mime?: string; params?: Record<string, string> } = {},
) {
  return new Request(
    'http://localhost/api/workbench/library?' +
      new URLSearchParams({ workspace_id: workspace, ...options.params }),
    {
      method: options.body === undefined ? 'GET' : 'POST',
      body: options.body,
      headers: { 'x-test-actor': actor, 'Content-Type': options.mime || 'application/json' },
    },
  );
}
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const edit = (id: string, action: string, version = 1, payload = {}) =>
  change(
    request('team', 'editor', {
      body: JSON.stringify({ action, version, ...payload }),
    }),
    context(id),
  );

describe.runIf(process.env.SHOPGATE_LIBRARY_TEST_POSTGRES === '1')(
  'library routes on disposable PostgreSQL',
  () => {
    let fixtureDb: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    beforeAll(async () => {
      fixtureDb = await openWorkbenchDatabase([
        '20261204010600_workbench_library',
      ]);
      db = new PrismaClient({ datasourceUrl: fixtureDb.url });
    }, 60000);
    afterAll(async () => {
      await db?.$disconnect();
      await fixtureDb?.close();

    });

    it('requires explicit scope and edit for drafts, import, review, revise and publish', async () => {
      expect((await list(new Request('http://localhost/api/workbench/library'))).status).toBe(400);
      for (const fn of [create, upload]) {
        expect((await fn(request('team', 'viewer', { body: '{}' }))).status).toBe(403);
      }
      for (const action of ['review', 'revise', 'publish']) {
        expect(
          (
            await change(
              request('team', 'viewer', { body: JSON.stringify({ action, version: 1 }) }),
              context('any'),
            )
          ).status,
        ).toBe(403);
      }
      expect((await list(request('team', 'viewer', { params: { drafts: '1' } }))).status).toBe(403);
      expect((await create(request('account:other', 'editor', { body: '{}' }))).status).toBe(403);
      expect(
        (
          await create(
            request('team', 'editor', {
              body: JSON.stringify({ workspace_id: 'account:editor', title: 'A', text: 'B' }),
            }),
          )
        ).status,
      ).toBe(400);
      expect((await edit('method-overview', 'revise')).status).toBe(403);
      expect((await edit('skill-commerce-metrics', 'publish')).status).toBe(403);
    });

    it('preserves imported bytes and authorship, hides drafts, and bounds published retrieval to the authorized workspace', async () => {
      const text = '\uFEFF' + '🛍️'.repeat(400) + 'searchneedle' + '小票'.repeat(500) + '\r\n';
      const response = await upload(
        request('team', 'editor', {
          mime: 'application/octet-stream',
          body: new TextEncoder().encode(text),
          params: { filename: '门店笔记.md' },
        }),
      );
      expect(response.status).toBe(201);
      const { id } = await response.json(),
        ref = referencePath('team', id, 1);
      const get = (scope: string, draft = false) =>
        detail(request(scope, 'editor', { params: draft ? { drafts: '1' } : {} }), context(id));
      expect((await get('team')).status).toBe(404);
      expect(await searchLibrary('team', 'searchneedle')).toEqual([]);
      expect((await edit(id, 'publish')).status).toBe(409);
      expect((await edit(id, 'review')).status).toBe(200);
      expect((await edit(id, 'publish')).status).toBe(200);
      expect(await (await get('team')).json()).toMatchObject({
        kind: 'document',
        filename: '门店笔记.md',
        versions: [
          { version: 1, author: 'editor', reviewer: 'editor', publisher: 'editor', status: 'published' },
        ],
      });
      const file = await download(request('team', 'viewer'), context(id));
      expect(file.headers.get('content-disposition')).toContain("filename*=UTF-8''");
      expect(Buffer.from(await file.arrayBuffer())).toEqual(Buffer.from(text));
      const hits = await searchLibrary('team', 'searchneedle', 1);
      expect(hits).toHaveLength(1);
      expect(hits[0].text).toContain('searchneedle');
      expect(hits[0].text.length).toBeLessThanOrEqual(SNIPPET_LENGTH);
      expect(await searchLibrary('account:editor', 'searchneedle')).toEqual([]);
      expect(await searchLibrary('account:editor', ref)).toEqual([]);
      const citation = new URL(ref, 'http://localhost').href;
      expect(await searchLibrary('team', citation)).toMatchObject([{ id, version: 1 }]);
      expect(await searchLibrary('account:editor', citation)).toEqual([]);
      expect((await get('account:editor', true)).status).toBe(404);
      expect((await download(request('account:editor', 'editor'), context(id))).status).toBe(404);
      expect(
        (
          await change(
            request('account:editor', 'editor', { body: JSON.stringify({ action: 'review', version: 1 }) }),
            context(id),
          )
        ).status,
      ).toBe(404);

      const changes = await Promise.all(
        ['revised amber', 'revised indigo'].map((body) =>
          edit(id, 'revise', 1, { title: '修订记录', text: body }),
        ),
      );
      expect(changes.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await (await get('team')).json()).version).toBe(1);
      expect((await (await get('team', true)).json()).version).toBe(2);
      expect(await searchLibrary('team', 'revised')).toEqual([]);
      expect((await edit(id, 'review', 2)).status).toBe(200);
      expect((await edit(id, 'publish', 2)).status).toBe(200);
      expect(await searchLibrary('team', 'searchneedle')).toEqual([]);
      expect(await searchLibrary('team', ref)).toMatchObject([{ id, version: 1 }]);
      const history = await (
        await list(request('team', 'viewer', { params: { q: 'searchneedle', version: '1' } }))
      ).json();
      expect(history.entries).toMatchObject([{ id, version: 1 }]);
      await expect(db.$executeRaw`UPDATE workbench_library_versions SET body = 'overwrite'
      WHERE workspace_id = 'team' AND item_id = ${id} AND version = 1`).rejects.toThrow(/immutable/);
    });

    it('imports business reports as private drafts and publishes bounded, located text into the receiving workspace', async () => {
      for (const [filename, bytes, query, location] of [
        ['测试订单.xlsx', workbookFixture(), '订单末项', '工作表「订单」第 310 行'],
        ['测试账单.pdf', pdfFixture(['begin', 'REC-995']), 'REC-995', '第 2 页'],
        ['测试库存.csv', Buffer.from('sku,onhand\n' + 'a,1\n'.repeat(1800) + 'TAILSKU,7'), 'TAILSKU', '第 1802 行'],
      ] as const) {
        const res = await upload(request('team', 'editor', { body:new Uint8Array(bytes), mime:'application/octet-stream', params:{filename} }));
        expect(res.status).toBe(201);
        const {id} = await res.json();
        const find = async (workspace: string) => (await searchLibrary(workspace, query)).find(hit => hit.id === id);
        expect(await find('team')).toBeUndefined();
        expect((await edit(id, 'review')).status).toBe(200);
        expect((await edit(id, 'publish')).status).toBe(200);
        expect(await find('team')).toMatchObject({id, version:1, text:expect.stringContaining(location)});
        expect(await find('account:editor')).toBeUndefined();
        const file = await download(request('team', 'viewer'), context(id));
        expect(await file.text()).toContain(query);
        if (!filename.endsWith('.csv')) expect(file.headers.get('content-disposition')).toContain('.txt');
      }
    });

    it('renders scoped published links, UTF-8 import and editorial controls at the normal library page', async () => {
      const { default: page } = await import('@/app/workbench/library/page');
      const { renderToStaticMarkup } = await import('react-dom/server');
      const render = async (params: Record<string, string>) =>
        renderToStaticMarkup(
          await page({ searchParams: Promise.resolve({ workspace_id: 'team', ...params }) }),
        );
      const html = await render({ drafts: '1', kind: 'method' });
      expect(html).toContain('新建笔记');
      expect(html).toContain('导入 UTF-8 文档');
      expect(html).toContain('版本记录');
      expect(html).toContain('复制 Agent / 工作流引用');
      for (const match of html.matchAll(/href="(\/(?:api\/)?workbench\/library[^"]*)"/g)) {
        expect(match[1]).toContain('workspace_id=team');
      }
      session.actor = 'viewer';
      try {
        const viewed = await render({ kind: 'skill', q: 'commerce-metrics', filter_version: '1.1.0' });
        expect(viewed).toContain('v1.1.0');
        expect(viewed).not.toContain('管理草稿与发布');
        expect(viewed).not.toContain('新建笔记');
      } finally {
        session.actor = 'editor';
      }
    });

    it('keeps personal notes private and returns pinned shipped releases', async () => {
      const saved = await create(
        request('account:editor', 'editor', {
          body: JSON.stringify({ title: '盘点', text: 'personalnote' }),
        }),
      );
      expect(saved.status).toBe(201);
      const { id } = await saved.json();
      expect((await detail(request('team', 'editor', { params: { drafts: '1' } }), context(id))).status).toBe(
        404,
      );
      const [hit] = await searchLibrary('team', referencePath('team', 'skill-commerce-metrics', 1_001_000));
      expect(hit).toMatchObject({ id: 'skill-commerce-metrics', version: 1_001_000 });
      expect(await searchLibrary('team', '')).toEqual([]);
    });
  },
);
