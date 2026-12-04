import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import AutomationPage from '@/app/workbench/automation/page';
import { GET as flowDetails } from '@/app/api/workbench/flows/[flowId]/route';
import { GET as connectionList } from '@/app/api/workbench/connections/route';
import type { ConnectionDashboard } from '@/lib/workbench/connections/types';
import { GET as index, POST as create } from '@/app/api/workbench/automation/route';
import { GET as inspect, POST as mutate } from '@/app/api/workbench/automation/[planId]/route';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { bindConnection, setConnectionEnabled } from '@/lib/workbench/connections/store';
import { changeSchedule, createPlan, history, listPlans, retryRun, runNow } from '@/lib/workbench/automation/store';
import type { PlanInput } from '@/lib/workbench/automation/types';
import { tickWithServices, type AutomationServices } from '@/lib/workbench/automation/worker';

let db: PrismaClient;
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', async original => ({
  ...await original<typeof import('next/navigation')>(), useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('@/lib/db/client', () => ({ get prisma() { return db; } }));
vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));
vi.mock('@/lib/workbench/access', async original => ({
  ...await original<typeof import('@/lib/workbench/access')>(), requireWorkbenchAccess: vi.fn(), recheckWorkbenchActor: vi.fn(async () => undefined),
}));
const scope = { workspaceId: 'shared-test', actorId: 'member' };
const input: PlanInput = { name: '经营周报', flow_id: 'summary', version: 1, input: '本周库存',
  connection_id: 'inbox-binding', schedule: { kind: 'interval', minutes: 10, timezone: 'Asia/Shanghai' } };
const receipt = '311b870e-769f-4c64-8675-405cc0a53294';

