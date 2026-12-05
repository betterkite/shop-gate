import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { GET as settings, POST } from './route';
import { GET as directory } from './directory/route';
import { GET as search } from './query/route';
import { GET as source } from './source/route';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { publishAgent, updateAgent } from '@/lib/workbench/agents/registry';
import { changeAsset, createAsset } from '@/lib/workbench/library/repository';
import { registration, wikiFixture } from '@/lib/workbench/knowledge-sync/__fixtures__/wiki';
import { tickKnowledgeSync } from '@/lib/workbench/knowledge-sync/runtime';

let db: PrismaClient;
let fixture: ReturnType<typeof wikiFixture>;
vi.mock('@/lib/auth/access', () => ({
  getAuthSession: async (headers: Headers) => {
    const session = await db.authSession.findUnique({
      where: { id: 'wiki-session-' + headers.get('x-fixture-actor') },
      include: { user: true },
    });
    return session && { session, user: session.user };
  },
}));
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
function request(params: Record<string, string> = {}, body?: object, actor = 'manager') {
  return new Request(
    'http://localhost/api/workbench/knowledge-sync?' +
      new URLSearchParams({ workspace_id: 'team', ...params }),
    {
      method: body ? 'POST' : 'GET',
      headers: { 'x-fixture-actor': actor, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    },
  );
}
async function bind() {
  const { data } = await (await settings(request({ agent_id: 'assistant' }))).json();
  const result = await POST(
    request(
      {},
      { action: 'bind', agentId: 'assistant', branchId: 'handbook', revision: data.branches[0].revision },
    ),
  );
  expect(result.status).toBe(200);
  return (await result.json()).data.id as string;
}
const refresh = async (id: string) =>
  (await (await POST(request({}, { action: 'refresh', agentId: 'assistant', bindingId: id }))).json()).data;
const revoke = (id: string) => POST(request({}, { action: 'revoke', agentId: 'assistant', bindingId: id }));
async function finishScan() {
  for (let i = 0; i < 10; i++) {
    const result = await tickKnowledgeSync();
    if (result.status !== 'pending') return result;
  }
  throw new Error('fixture scan did not finish');
}
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
describe.runIf(process.env.SHOPGATE_LIBRARY_TEST_POSTGRES === '1')(
  'Wiki routes and worker on disposable PostgreSQL',
  () => {
    let cluster: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    beforeAll(async () => {
      cluster = await openWorkbenchDatabase(
        [
          '20261204010100_workbench_agents',
          '20261204010600_workbench_library',
          '20261205013104_workbench_knowledge_sync',
        ],
        { legacy: true },
      );
      db = new PrismaClient({ datasourceUrl: cluster.url });
      const profile = await db.permissionProfile.create({
        data: {
          key: 'wiki-fixture',
          name: '知识库验收',
          grants: {
            create: [
              'workbench.read',
              'workbench.edit',
              'workbench.run',
              'project.read',
              'project.update',
              'project.services.manage',
              'agent.run',
            ].map((permissionKey) => ({ permissionKey, effect: 'allow' })),
          },
        },
      });
      for (const actor of ['manager', 'editor', 'reader', 'backup', 'platform']) {
        await db.authUser.create({
          data: {
            id: actor,
            name: actor,
            email: actor + '@example.invalid',
            role: actor === 'platform' ? 'admin' : 'member',
            permissionProfileId: profile.id,
          },
        });
        await db.authSession.create({
          data: {
            id: 'wiki-session-' + actor,
            userId: actor,
            token: 'wiki-fixture-' + actor,
            expiresAt: new Date(Date.now() + 3600000),
          },
        });
      }
      await db.project.createMany({
        data: [
          { id: 'team', name: '知识库团队', ownerId: 'manager' },
          { id: 'other', name: '其他团队', ownerId: 'backup' },
        ],
      });
      await db.projectMembership.createMany({
        data: [
          { projectId: 'team', userId: 'manager', role: 'editor' },
          { projectId: 'team', userId: 'editor', role: 'editor' },
          { projectId: 'team', userId: 'reader', role: 'editor' },
          { projectId: 'team', userId: 'backup', role: 'owner' },
          { projectId: 'other', userId: 'reader', role: 'editor' },
          { projectId: 'other', userId: 'manager', role: 'editor' },
        ],
      });
      for (const [workspace, id] of [
        ['team', 'assistant'],
        ['team', 'different'],
        ['other', 'assistant'],
      ]) {
        await db.$executeRaw`INSERT INTO workbench_agents (workspace_id,id,created_by,draft)
        VALUES (${workspace},${id},'editor','{"name":"测试助手"}'::jsonb)`;
      }
    }, 60_000);
    beforeEach(async () => {
      await db.$executeRaw`DELETE FROM workbench_wiki_bindings`;
      vi.stubEnv('SHOPGATE_WORKBENCH_WIKI_BRANCHES', JSON.stringify([registration]));
      vi.stubEnv(registration.appSecretRef, 'fixture-only');
      vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
      fixture = wikiFixture();
      vi.stubGlobal('fetch', fixture.request);
      await db.project.update({ where: { id: 'team' }, data: { ownerId: 'manager' } });
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });
    afterAll(async () => {
      await db?.$disconnect();
      await cluster?.close();
    });

    it('requires current workspace management, explicit scope, same origin and a registered branch', async () => {
      const form = { action: 'bind', agentId: 'assistant', branchId: 'handbook', revision: '0'.repeat(64) };
      expect((await POST(request({}, form, 'reader'))).status).toBe(403);
      expect((await POST(request({ workspace_id: 'other' }, form))).status).toBe(403);
      expect((await POST(request({}, form))).status).toBe(409);
      expect((await settings(request({}, undefined, 'platform'))).status).toBe(403);
      expect((await settings(request({}, undefined, 'backup'))).status).toBe(200);
      expect((await POST(request({}, { ...form, rootToken: 'foreign' }))).status).toBe(422);
      const cross = request({}, form);
      cross.headers.set('origin', 'https://foreign.invalid');
      cross.headers.set('sec-fetch-site', 'cross-site');
      expect((await POST(cross)).status).toBe(403);
      expect((await settings(new Request('http://localhost/api/workbench/knowledge-sync'))).status).toBe(400);
      const id = await bind();
      expect(await bind()).toBe(id);
      expect(fixture.calls.length).toBe(0);
    });

    it('lets a space manager bind, refresh and revoke without general editing permission', async () => {
      const actor = 'backup';
      const permissionKey = 'workbench.edit';
      await db.userPermissionOverride.create({ data: { userId: actor, permissionKey, effect: 'deny' } });
      try {
        const { data } = await (await settings(request({ agent_id: 'assistant' }, undefined, actor))).json();
        const command = (body: object) => POST(request({}, { agentId: 'assistant', ...body }, actor));
        const bound = await command({ action: 'bind', branchId: 'handbook', revision: data.branches[0].revision });
        expect(bound.status).toBe(200);
        const { id: bindingId } = (await bound.json()).data;
        expect((await (await command({ action: 'refresh', bindingId })).json()).data.status).toBe('pending');
        expect((await command({ action: 'revoke', bindingId })).status).toBe(200);
      } finally {
        await db.userPermissionOverride.deleteMany({ where: { userId: actor, permissionKey } });
      }
    });

    it('denies real project editors at the management route and service mutation boundaries', async () => {
      const { data } = await (await settings(request({ agent_id: 'assistant' }))).json();
      const revision = data.branches[0].revision;
      const id = await bind();
      expect((await settings(request({ agent_id: 'assistant' }, undefined, 'editor'))).status).toBe(403);
      for (const command of [
        { action: 'bind', agentId: 'different', branchId: 'handbook', revision },
        { action: 'refresh', agentId: 'assistant', bindingId: id },
        { action: 'revoke', agentId: 'assistant', bindingId: id },
      ])
        expect((await POST(request({}, command, 'editor'))).status).toBe(403);
      const { bindWiki, revokeWiki } = await import('@/lib/workbench/knowledge-sync/bindings');
      const { refreshWiki } = await import('@/lib/workbench/knowledge-sync/worker');
      const editor = { workspaceId: 'team', actorId: 'editor', agentId: 'assistant' };
      await expect(bindWiki(editor, 'handbook', revision)).rejects.toMatchObject({ status: 403 });
      await expect(revokeWiki(editor, id)).rejects.toMatchObject({ status: 403 });
      await expect(refreshWiki(editor, id)).rejects.toMatchObject({ status: 403 });
      expect(fixture.calls).toHaveLength(0);
      expect((await refresh(id)).status).toBe('pending');
    });

    it('hides cached titles and live sources from a legacy editor grant and prevents its manual and scheduled refresh', async () => {
      const id = await bind();
      await finishScan();
      await db.$executeRaw`UPDATE workbench_wiki_bindings SET created_by='editor',next_check_at=now() WHERE id=${id}`;
      fixture.calls.length = 0;
      const view = await (await settings(request({ agent_id: 'assistant' }))).json();
      expect(view.data.bindings).toMatchObject([{ id, current: false }]);
      const reader = (params: Record<string, string>) =>
        request({ agent_id: 'assistant', ...params }, undefined, 'reader');
      expect((await directory(reader({ binding_id: id }))).status).toBe(404);
      expect((await source(reader({ binding_id: id, node: 'guide' }))).status).toBe(403);
      expect((await search(reader({ q: 'wiki:' + id + ':guide' }))).status).toBe(403);
      expect((await (await search(reader({ q: '上架流程' }))).json()).data.hits).toEqual([]);
      expect(await tickKnowledgeSync()).toMatchObject({ status: 'failed' });
      expect(await refresh(id)).toMatchObject({ status: 'failed' });
      expect(
        (
          await POST(
            request(
              {},
              {
                action: 'bind',
                agentId: 'assistant',
                branchId: 'handbook',
                revision: view.data.branches[0].revision,
              },
            ),
          )
        ).status,
      ).toBe(409);
      expect(fixture.calls).toHaveLength(0);
      expect((await revoke(id)).status).toBe(200);
      expect(await bind()).not.toBe(id);
      expect((await source(reader({ binding_id: id, node: 'guide' }))).status).toBe(404);
    });

    it('persists paginated progress, preserves the last complete snapshot, and reconciles only changed rows', async () => {
      const id = await bind();
      const dir = async () =>
        (await (await directory(request({ agent_id: 'assistant', binding_id: id }))).json()).data.nodes;
      expect((await refresh(id)).status).toBe('pending');
      expect(await dir()).toEqual([]);
      expect(await finishScan()).toEqual({ status: 'complete', changed: 4, removed: 0 });
      expect(await dir()).toMatchObject([{ token: 'root', hasChildren: true }]);
      expect(await tickKnowledgeSync()).toMatchObject({ status: 'idle' });
      await db.$executeRaw`UPDATE workbench_wiki_bindings SET next_check_at = now() WHERE id = ${id}`;
      expect(await finishScan()).toEqual({ status: 'complete', changed: 0, removed: 0 });
      fixture.nodes.get('guide')!.title = '上架修订';
      fixture.nodes.delete('old');
      expect((await refresh(id)).status).toBe('pending');
      expect((await tickKnowledgeSync()).status).toBe('pending');
      fixture.state.failCursor = 'p2';
      expect(await tickKnowledgeSync()).toMatchObject({ status: 'failed' });
      const lookup = async (q: string) =>
        (await (await search(request({ agent_id: 'assistant', q }))).json()).data.hits;
      expect(await lookup('上架流程')).toEqual(
        expect.arrayContaining([expect.objectContaining({ title: '上架流程' })]),
      );
      fixture.state.failCursor = '';
      expect((await refresh(id)).status).toBe('pending');
      expect(await finishScan()).toEqual({ status: 'complete', changed: 1, removed: 1 });
      expect((await source(request({ agent_id: 'assistant', binding_id: id, node: 'old' }))).status).toBe(
        404,
      );
      const hits = await lookup('上架修订');
      expect(hits).toEqual(
        expect.arrayContaining([expect.objectContaining({ reference: 'wiki:' + id + ':guide' })]),
      );
    });

    it('queries actual published local resources and reads only the selected agent’s live Wiki originals', async () => {
      const local = await createAsset('team', 'editor', 'sgwikifixturemarker', 'local text');
      for (const action of ['review', 'publish'])
        await changeAsset('team', 'editor', local.id, { action, version: 1 });
      await createAsset('team', 'editor', 'sgwikifixturemarker-draft', 'unpublished');
      const draft = await updateAgent('team','assistant',1,{
        name:'测试助手', model:PI_AGENT_DEFAULT_MODEL, purpose:'查询', prompt:'核对来源', maxTurns:1,
        capabilities:['search_library'], documentBindings:[{ workspaceId:'team',id:local.id,version:1 }],
      });
      await publishAgent({ workspaceId:'team',actorId:'editor' },draft.id,draft.revision);
      const id = await bind();
      await finishScan();
      const query = async (q: string, extra = {}) =>
        search(request({ q, agent_id: 'assistant', ...extra }, undefined, 'reader'));
      const { data } = await (await query('sgwikifixturemarker')).json();
      expect(data.hits.map((hit: { id: string }) => hit.id)).toEqual([local.id]);
      expect(
        (await (await query('sgwikifixturemarker', { workspace_id: 'other' })).json()).data.hits,
      ).toEqual([]);
      const ref = 'wiki:' + id + ':guide';
      expect((await (await query(ref)).json()).data.hits).toMatchObject([
        {
          text: '受控正文 obj_guide',
          url: 'https://example.feishu.cn/wiki/guide',
          reference: ref,
        },
      ]);
      fixture.state.content = '文'.repeat(2399) + '📚尾页';
      const first = (await (await query(ref)).json()).data.hits[0];
      expect(first.text).toHaveLength(2399);
      expect((await (await query(first.nextReference)).json()).data.hits[0].text).toBe('📚尾页');
      fixture.state.content = '不同修订';
      expect((await query(first.nextReference)).status).toBe(409);
      fixture.calls.length = 0;
      for (const extra of [{ agent_id: 'different' }, { workspace_id: 'other' }])
        expect((await query(ref, extra)).status).toBe(404);
      expect(fixture.calls).toHaveLength(0);
      await db.project.update({ where: { id: 'team' }, data: { ownerId: 'backup' } });
      expect((await query(ref)).status).toBe(403);
      await db.project.update({ where: { id: 'team' }, data: { ownerId: 'manager' } });
      fixture.nodes.get('guide')!.parent_node_token = 'other';
      expect((await query(ref)).status).toBe(404);
      expect(fixture.calls.some((path) => path.includes('/raw_content'))).toBe(false);
      vi.stubEnv(
        'SHOPGATE_WORKBENCH_WIKI_BRANCHES',
        JSON.stringify([{ ...registration, rootToken: 'other' }]),
      );
      expect((await query(ref)).status).toBe(409);
    });

    it('fences concurrent refresh and discards an in-flight result when the binding is revoked', async () => {
      const id = await bind();
      await refresh(id);
      const entered = deferred(),
        resume = deferred();
      fixture.state.beforeDirectory = () => {
        entered.release();
        return resume.promise;
      };
      const pending = tickKnowledgeSync();
      await entered.promise;
      try {
        expect(await refresh(id)).toMatchObject({ status: 'busy' });
        expect((await revoke(id)).status).toBe(200);
      } finally {
        resume.release();
      }
      expect(await pending).toMatchObject({ status: 'superseded' });
      expect(await tickKnowledgeSync()).toMatchObject({ status: 'idle' });

      const second = await bind();
      fixture.state.beforeDirectory = undefined;
      await finishScan();
      const bodyEntered = deferred(),
        releaseBody = deferred();
      fixture.state.beforeBody = () => {
        bodyEntered.release();
        return releaseBody.promise;
      };
      const reading = source(request({ agent_id: 'assistant', binding_id: second, node: 'guide' }));
      await bodyEntered.promise;
      try {
        await revoke(second);
      } finally {
        releaseBody.release();
      }
      expect((await reading).status).toBe(404);
    });

    it('discards a scheduled page when its grantor is demoted while Feishu is responding', async () => {
      const id = await bind();
      expect((await refresh(id)).status).toBe('pending');
      const entered = deferred(),
        resume = deferred();
      fixture.state.beforeDirectory = () => {
        entered.release();
        return resume.promise;
      };
      const inFlight = tickKnowledgeSync();
      await entered.promise;
      try {
        await db.project.update({ where: { id: 'team' }, data: { ownerId: 'backup' } });
      } finally {
        resume.release();
      }
      expect(await inFlight).toMatchObject({ status: 'failed' });
      const [counts] = await db.$queryRaw<{ live: bigint; staged: bigint }[]>`SELECT
        (SELECT count(*) FROM workbench_wiki_nodes WHERE binding_id=${id}) AS live,
        (SELECT count(*) FROM workbench_wiki_scan WHERE binding_id=${id}) AS staged`;
      expect(counts).toEqual({ live: 0n, staged: 0n });
    });

    it('withholds an in-flight original when its grantor loses service-management permission', async () => {
      const id = await bind();
      await finishScan();
      const entered = deferred(),
        resume = deferred();
      fixture.state.beforeBody = () => {
        entered.release();
        return resume.promise;
      };
      const reading = source(
        request({ agent_id: 'assistant', binding_id: id, node: 'guide' }, undefined, 'reader'),
      );
      await entered.promise;
      try {
        await db.userPermissionOverride.create({
          data: { userId: 'manager', permissionKey: 'project.services.manage', effect: 'deny' },
        });
      } finally {
        resume.release();
      }
      try {
        const denied = await reading;
        expect(denied.status).toBe(403);
        expect(await denied.text()).not.toContain('受控正文');
        expect((await settings(request())).status).toBe(403);
      } finally {
        await db.userPermissionOverride.deleteMany({
          where: { userId: 'manager', permissionKey: 'project.services.manage' },
        });
      }
    });

    it('restarts a cyclic cursor without publishing a partial directory', async () => {
      await bind();
      fixture.state.repeatCursor = true;
      expect(await finishScan()).toMatchObject({ status: 'failed' });
      const [row] = await db.$queryRaw<{ live: bigint; staged: bigint }[]>`SELECT
      (SELECT count(*) FROM workbench_wiki_nodes) AS live, (SELECT count(*) FROM workbench_wiki_scan) AS staged`;
      expect(row).toEqual({ live: 0n, staged: 0n });
    });
  },
);
