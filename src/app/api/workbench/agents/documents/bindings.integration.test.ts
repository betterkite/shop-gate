import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../../scripts/checks/isolated-postgres.mjs';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import type { PiAgentToolContext } from '@/lib/agent/types';
import { createAsset, changeAsset } from '@/lib/workbench/library/repository';
import type { DocumentBinding } from '@/lib/workbench/library/document-bindings/contracts';
import { referencePath } from '@/lib/workbench/library/types';
import { scopedTools } from '@/lib/workbench/agents/model';
import { resolveAgentRelease } from '@/lib/workbench/agents/registry';
import type { AgentDefinition } from '@/lib/workbench/agents/contracts';
import { GET as documents } from './route';
import { POST as create } from '../route';
import { PATCH as save } from '../[agentId]/route';
import { POST as publish } from '../[agentId]/releases/route';
import { GET as preview } from '../../knowledge-sync/query/route';

let db: PrismaClient;
vi.mock('@/lib/db/client', () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, key) {
        const value = Reflect.get(db, key);
        return typeof value === 'function' ? value.bind(db) : value;
      },
    },
  ),
}));
vi.mock('@/lib/auth/access', () => ({
  getAuthSession: async (headers: Headers) => {
    const id = headers.get('x-fixture-user');
    return id
      ? {
          user: { id, role: 'member' },
          session: { id: 'session-' + id, userId: id },
        }
      : null;
  },
}));

const ws = 'team';
const definition: AgentDefinition = {
  name: '本地查阅',
  purpose: '核对',
  prompt: '引用所选资料',
  model: PI_AGENT_DEFAULT_MODEL,
  maxTurns: 1,
  capabilities: ['search_library'],
};
function request(
  body?: unknown,
  user = 'owner',
  extra: Record<string, string> = {},
  method = body ? 'POST' : 'GET',
) {
  return new Request(
    'http://localhost/api/workbench/agents?' + new URLSearchParams({ workspace_id: ws, ...extra }),
    {
      method,
      headers: { 'content-type': 'application/json', 'x-fixture-user': user },
      body: body ? JSON.stringify(body) : undefined,
    },
  );
}
async function asset(title: string, workspace = ws, file = false): Promise<DocumentBinding> {
  const item = await createAsset(workspace, 'owner', title, 'needle ' + title, file ? 'guide.md' : null);
  for (const action of ['review', 'publish'])
    await changeAsset(workspace, 'owner', item.id, { action, version: 1 });
  return { workspaceId: workspace, id: item.id, version: 1 };
}
const params = (agentId: string) => ({ params: Promise.resolve({ agentId }) });
async function publishVersion(agent: string, revision: number) {
  const response = await publish(request({ revision }), params(agent));
  expect(response.status).toBe(200);
  return (await response.json()).release.version as number;
}
async function hits(id: string, version: number, q: string) {
  const release = await resolveAgentRelease(ws, id, version);
  const [tool] = scopedTools(release.definition, '', ws, 'owner', id, version);
  const result = await tool.execute({ query: q }, {
    signal: new AbortController().signal,
  } as PiAgentToolContext);
  if (!result.ok) throw new Error('Fixture knowledge search failed');
  return (
    result.data as {
      hits: { id: string; version: number; reference: string }[];
    }
  ).hits;
}

