import { createHash, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../../scripts/checks/isolated-postgres.mjs';
import { GET as list, POST } from './route';
import { GET as download } from './package/route';
import { browseLibrary, getLibraryDetail, searchLibrary } from '@/lib/workbench/library/runtime';
import { changeAsset } from '@/lib/workbench/library/repository';
import { referencePath } from '@/lib/workbench/library/types';

let db: PrismaClient;
let target: string;
let sourceEditor = true;
let sourceCanDeliver = true;
let packageDigest: string;
vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));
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
vi.mock('@/lib/workbench/access', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/workbench/access')>();
  async function check(workspace: string, actor: string, mode: string) {
    const member =
      workspace === 'source'
        ? actor === 'alice'
        : workspace === target
          ? ['alice', 'bob', 'viewer'].includes(actor)
          : workspace === 'third' && actor === 'third-editor';
    if (!member) throw new actual.WorkbenchProblem(404, '无权访问。');
    if (mode === 'deliver' && !(workspace === 'source' && actor === 'alice' && sourceCanDeliver))
      throw new actual.WorkbenchProblem(403, '没有分享权限。');
    if (
      mode === 'edit' &&
      !(workspace === 'source' && actor === 'alice' && sourceEditor) &&
      !(workspace === target && actor === 'bob') &&
      actor !== 'third-editor'
    )
      throw new actual.WorkbenchProblem(403, '没有编辑权限。');
  }
  return {
    ...actual,
    recheckWorkbenchActor: check,
    requireWorkbenchAccess: async (headers: Headers, workspace: string, mode: string) => {
      const actorId = headers.get('x-fixture-actor') ?? '';
      await check(workspace, actorId, mode);
      return { workspaceId: workspace, actorId, sessionId: 'fixture-session' };
    },
  };
});

