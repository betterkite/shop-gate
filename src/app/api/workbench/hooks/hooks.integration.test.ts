import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { renderToStaticMarkup } from 'react-dom/server';
import HooksPage from '@/app/workbench/hooks/page';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { bindConnection, setConnectionEnabled } from '@/lib/workbench/connections/store';
import { enqueueFlow, recordEvent } from '@/lib/workbench/flows/store';
import { claimNext, finishClaim } from '@/lib/workbench/flows/execution';
import { tickHooks } from '@/lib/workbench/hooks/runtime';
import { GET, POST } from './route';
import { PATCH } from './[hookId]/route';
import { POST as handle } from './todos/[id]/route';

let db: PrismaClient;
// The quota module captures the client at import time. Connect the fixture
// after migrations, while preserving the captured object and method receiver.
vi.mock('@/lib/db/client', () => ({
  prisma: new Proxy({} as PrismaClient, {
    get(_target, key) {
      const value = Reflect.get(db, key, db);
      return typeof value === 'function' ? value.bind(db) : value;
    },
  }),
}));
vi.mock('@/lib/auth/access', () => ({
  getAuthSession: async (headers: Headers) => {
    const id = headers.get('x-test-actor');
    return id ? { user: { id, role: 'member' }, session: { id: 'session-' + id, userId: id } } : null;
  },
}));

vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-test-actor': 'mei' }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const scope = { workspaceId: 'team', actorId: 'mei' };
function req(method: string, body?: object, actor = 'mei', ws = 'team', query = '') {
  return new Request('http://localhost/api/workbench/hooks?workspace_id=' + encodeURIComponent(ws) + query, {
    method,
    headers: { 'x-test-actor': actor, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
}

async function release() {
  const id = randomUUID();
  const nodes = JSON.stringify([{ id: 'out', name: '汇总', kind: 'artifact', dependsOn: [] }]);
  for (const ws of ['team', 'account:mei']) {
    await db.$executeRaw`INSERT INTO workbench_flows(workspace_id,id,name,nodes) VALUES (${ws},${id},'复核',${nodes}::jsonb)`;
    for (const version of [1, 2])
      await db.$executeRaw`INSERT INTO workbench_flow_versions(workspace_id,flow_id,version,name,nodes,published_by)
      VALUES (${ws},${id},${version},'复核',${nodes}::jsonb,'mei')`;
  }
  return id;
}
async function source(flowId: string, actor = scope, version = 1) {
  return (
    await enqueueFlow({ ...actor, flowId, version, input: '原始材料不可投递', idempotencyKey: randomUUID() })
  ).id;
}
function event(
  run: string,
  status: 'failed' | 'waiting' | 'completed',
  node: string | null = null,
  actor = scope,
) {
  return recordEvent(db, actor, run, node, status, '内部诊断不可投递');
}
const todo = (flowId: string) => ({
  flowId,
  version: 1,
  event: 'completed',
  action: 'todo',
  assigneeId: 'lin',
});
const notify = (flowId: string, connectionId: string) => ({
  flowId,
  version: 1,
  event: 'failed',
  action: 'notify',
  connectionId,
  confirmDelivery: true,
});
async function history(actor = 'mei', ws = 'team', view = '') {
  const res = await GET(req('GET', undefined, actor, ws, view));
  expect(res.status).toBe(200);
  return res.json() as Promise<{
    rows: { id: string; state: string; reason: string; hook_id: string; receipt: string | null }[];
  }>;
}
function toggle(id: string, body: object, actor = 'mei') {
  return PATCH(req('PATCH', body, actor), { params: Promise.resolve({ hookId: id }) });
}
function ack(id: string, actor: string) {
  return handle(req('POST', {}, actor), { params: Promise.resolve({ id }) });
}

describe.runIf(process.env.SHOPGATE_FLOWS_TEST_POSTGRES === '1')(
  'native workflow hooks on disposable PostgreSQL',
  () => {
    let fixture: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    beforeAll(async () => {
      vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
      vi.stubEnv('SHOPGATE_WORKBENCH_CONNECTIONS', '');
      vi.stubEnv('SHOPGATE_WORKBENCH_RUNNERS', '');
      fixture = await openWorkbenchDatabase(
        [
          '20261204010200_workbench_flows',
          '20261204010300_workbench_connections',
          '20261205013101_workbench_flow_node_claims',
          '20261205131010_workbench_flow_service_scope',
          '20261205131011_workbench_flow_hooks',
        ],
        { legacy: true },
      );
      db = new PrismaClient({ datasourceUrl: fixture.url });
      const profile = await db.permissionProfile.create({
        data: {
          key: 'hooks',
          name: '规则成员',
          grants: {
            create: [
              'workbench.read',
              'workbench.run',
              'workbench.edit',
              'workbench.deliver',
              'project.read',
              'project.update',
              'agent.run',
            ].map((permissionKey) => ({ permissionKey })),
          },
        },
      });
      for (const id of ['mei', 'lin', 'qi']) {
        await db.authUser.create({
          data: { id, name: id, email: id + '@example.invalid', permissionProfileId: profile.id },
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
          id: 'team',
          name: '测试空间',
          ownerId: 'mei',
          memberships: {
            create: [
              { userId: 'lin', role: 'editor' },
              { userId: 'qi', role: 'viewer' },
            ],
          },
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

    it('captures a real terminal event only in its exact scope and assigns one actionable todo', async () => {
      const flowId = await release();
      const register = () => POST(req('POST', todo(flowId)));
      const [one, two] = await Promise.all([register(), register()]);
      expect(one.status).toBe(200);
      const rule = await one.json();
      expect((await two.json()).id).toBe(rule.id);
      await expect(
        db.$executeRaw`UPDATE workbench_flow_hooks SET version=2 WHERE id=${rule.id}`,
      ).rejects.toThrow(/immutable/);
      const run = await source(flowId);
      const claim = await claimNext({ ...scope, id: run });
      if (!claim || claim === 'expired') throw new Error('Expected an artifact claim');
      await finishClaim(claim, { output: '已完成' });
      await event(run, 'completed');
      await event(run, 'completed', 'out');
      for (const [actor, version] of [
        [scope, 2],
        [{ ...scope, actorId: 'lin' }, 1],
        [{ ...scope, workspaceId: 'account:mei' }, 1],
      ] as const) {
        await event(await source(flowId, actor, version), 'completed', null, actor);
      }
      await Promise.all([tickHooks(), tickHooks()]);
      const rows = (await history('lin', 'team', '&view=todos')).rows.filter((r) => r.hook_id === rule.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].state).toBe('todo');
      expect((await history('qi')).rows.some((r) => r.hook_id === rule.id)).toBe(false);
      expect((await ack(rows[0].id, 'mei')).status).toBe(404);
      expect((await ack(rows[0].id, 'lin')).status).toBe(200);
      expect((await ack(rows[0].id, 'lin')).status).toBe(200);
      expect((await history()).rows.find((r) => r.id === rows[0].id)?.state).toBe('handled');
      expect(await tickHooks()).toBe(0);
      const page = renderToStaticMarkup(
        await HooksPage({ searchParams: Promise.resolve({ workspace_id: 'team' }) }),
      );
      expect(page).toContain('/workbench/automation?workspace_id=team');
      expect(page).toContain('注册规则');
      expect(page).toContain('流程已完成');
      expect(page).toContain('已处理');
      expect(page).toContain('暂停');
    });

    it('pauses unclaimed events and resumes prospectively with live owner and recipient checks', async () => {
      const flowId = await release();
      const rule = await (await POST(req('POST', { ...todo(flowId), event: 'failed' }))).json();
      const emit = async () => event(await source(flowId), 'failed');
      await emit();
      expect((await toggle(rule.id, { enabled: false }, 'lin')).status).toBe(404);
      expect((await toggle(rule.id, { enabled: false })).status).toBe(200);
      await emit();
      expect((await toggle(rule.id, { enabled: true })).status).toBe(200);
      await emit();
      await db.projectMembership.delete({
        where: { projectId_userId: { projectId: 'team', userId: 'lin' } },
      });
      try {
        await tickHooks();
        expect(
          (await history()).rows.filter((r) => r.hook_id === rule.id).map((r) => [r.state, r.reason]),
        ).toEqual([
          ['skipped', '执行成员或接收成员的空间权限已变更'],
          ['skipped', '规则已暂停'],
        ]);
      } finally {
        await db.projectMembership.create({ data: { projectId: 'team', userId: 'lin', role: 'editor' } });
      }
    });

    it('requires explicit consent and a live pinned delivery binding; concurrent workers bill the local inbox once', async () => {
      const flowId = await release();
      const binding = await bindConnection('team', 'mei', 'inbox');
      const data = notify(flowId, binding.id);
      expect((await POST(req('POST', { ...data, confirmDelivery: false }))).status).toBe(422);
      expect((await POST(req('POST', { ...data, actorId: 'lin' }))).status).toBe(422);
      expect((await POST(req('POST', data, 'qi'))).status).toBe(403);
      expect((await POST(req('POST', data, 'mei', 'account:mei'))).status).toBe(404);
      const spoof = req('POST', data);
      spoof.headers.set('sec-fetch-site', 'cross-site');
      expect((await POST(spoof)).status).toBe(403);
      const rule = await (await POST(req('POST', data))).json();
      expect(rule).toMatchObject({ actor_id: 'mei', connection_revision: '1', catalog_id: 'inbox' });
      await toggle(rule.id, { enabled: false });
      expect((await toggle(rule.id, { enabled: true })).status).toBe(422);
      expect((await toggle(rule.id, { enabled: true, confirmDelivery: true })).status).toBe(200);
      const run = await source(flowId);
      await event(run, 'failed', 'out');
      await event(run, 'failed', null, { ...scope, actorId: 'lin' });
      await Promise.all([tickHooks(), tickHooks()]);
      const [entry] = (await history()).rows.filter((r) => r.hook_id === rule.id);
      expect(entry.state).toBe('sent');
      const [op] = await db.$queryRaw<
        { inbox_text: string }[]
      >`SELECT inbox_text FROM workbench_connection_operations WHERE id=${entry.receipt}`;
      expect(op.inbox_text).toContain(run);
      expect(op.inbox_text).not.toMatch(/原始材料|内部诊断/);
      expect(await db.usageEvent.count({ where: { sourceId: entry.receipt } })).toBe(1);
      // Simulate losing the hook acknowledgement after the connector committed.
      await db.$executeRaw`UPDATE workbench_hook_deliveries SET state='sending',receipt=NULL,updated_at=now()-interval '3 minutes'
      WHERE id=${entry.id}::bigint`;
      expect(await tickHooks()).toBe(1);
      expect((await history()).rows.find((r) => r.id === entry.id)).toMatchObject({
        state: 'sent',
        receipt: entry.receipt,
      });
      await setConnectionEnabled('team', binding.id, false);
      try {
        await event(await source(flowId), 'failed');
        await tickHooks();
        expect((await history()).rows.find((r) => r.hook_id === rule.id)?.state).toBe('skipped');
      } finally {
        await setConnectionEnabled('team', binding.id, true);
      }
    });

    it('records separate pending review nodes and suppresses stale reviews, rolled-back events and ambiguous sends', async () => {
      const flowId = await release();
      const rule = await (await POST(req('POST', { ...todo(flowId), event: 'waiting' }))).json();
      const run = await source(flowId);
      await db.$executeRaw`UPDATE workbench_flow_runs SET status='running',progress='[{"id":"a","status":"waiting"},{"id":"b","status":"waiting"}]'
      WHERE id=${run}`;
      for (const node of ['a', 'a', 'b', 'c']) await event(run, 'waiting', node);
      await expect(
        db.$transaction(async (tx) => {
          await recordEvent(tx, scope, run, 'aborted', 'waiting', '审核');
          throw new Error('rollback');
        }),
      ).rejects.toThrow('rollback');
      await tickHooks();
      expect((await history()).rows.filter((r) => r.hook_id === rule.id).map((r) => r.state)).toEqual([
        'skipped',
        'todo',
        'todo',
      ]);
      const binding = await bindConnection('team', 'mei', 'inbox');
      const mail = await (await POST(req('POST', notify(flowId, binding.id)))).json();
      await event(run, 'failed');
      await db.$executeRaw`UPDATE workbench_hook_deliveries SET state='sending',updated_at=now()-interval '3 minutes' WHERE hook_id=${mail.id}`;
      await tickHooks();
      expect((await history()).rows.find((r) => r.hook_id === mail.id)?.state).toBe('unknown');
      expect(await tickHooks()).toBe(0);
    });
  },
);