describe.runIf(process.env.SHOPGATE_LIBRARY_TEST_POSTGRES === '1')(
  'agent-local published document bindings',
  () => {
    let fixture: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    beforeAll(async () => {
      vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
      vi.stubEnv('SHOPGATE_WORKBENCH_WIKI_BRANCHES', '');
      fixture = await openWorkbenchDatabase(
        ['20261204010100_workbench_agents', '20261204010600_workbench_library'],
        { legacy: true },
      );
      db = new PrismaClient({ datasourceUrl: fixture.url });
      const profile = await db.permissionProfile.create({
        data: {
          key: 'document-test',
          name: '资料测试',
          grants: {
            create: [
              'workbench.read',
              'workbench.edit',
              'workbench.run',
              'project.read',
              'project.update',
              'agent.run',
            ].map((permissionKey) => ({ permissionKey })),
          },
        },
      });
      for (const id of ['owner', 'reader']) {
        await db.authUser.create({
          data: {
            id,
            name: id,
            email: id + '@example.invalid',
            permissionProfileId: profile.id,
          },
        });
        await db.authSession.create({
          data: {
            id: 'session-' + id,
            userId: id,
            token: randomUUID(),
            expiresAt: new Date(Date.now() + 3600000),
          },
        });
      }
      await db.project.create({
        data: {
          id: ws,
          name: '资料空间',
          ownerId: 'owner',
          memberships: { create: { userId: 'reader', role: 'viewer' } },
        },
      });
    }, 60000);
    afterAll(async () => {
      vi.unstubAllEnvs();
      try {
        await db?.$disconnect();
      } finally {
        await fixture?.close();
      }
    });

    it('lists only eligible published versions and rejects foreign, unpublished or duplicate grants via normal agent APIs', async () => {
      const local = await asset('可选文档', ws, true);
      const foreign = await asset('跨空间资料', 'elsewhere');
      const draft = await createAsset(ws, 'owner', '未发布', '正文');
      const response = await documents(request());
      expect(response.status).toBe(200);
      const options = (await response.json()).items;
      expect(options).toContainEqual({
        ...local,
        title: '可选文档',
        kind: 'document',
      });
      expect(options.some((r: { id: string }) => r.id === foreign.id || r.id === draft.id)).toBe(false);
      expect((await documents(request(undefined, 'reader'))).status).toBe(403);
      for (const pins of [
        [foreign],
        [{ ...foreign, workspaceId: ws }],
        [{ ...local, version: 2 }],
        [{ ...local, id: draft.id }],
        [local, local],
      ]) {
        expect((await create(request({ ...definition, documentBindings: pins }))).status).toBe(422);
      }
    });

    it('locates the tail of the exact published report selected for the release', async () => {
      const item = await createAsset(ws, 'owner', '日报', 'id,count\n' + 'a,4\n'.repeat(900) + 'wide,' + 'x'.repeat(600) + 'ACC-738', '订单.csv');
      for (const action of ['review','publish']) await changeAsset(ws,'owner',item.id,{action,version:1});
      const make = async (pins: DocumentBinding[]) => {
        const response = await create(request({ ...definition, documentBindings:pins }));
        expect(response.status).toBe(200);
        const {agent} = await response.json();
        await publishVersion(agent.id,agent.revision);
        return agent.id as string;
      };
      const source = {workspaceId:ws,id:item.id,version:1};
      const bound = await make([source]);
      const unbound = await make([]);
      expect(await hits(bound,1,'ACC-738')).toMatchObject([{id:item.id,location:'第 902 行',
        text:expect.stringContaining('ACC-738'),reference:referencePath(ws,item.id,1)}]);
      expect(await hits(unbound,1,'ACC-738')).toEqual([]);
      expect(await hits(bound,1,referencePath('elsewhere',item.id,1))).toEqual([]);
    });

    it('searches only the agent release and exact document version, including direct citations and preview', async () => {
      const a = await asset('版本一');
      const b = await asset('版本二');
      const unrelated = await asset('相同关键词');
      const agent = (await (await create(request(definition))).json()).agent;
      const legacy = await publishVersion(agent.id, agent.revision);
      expect(await hits(agent.id, legacy, 'needle')).toEqual([]);
      const saved = await save(
        request(
          {
            revision: agent.revision,
            definition: { ...definition, documentBindings: [a] },
          },
          'owner',
          {},
          'PATCH',
        ),
        params(agent.id),
      );
      const v2 = await publishVersion(agent.id, (await saved.json()).agent.revision);
      await changeAsset(ws, 'owner', a.id, {
        action: 'revise',
        version: 1,
        title: '新正文',
        text: '新内容',
      });
      for (const action of ['review', 'publish'])
        await changeAsset(ws, 'owner', a.id, { action, version: 2 });
      const changed = await save(
        request(
          {
            revision: agent.revision + 1,
            definition: { ...definition, documentBindings: [b] },
          },
          'owner',
          {},
          'PATCH',
        ),
        params(agent.id),
      );
      const v3 = await publishVersion(agent.id, (await changed.json()).agent.revision);
      expect((await hits(agent.id, v2, 'needle')).map((row) => row.id)).toEqual([a.id]);
      expect(await hits(agent.id, v2, referencePath(ws, a.id, 1))).toMatchObject([{ id: a.id, version: 1 }]);
      for (const ref of [
        referencePath(ws, a.id, 2),
        referencePath(ws, b.id, 1),
        referencePath('elsewhere', a.id, 1),
        referencePath(ws, unrelated.id, 1),
      ])
        expect(await hits(agent.id, v2, ref)).toEqual([]);
      expect(await hits(agent.id, legacy, referencePath(ws, a.id, 1))).toEqual([]);
      expect((await hits(agent.id, v3, 'needle')).map((row) => row.id)).toEqual([b.id]);
      const other = (await (await create(request({ ...definition, documentBindings: [unrelated] }))).json())
        .agent;
      await publishVersion(other.id, other.revision);
      expect(await hits(other.id, 1, referencePath(ws, b.id, 1))).toEqual([]);
      const result = await preview(request(undefined, 'owner', { agent_id: agent.id, q: 'needle' }));
      expect(result.status).toBe(200);
      expect((await result.json()).data.hits.map((row: { id: string }) => row.id)).toEqual([b.id]);
    });
  },
);