function request(workspace: string, actor: string, body?: object, extra: Record<string, string> = {}) {
  return new Request(
    'http://localhost/api/workbench/library/skill-sharing?' +
      new URLSearchParams({ workspace_id: workspace, ...extra }),
    {
      method: body ? 'POST' : 'GET',
      headers: { 'x-fixture-actor': actor, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    },
  );
}
const offer = () => ({
  action: 'share',
  target,
  skillId: 'skill-commerce-metrics',
  version: 1002000,
  digest: packageDigest,
});
async function grant() {
  const response = await POST(request('source', 'alice', offer()));
  expect(response.status).toBe(200);
  return (await response.json()) as { id: string; digest: string };
}
describe.runIf(process.env.SHOPGATE_LIBRARY_TEST_POSTGRES === '1')(
  'skill sharing on disposable PostgreSQL',
  () => {
    let cluster: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    beforeAll(async () => {
      cluster = await openWorkbenchDatabase([
        '20261204010600_workbench_library',
        '20261205113104_workbench_skill_sharing',
      ]);
      db = new PrismaClient({ datasourceUrl: cluster.url });
      packageDigest = (await getLibraryDetail('source', 'skill-commerce-metrics', false, 1002000))
        .packageSha256!;
    }, 60_000);
    beforeEach(() => {
      target = 'target:' + randomUUID();
      sourceEditor = true;
      sourceCanDeliver = true;
    });
    afterAll(async () => {
      await db?.$disconnect();
      await cluster?.close();
    });

    it('requires a published skill and both the source grant and exact destination approval', async () => {
      expect((await POST(request('source', 'alice', { ...offer(), target: 'third' }))).status).toBe(404);
      expect((await POST(request('source', 'alice', { ...offer(), target: 'source' }))).status).toBe(422);
      expect((await POST(request('source', 'alice', { ...offer(), version: 42 }))).status).toBe(404);
      expect((await POST(request('source', 'alice', { ...offer(), bytes: 'forged' }))).status).toBe(422);
      expect((await POST(request('source', 'alice', { ...offer(), digest: '0'.repeat(64) }))).status).toBe(
        409,
      );
      const cross = request('source', 'alice', offer());
      cross.headers.set('sec-fetch-site', 'cross-site');
      expect((await POST(cross)).status).toBe(403);
      sourceCanDeliver = false;
      expect((await POST(request('source', 'alice', offer()))).status).toBe(403);
      sourceCanDeliver = true;
      const { id, digest } = await grant();
      const accept = { action: 'import', id, digest };
      expect((await POST(request(target, 'viewer', accept))).status).toBe(403);
      expect((await POST(request('third', 'third-editor', accept))).status).toBe(404);
      expect((await POST(request(target, 'bob', { ...accept, digest: '0'.repeat(64) }))).status).toBe(409);
      sourceEditor = false;
      expect((await POST(request(target, 'bob', accept))).status).toBe(403);
      sourceEditor = true;
      expect((await POST(request(target, 'bob', { action: 'revoke', id }))).status).toBe(404);
      expect((await POST(request('source', 'alice', { action: 'revoke', id }))).status).toBe(200);
      expect((await POST(request(target, 'bob', accept))).status).toBe(409);
      const inbox = await (await list(request(target, 'bob'))).json();
      expect(inbox.items).toMatchObject([{ id, digest, importedItem: null }]);
      expect((await (await list(request('third', 'third-editor'))).json()).items).toEqual([]);
    });

    it('pins the full archive and imports an immutable local revision exactly once, with separate review and publication', async () => {
      const [first, second] = await Promise.all([grant(), grant()]);
      expect(second).toEqual(first);
      const accept = { action: 'import', ...first };
      const results = await Promise.all([
        POST(request(target, 'bob', accept)),
        POST(request(target, 'bob', accept)),
      ]);
      expect(results.map((r) => r.status)).toEqual([200, 200]);
      const [a, b] = await Promise.all(results.map((r) => r.json()));
      expect(a).toEqual(b);
      const imported: string = a.id;
      const local = await getLibraryDetail(target, imported, true, 1);
      expect(local).toMatchObject({
        status: 'draft',
        kind: 'skill',
        filename: 'commerce-metrics-1.2.0-SKILL.md',
      });
      expect(local.packageSha256).toBe(first.digest);
      expect(local.source).toContain('工作区 source · v1.2.0');
      expect(local.text).toBe(
        (await getLibraryDetail('source', 'skill-commerce-metrics', false, 1002000)).text,
      );
      const link = referencePath(target, imported, 1);
      expect(await searchLibrary(target, link)).toEqual([]);
      expect((await download(request(target, 'viewer', undefined, { id: imported }))).status).toBe(404);
      expect(
        (await download(request(target, 'viewer', undefined, { id: imported, drafts: '1' }))).status,
      ).toBe(403);
      await expect(
        changeAsset(target, 'bob', imported, { action: 'revise', version: 1, title: 'changed', text: 'new' }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        changeAsset(target, 'bob', imported, { action: 'publish', version: 1 }),
      ).rejects.toMatchObject({ status: 409 });
      await changeAsset(target, 'bob', imported, { action: 'review', version: 1 });
      await changeAsset(target, 'bob', imported, { action: 'publish', version: 1 });
      expect(
        (await browseLibrary(target, { kind: 'skill', query: 'commerce-metrics-1.2.0-SKILL.md' })).entries,
      ).toEqual(expect.arrayContaining([expect.objectContaining({ id: imported, kind: 'skill' })]));
      expect(await searchLibrary(target, link)).toMatchObject([{ id: imported, version: 1 }]);
      expect(await searchLibrary('third', link)).toEqual([]);
      await POST(request('source', 'alice', { action: 'revoke', id: first.id }));
      expect(await (await POST(request(target, 'bob', accept))).json()).toEqual(a);
      const archive = await download(request(target, 'viewer', undefined, { id: imported }));
      expect(archive.status).toBe(200);
      expect(archive.headers.get('etag')).toBe('"' + first.digest + '"');
      expect(
        createHash('sha256')
          .update(new Uint8Array(await archive.arrayBuffer()))
          .digest('hex'),
      ).toBe(first.digest);
      expect((await download(request('third', 'third-editor', undefined, { id: imported }))).status).toBe(
        404,
      );
      await expect(
        db.$executeRaw`UPDATE workbench_skill_packages SET markdown = 'changed' WHERE sha256 = ${first.digest}`,
      ).rejects.toThrow();
      await expect(
        db.$executeRaw`UPDATE workbench_library_items SET filename = 'changed' WHERE id = ${imported}`,
      ).rejects.toThrow();
      await expect(
        db.$executeRaw`DELETE FROM workbench_skill_imports WHERE item_id = ${imported}`,
      ).rejects.toThrow();
    });
  },
);