// Opt in to provision a private, loopback-only cluster using the bundled PostgreSQL binaries.
// This suite never reads DATABASE_URL or uses existing databases or provider credentials.
describe.runIf(process.env.SHOPGATE_AUTOMATION_TEST_POSTGRES === '1')('automation PostgreSQL worker', () => {
  let fixtureDb: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
  let instant: Date;
  const now = () => instant;
  const recheck = vi.fn<AutomationServices['recheck']>();
  const enqueue = vi.fn<AutomationServices['enqueue']>();
  const outcome = vi.fn<AutomationServices['outcome']>();
  const deliver = vi.fn<AutomationServices['deliver']>();
  const tick = () => tickWithServices(db, { now, recheck, enqueue, outcome, deliver });
  const plan = (changes: Partial<PlanInput> = {}) => createPlan(db, scope, { ...input, ...changes }, now());
  const runs = async (id: string) => (await history(db, scope.workspaceId, id, null)).runs;
  beforeAll(async () => {
    fixtureDb = await openWorkbenchDatabase([
      '20261204010200_workbench_flows',
      '20261204010300_workbench_connections',
      '20261204010400_workbench_automation',
    ]);
    db = new PrismaClient({ datasourceUrl: fixtureDb.url });
  }, 30000);
  afterAll(async () => { await db?.$disconnect(); await fixtureDb?.close(); vi.unstubAllEnvs(); }, 15000);
  beforeEach(async () => {
    vi.stubEnv('SHOPGATE_WORKBENCH_CONNECTIONS', '');
    vi.mocked(requireWorkbenchAccess).mockReset().mockImplementation(async (_headers, workspaceId) => ({
      workspaceId: workspaceId!, actorId: scope.actorId, sessionId: 'local',
    }));
    await db.$executeRaw`TRUNCATE workbench_connections, workbench_automation_plans, workbench_flows CASCADE`;
    for (const workspace of [scope.workspaceId, 'account:member']) {
      await db.$executeRaw`INSERT INTO workbench_flows (workspace_id, id, name, nodes)
        VALUES (${workspace}, 'summary', '周报', '[]'::jsonb)`;
      await db.$executeRaw`INSERT INTO workbench_flow_versions (workspace_id, flow_id, version, name, nodes, published_by)
        VALUES (${workspace}, 'summary', 1, '周报', '[]'::jsonb, 'member')`;
    }
    instant = new Date('2026-12-04T00:00Z');
    recheck.mockReset().mockResolvedValue(undefined);
    enqueue.mockReset().mockResolvedValue({ id: 'flow-run' });
    outcome.mockReset().mockResolvedValue({ status: 'completed', output: '周报正文' });
    deliver.mockReset().mockResolvedValue({ receipt });
  });

  it('coalesces missed triggers, pins releases and serializes overlapping workers and manual requests', async () => {
    const p = await plan();
    await db.$executeRaw`INSERT INTO workbench_flow_versions (workspace_id, flow_id, version, name, nodes, published_by)
      VALUES (${scope.workspaceId}, 'summary', 2, '新版', '[]'::jsonb, 'member')`;
    instant = new Date('2026-12-04T00:43Z');
    await Promise.all([tick(), tick()]);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ ...scope, version: 1, input: '本周库存' }));
    const [first] = await runs(p.id);
    expect(first.scheduled_at.toISOString()).toBe('2026-12-04T00:10:00.000Z');
    expect(first.events[0].message).toContain('合并');
    expect((await listPlans(db, scope.workspaceId))[0].next_at?.toISOString()).toBe('2026-12-04T00:50:00.000Z');
    const key = randomUUID();
    const [a, b] = await Promise.all([runNow(db, scope, p.id, key, now()), runNow(db, scope, p.id, key, now())]);
    expect(a.id).toBe(b.id); expect(a.status).toBe('skipped');
    expect(await runs(p.id)).toHaveLength(2);
    await tick(); await tick();
    expect(deliver).toHaveBeenCalledTimes(1);
    const completed = (await runs(p.id)).find(run => run.id === first.id)!;
    expect(completed).toMatchObject({ status: 'completed', output: '周报正文', receipt: { id: receipt } });
  });

  it('requires current run permission and current delivery permission at their respective side effects', async () => {
    const p = await plan();
    const run = await runNow(db, scope, p.id, randomUUID(), now());
    recheck.mockRejectedValueOnce(new Error('revoked'));
    await tick();
    expect(enqueue).not.toHaveBeenCalled();
    const [failed] = await runs(p.id);
    expect(failed.status).toBe('failed');
    await retryRun(db, scope, p.id, run.id, failed.events.length, now());
    await tick(); await tick();
    recheck.mockImplementation(async (_ws, _actor, mode) => { if (mode === 'deliver') throw new Error('revoked'); });
    await tick();
    expect(deliver).not.toHaveBeenCalled();
    const [denied] = await runs(p.id);
    expect(denied).toMatchObject({ status: 'delivery_failed', flow_run_id: 'flow-run', output: '周报正文' });
    recheck.mockResolvedValue(undefined);
    await retryRun(db, scope, p.id, run.id, denied.events.length, now());
    await Promise.all([tick(), tick()]);
    expect(recheck).toHaveBeenCalledWith(scope.workspaceId, scope.actorId, 'deliver');
    expect(deliver).toHaveBeenCalledTimes(1); expect(enqueue).toHaveBeenCalledTimes(1);
    expect((await runs(p.id))[0].receipt).toEqual({ id: receipt });
  });

  it('keeps unknown delivery pending human reconciliation and excludes raw transport errors and malformed receipts', async () => {
    const p = await plan();
    const run = await runNow(db, scope, p.id, randomUUID(), now());
    deliver.mockRejectedValueOnce(new Error('synthetic-sensitive-value'));
    await tick(); await tick(); await tick(); await tick();
    const [unknown] = await runs(p.id);
    expect(unknown.status).toBe('delivery_unknown');
    expect(JSON.stringify(unknown)).not.toContain('synthetic-sensitive-value');
    expect(deliver).toHaveBeenCalledTimes(1);
    await expect(retryRun(db, scope, p.id, run.id, unknown.events.length, now())).rejects.toMatchObject({ status: 409 });
    await retryRun(db, scope, p.id, run.id, unknown.events.length, now(), true);
    deliver.mockResolvedValueOnce({ receipt: 'synthetic-sensitive-value' });
    await tick();
    const [again] = await runs(p.id);
    expect(again.status).toBe('delivery_unknown');
    expect(JSON.stringify(again)).not.toContain('synthetic-sensitive-value');
    expect(deliver.mock.calls[0][0].operationId).not.toBe(deliver.mock.calls[1][0].operationId);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('preserves scope and actor, blocks unpublished releases and advances from resume time', async () => {
    const p = await plan({ connection_id: null });
    const personal = { workspaceId: 'account:member', actorId: 'member' };
    await createPlan(db, personal, { ...input, connection_id: null }, now());
    expect(await listPlans(db, personal.workspaceId)).toHaveLength(1);
    await expect(history(db, personal.workspaceId, p.id, null)).rejects.toMatchObject({ status: 404 });
    await expect(runNow(db, { ...scope, actorId: 'other' }, p.id, randomUUID(), now())).rejects.toMatchObject({ status: 403 });
    await expect(plan({ version: 99 })).rejects.toMatchObject({ status: 422 });
    await changeSchedule(db, scope, p.id, 'pause', now());
    instant = new Date('2026-12-04T00:43Z');
    await tick();
    expect(await runs(p.id)).toHaveLength(0);
    const resumed = await changeSchedule(db, scope, p.id, 'resume', now());
    expect(resumed.next_at?.toISOString()).toBe('2026-12-04T00:53:00.000Z');
    const changed = await changeSchedule(db, scope, p.id, 'reschedule', now(), { kind: 'interval', minutes: 2, timezone: 'UTC' });
    expect(changed.next_at?.toISOString()).toBe('2026-12-04T00:45:00.000Z');
  });

  it('preserves waiting and uses a new flow attempt only after a terminal flow failure', async () => {
    const p = await plan({ connection_id: null });
    const run = await runNow(db, scope, p.id, randomUUID(), now());
    outcome.mockResolvedValueOnce({ status: 'waiting' }).mockResolvedValueOnce({ status: 'failed' });
    await tick(); await tick();
    expect((await runs(p.id))[0]).toMatchObject({ flow_status: 'waiting', status: 'tracking' });
    instant = new Date(now().getTime() + 5000);
    await tick();
    const [failed] = await runs(p.id);
    await retryRun(db, scope, p.id, run.id, failed.events.length, now());
    await tick(); await tick();
    const [done] = await runs(p.id);
    expect(done).toMatchObject({ status: 'completed', flow_attempt: 2, receipt: null });
    expect(enqueue.mock.calls[0][0].idempotencyKey).not.toBe(enqueue.mock.calls[1][0].idempotencyKey);
    expect(deliver).not.toHaveBeenCalled();
  });


  it('exposes real release and delivery choices through scoped API routes and validates them again on creation', async () => {
    const req = (workspaceId?: string, body?: unknown) => new Request('http://localhost/api/workbench/automation'
      + (workspaceId ? '?' + new URLSearchParams({ workspace_id: workspaceId }) : ''), {
      method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const ws = scope.workspaceId;
    const binding = await bindConnection(ws, scope.actorId, 'inbox');
    await bindConnection(ws, scope.actorId, 'inbox-search');
    await bindConnection('account:member', scope.actorId, 'inbox');
    expect((await index(req())).status).toBe(400);
    const response = await index(req(ws));
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const choices = await response.json();
    const flow = await (await flowDetails(req(ws), { params: Promise.resolve({ flowId: 'summary' }) })).json();
    const { data: dashboard }: { data: ConnectionDashboard } = await (await connectionList(req(ws))).json();
    expect(choices.flows).toEqual(flow.versions.map((release: { version: number; name: string }) =>
      ({ flow_id: flow.id, version: release.version, name: release.name })));
    expect(choices.connections).toEqual(dashboard.connections.filter(c => c.current && c.enabled && c.ready && c.capability === 'deliver')
      .map(c => ({ id: c.id, name: c.name })));
    expect(choices).toMatchObject({ flows: [{ flow_id: 'summary', version: 1, name: '周报' }],
      connections: [{ id: binding.id, name: '工作区收件箱' }], plans: [] });
    const body = { ...input, connection_id: binding.id, request_id: randomUUID() };
    expect((await create(req(ws, { ...body, workspace_id: 'account:member' }))).status).toBe(400);
    expect((await create(req(ws, { ...body, actor_id: 'spoof' }))).status).toBe(422);
    const first = await create(req(ws, body));
    expect(first.status).toBe(200);
    const { plan: created } = await first.json();
    const replay = await create(req(ws, body));
    expect((await replay.json()).plan.id).toBe(created.id);
    expect(await listPlans(db, ws)).toHaveLength(1);
    expect(requireWorkbenchAccess).toHaveBeenCalledWith(expect.any(Headers), ws, 'deliver');
    const ctx = { params: Promise.resolve({ planId: created.id }) };
    const launched = await mutate(req(ws, { action: 'run', request_id: randomUUID() }), ctx);
    expect((await launched.json()).run.status).toBe('queued');
    expect((await (await inspect(req(ws), ctx)).json()).runs).toHaveLength(1);
    expect((await inspect(req('account:member'), ctx)).status).toBe(404);
    await setConnectionEnabled(ws, binding.id, false);
    expect((await (await index(req(ws))).json()).connections).toEqual([]);
    expect((await create(req(ws, { ...body, request_id: randomUUID() }))).status).toBe(422);
    vi.mocked(requireWorkbenchAccess).mockImplementation(async (_headers, workspaceId, mode) => {
      if (mode === 'run') throw new WorkbenchProblem(403, '无执行权限');
      return { workspaceId: workspaceId!, actorId: scope.actorId, sessionId: 'local' };
    });
    expect((await mutate(req(ws, { action: 'run', request_id: randomUUID() }), ctx)).status).toBe(403);
    expect(await runs(created.id)).toHaveLength(1);
  });


  it('renders scoped Chinese selectors, fixed-version details, flow links and a sanitized delivery receipt', async () => {
    const target = await bindConnection(scope.workspaceId, scope.actorId, 'inbox');
    const searchParams = { workspace_id: scope.workspaceId };
    const form = renderToStaticMarkup(await AutomationPage({ searchParams: Promise.resolve({ ...searchParams, view: 'new' }) }));
    expect(form).toContain('周报 · v1');
    expect(form).toContain('工作区收件箱');
    expect(form).toContain('仅保存运行结果');
    expect(form).toContain('启用计划');
    const p = await plan({ connection_id: target.id });
    await runNow(db, scope, p.id, randomUUID(), now());
    await tick(); await tick(); await tick();
    const detail = renderToStaticMarkup(await AutomationPage({ searchParams: Promise.resolve({ ...searchParams, plan_id: p.id }) }));
    expect(detail).toContain('暂停计划');
    expect(detail).toContain('周报正文');
    expect(detail).toContain(receipt);
    expect(detail).toContain('/workbench/flows?workspace_id=shared-test&amp;run_id=flow-run');
  });

  it('reserves the plan slot across an ambiguous enqueue and retries with the same idempotency key', async () => {
    const p = await plan({ connection_id: null });
    const launched = await runNow(db, scope, p.id, randomUUID(), now());
    enqueue.mockRejectedValueOnce(new Error('lost acknowledgement'));
    await tick();
    const [failed] = await runs(p.id);
    expect(failed.status).toBe('interrupted');
    expect((await runNow(db, scope, p.id, randomUUID(), now())).status).toBe('skipped');
    await retryRun(db, scope, p.id, launched.id, failed.events.length, now());
    await tick(); await tick();
    expect(enqueue.mock.calls[0][0].idempotencyKey).toBe(enqueue.mock.calls[1][0].idempotencyKey);
    expect((await runs(p.id)).find(r => r.id === launched.id)?.status).toBe('completed');
  });

  it('does not automatically resend after a worker crashes during delivery', async () => {
    const p = await plan();
    const run = await runNow(db, scope, p.id, randomUUID(), now());
    await tick(); await tick();
    await db.$executeRaw`UPDATE workbench_automation_runs SET status = 'sending', lease_id = 'dead',
      lease_until = ${now()} WHERE id = ${run.id}`;
    await tick(); await tick();
    expect((await runs(p.id))[0].status).toBe('delivery_unknown');
    expect(deliver).not.toHaveBeenCalled();
  });
});
