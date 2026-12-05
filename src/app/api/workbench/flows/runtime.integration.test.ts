import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';
import { authorizeFlowServiceRequest, flowServiceJobsPath, issueFlowJobTokens } from '@/lib/workbench/flows/service-auth';
import { POST as submitService } from './service/jobs/route';
import { GET as readService } from './service/jobs/[jobId]/route';
import { POST as serviceReceipt } from './service/jobs/[jobId]/receipt/route';
import { POST as submitJob } from './jobs/route';
import { GET as readJob } from './jobs/[jobId]/route';
import { POST as sealReceipt } from './jobs/[jobId]/receipt/route';
import { POST as registerCanvas } from './jobs/canvases/route';
import { GET as readCanvas } from './jobs/canvases/[sessionId]/route';
import { Prisma, PrismaClient } from '@prisma/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GET as listBindings } from '@/app/api/workbench/flows/bindings/route';
import { GET as getPublished, POST as publish } from '@/app/api/workbench/flows/[flowId]/versions/route';
import { POST as newFlow } from '@/app/api/workbench/flows/route';
import { PI_AGENT_MODEL_DEFINITIONS } from '@/lib/constants/models';
import type { PiAgentModelEvent } from '@/lib/agent/types';
import { POST as submitAction } from '@/app/api/workbench/flows/runs/[runId]/actions/route';
import { POST as launch } from '@/app/api/workbench/flows/[flowId]/runs/route';
import FlowsPage from '@/app/workbench/flows/page';
import { GET as listTasks } from '@/app/api/workbench/flows/runs/route';
import { GET as inspect } from '@/app/api/workbench/flows/runs/[runId]/route';
import { WorkbenchProblem, recheckWorkbenchActor } from '@/lib/workbench/access';
import { executeAgentRelease } from '@/lib/workbench/agents/runtime';
import { readConnection } from '@/lib/workbench/connections/runtime';
import { cancelRun, claimNext, finishClaim, reviewNode } from '@/lib/workbench/flows/execution';
import { enqueueFlow, getFlowOutcome, tickFlows } from '@/lib/workbench/flows/runtime';
import { type listPendingReviews, getRun, lockedRun, publishFlow, rerunFlow, saveFlow } from '@/lib/workbench/flows/store';
import { getNodeSession } from '@/lib/workbench/flows/node-session';
import type { FlowNode } from '@/lib/workbench/flows/types';

let db: PrismaClient;
vi.mock('@/lib/db/client', () => ({ get prisma() { return db; } }));
// Decode a fixture session; the real access layer checks its database row, grants and project role.
vi.mock('@/lib/auth/access', () => ({
  getAuthSession: async (headers: Headers) => {
    const id = headers.get('x-test-actor');
    return id ? { user: { id, role: 'member' }, session: { id: 'session-' + id, userId: id } } : null;
  },
}));
vi.mock('@/lib/workbench/access', async importOriginal => {
  const access = await importOriginal<typeof import('@/lib/workbench/access')>();
  return { ...access, recheckWorkbenchActor: vi.fn(access.recheckWorkbenchActor) };
});
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-test-actor': 'mei' }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock('@/lib/workbench/agents/runtime', () => ({ executeAgentRelease: vi.fn() }));
vi.mock('@/lib/workbench/connections/runtime', () => ({ readConnection: vi.fn() }));

const team = { workspaceId: 'team', actorId: 'mei' };
const artifact = (dependsOn: string[] = []): FlowNode => ({ id: 'out', name: '成果', kind: 'artifact', dependsOn });
const review = (assignee = '', dependsOn: string[] = []): FlowNode => ({
  id: 'review', name: '审核', kind: 'review', assignee, instruction: '核对库存', dependsOn,
});
const agent = (dependsOn: string[] = []): Extract<FlowNode, { kind: 'agent' }> => ({
  id: 'analyst', name: '分析', kind: 'agent', agentId: 'stock-agent', version: 3, instruction: '整理库存', role: '运营', dependsOn,
});
const role = (id: string, name: string, dependsOn: string[] = []): FlowNode => ({
  ...agent(dependsOn), id, name, role: name,
});

async function take(runId: string, nodeId: string) {
  const claim = await claimNext();
  if (!claim || claim === 'expired') throw new Error('Expected a live node claim');
  expect([claim.run.id, claim.node.id]).toEqual([runId, nodeId]);
  return claim;
}
const connector: FlowNode = { id: 'stock', name: '读取', kind: 'connector', connectionId: 'inventory', dependsOn: [] };
const request = (ws: string, data?: unknown, actor = 'mei') => new Request('http://localhost/api/workbench/flows' + (ws ? '?workspace_id=' + ws : ''), {
  method: data === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'x-test-actor': actor },
  body: data === undefined ? undefined : JSON.stringify(data),
});
const params = (runId: string) => ({ params: Promise.resolve({ runId }) });
async function flow(nodes: FlowNode[], actor = team) {
  const draft = await saveFlow(actor.workspaceId, { name: '库存复核', nodes });
  const { version } = await publishFlow(actor, draft.id, draft.revision);
  return { ...actor, flowId: draft.id, version, input: '春季库存', idempotencyKey: randomUUID() };
}
const queue = (actor = 'mei', workspace = 'team', extra: Record<string,string> = {}) => listTasks(new Request(
  'http://localhost/api/workbench/flows/runs?' + new URLSearchParams({ workspace_id: workspace, filter:'my-reviews', ...extra }),
  { headers: { 'x-test-actor': actor } },
));
async function inbox(actor = 'mei', workspace = 'team', extra: Record<string,string> = {}) {
  const res = await queue(actor,workspace,extra);
  expect(res.status).toBe(200);
  return await res.json() as Awaited<ReturnType<typeof listPendingReviews>>;
}

function machine(path: string, method: string, token?: string, data?: object) {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (token) headers.set('Authorization', 'Bearer ' + token);
  return new NextRequest('http://localhost' + path, { method, headers, body: data && JSON.stringify(data) });
}
function configuredService(flowId: string, canvasSession?: string) {
  const secret = randomBytes(32).toString('base64url');
  const grant = { id: 'flow-fixture', ...team, flowId, version: 1, submitSha256: createHash('sha256').update(secret).digest('hex'),
    ...(canvasSession && { canvas: { sessionId: canvasSession, imageIds: [] } }) };
  vi.stubEnv('SHOPGATE_FLOW_JOB_SERVICES', JSON.stringify([grant]));
  vi.stubEnv('SHOPGATE_FLOW_JOB_SIGNING_KEY', randomBytes(32).toString('hex'));
  return { grant, submitToken: 'sgfs.' + grant.id + '.' + secret };
}

async function drain() {
  for (let i=0; i<40; i++) if (!await tickFlows()) return;
  throw new Error('worker did not become idle');
}

describe.runIf(process.env.SHOPGATE_FLOWS_TEST_POSTGRES === '1')('flow routes and worker on disposable PostgreSQL', () => {
  let fixtureDb: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
  beforeAll(async () => {
    vi.stubEnv('SHOPGATE_WORKBENCH_CONNECTIONS', '');
    vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
    fixtureDb = await openWorkbenchDatabase([
      '20261204010100_workbench_agents',
      '20261204010200_workbench_flows',
      '20261204010300_workbench_connections',
      '20261205013101_workbench_flow_node_claims',
      '20261205013103_workbench_images',
      '20261205113101_workbench_flow_jobs',
      '20261205131010_workbench_flow_service_scope',
      '20261206020140_workbench_flow_attempts',
    ], { legacy: true });
    db = new PrismaClient({ datasourceUrl: fixtureDb.url });
    const profile = await db.permissionProfile.create({ data: {
      key: 'flow-test', name: '流程验收', grants: { create: ['workbench.read','workbench.edit','workbench.run','project.read','project.update','agent.run']
        .map(permissionKey => ({ permissionKey })) },
    } });
    for (const id of ['mei','lin','viewer']) {
      await db.authUser.create({ data: { id, email: id + '@example.invalid', name: id, permissionProfileId: profile.id } });
      await db.authSession.create({ data: { id: 'session-' + id, userId: id, token: randomUUID(), expiresAt: new Date(Date.now()+3600000) } });
    }
    await db.project.create({ data: { id: 'team', name: '流程测试', ownerId: 'lin',
      memberships: { create: [{ userId: 'mei', role: 'editor' },{ userId: 'viewer', role: 'viewer' }] } } });
    const definition = JSON.stringify({ name: '库存助手', purpose: '核验库存', prompt: '整理材料', model: PI_AGENT_MODEL_DEFINITIONS[0].id, maxTurns: 1, capabilities: [] });
    for (const workspace of ['team','account:mei']) {
      await db.$executeRaw`INSERT INTO workbench_agents(workspace_id,id,created_by,draft)
        VALUES (${workspace},'stock-agent','mei',${definition}::jsonb)`;
      await db.$executeRaw`INSERT INTO workbench_agent_releases(workspace_id,agent_id,version,draft_revision,definition,published_by)
        VALUES (${workspace},'stock-agent',3,3,${definition}::jsonb,'mei')`;
    }
    await db.$executeRaw`INSERT INTO workbench_connections(id,workspace_id,catalog_id,revision,label,adapter,created_by)
      VALUES ('inventory','team','inbox-search','1','库存','inbox-search','mei')`;
  }, 60000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.$disconnect();
    await fixtureDb?.close();

  });

  it('admits a headless service through the actual proxy and separates submit, result and optional canvas rights', async () => {
    const trigger = await flow([artifact()]);
    const session = await (await registerCanvas(request('team', { externalId: 'service-canvas' }))).json();
    const { submitToken, grant } = configuredService(trigger.flowId, session.id);
    const data = { idempotencyKey: randomUUID(), input: '门店交付' };
    const submit = (payload: object = data) => machine(flowServiceJobsPath, 'POST', submitToken, payload);
    expect((await proxy(machine(flowServiceJobsPath, 'POST'))).status).toBe(403);
    expect((await proxy(submit())).headers.get('x-middleware-next')).toBe('1');
    expect((await submitService(submit({ ...data, flowId: randomUUID() }))).status).toBe(403);
    expect((await submitService(submit({ ...data, version: 2 }))).status).toBe(403);
    expect((await submitService(submit({ ...data, actorId: 'lin' }))).status).toBe(422);
    const receipt = { sessionId: session.id, commandId: 'place-result', baseVersion: 0 };
    const responses = await Promise.all([submitService(submit()), submitService(submit())]);
    expect(responses.map(r => r.status)).toEqual([202, 202]);
    const [job, replay] = await Promise.all(responses.map(r => r.json()));
    expect(replay.id).toBe(job.id);
    expect(responses[0].headers.get('location')).toBe(job.statusUrl);
    expect((await proxy(machine(job.statusUrl, 'GET', job.readToken))).headers.get('x-middleware-next')).toBe('1');
    expect((await readService(machine(job.statusUrl, 'GET', submitToken))).status).toBe(403);
    expect((await readService(machine(flowServiceJobsPath + '/' + randomUUID(), 'GET', job.readToken))).status).toBe(403);
    expect((await serviceReceipt(machine(job.statusUrl + '/receipt', 'POST', job.readToken, receipt))).status).toBe(403);
    expect((await readService(machine(job.statusUrl, 'GET', job.receiptToken))).status).toBe(403);
    expect((await submitService(submit({ ...data, input: '另一输入' }))).status).toBe(409);
    const native = await (await submitJob(request('team', { ...data, flowId: trigger.flowId, version: 1 }))).json();
    expect(native.id).not.toBe(job.id);
    const wrongJobToken = issueFlowJobTokens(authorizeFlowServiceRequest(submit()).grant, native.id).readToken;
    expect((await readService(machine(flowServiceJobsPath + '/' + native.id, 'GET', wrongJobToken))).status).toBe(404);
    await drain();
    expect(await (await readService(machine(job.statusUrl, 'GET', job.readToken))).json())
      .toMatchObject({ id: job.id, flowId: trigger.flowId, status: 'completed', result: data.input });
    const append = (change: object = {}) => serviceReceipt(machine(job.statusUrl + '/receipt', 'POST', job.receiptToken, { ...receipt, ...change }));
    expect((await append({ sessionId: randomUUID() })).status).toBe(403);
    expect((await append({ imageIds: [randomUUID()] })).status).toBe(403);
    const sealed = await (await append()).json();
    expect(sealed).toMatchObject({ jobId: job.id, version: 1, result: data.input });
    expect(await (await append()).json()).toEqual(sealed);
    const next = await (await submitService(submit({ ...data, idempotencyKey: randomUUID() }))).json();
    await drain();
    const privateCanvas = await (await registerCanvas(request('team', { externalId: 'private-board' }))).json();
    const privateReceipt = await sealReceipt(request('team', { ...receipt, sessionId: privateCanvas.id }),
      { params: Promise.resolve({ jobId: next.id }) });
    expect(privateReceipt.status).toBe(200);
    expect(await (await readService(machine(next.statusUrl, 'GET', next.readToken))).json()).toMatchObject({ receipt: null, result: data.input });
    const otherKey = randomBytes(32).toString('base64url');
    vi.stubEnv('SHOPGATE_FLOW_JOB_SERVICES', JSON.stringify([{ ...grant, submitSha256: createHash('sha256').update(otherKey).digest('hex') }]));
    expect((await readService(machine(job.statusUrl, 'GET', job.readToken))).status).toBe(403);
    const rotation = await submitService(machine(flowServiceJobsPath, 'POST', 'sgfs.' + grant.id + '.' + otherKey, data));
    expect(rotation.status).toBe(409);
    vi.stubEnv('SHOPGATE_FLOW_JOB_SERVICES', '');
    expect((await proxy(submit())).status).toBe(403);
  }, 20000);

  it('renews expired read authority for a waiting job without rerunning it or issuing another event', async () => {
    const trigger = await flow([review('lin'), artifact(['review'])]);
    const { submitToken } = configuredService(trigger.flowId);
    const data = { input: '等待值班成员审核', idempotencyKey: randomUUID() };
    const submit = () => submitService(machine(flowServiceJobsPath, 'POST', submitToken, data));
    const first = await (await submit()).json();
    await drain();
    const snapshot = await getRun('team', first.id);
    expect(snapshot.status).toBe('waiting');
    const time = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(first.expiresAt) + 1000);
    try {
      expect((await readService(machine(first.statusUrl, 'GET', first.readToken))).status).toBe(403);
      const renewed = await submit();
      expect(renewed.status).toBe(202);
      const next = await renewed.json();
      expect(next).toMatchObject({ id: first.id, status: 'waiting', statusUrl: first.statusUrl });
      expect(next.readToken).not.toBe(first.readToken);
      expect(await (await readService(machine(next.statusUrl, 'GET', next.readToken))).json()).toMatchObject({ id: first.id, status: 'waiting' });
      expect((await getRun('team', first.id)).events).toEqual(snapshot.events);
      expect(await tickFlows()).toBe(0);
    } finally { time.mockRestore(); await cancelRun(team, first.id); }
  });

  it.each(['membership', 'integration'] as const)('rechecks delegated %s after admission before a real worker dispatch', async change => {
    const trigger = await flow([agent(), artifact(['analyst'])]);
    const { submitToken } = configuredService(trigger.flowId);
    const pending = await submitService(machine(flowServiceJobsPath, 'POST', submitToken, { input: '待核材料', idempotencyKey: randomUUID() }));
    expect(pending.status).toBe(202);
    const job = await pending.json();
    expect(job.receiptToken).toBeUndefined();
    const member = { projectId_userId: { projectId: 'team', userId: 'mei' } };
    const user = await db.authUser.findUniqueOrThrow({ where: { id: 'mei' }, select: { role: true } });
    try {
      if (change === 'integration') vi.stubEnv('SHOPGATE_FLOW_JOB_SERVICES', '');
      else {
        await db.authUser.update({ where: { id: 'mei' }, data: { role: 'admin' } });
        await db.projectMembership.update({ where: member, data: { role: 'viewer' } });
      }
      expect((await readService(machine(job.statusUrl, 'GET', job.readToken))).status).toBe(403);
      await drain();
      expect(await getFlowOutcome('team', job.id)).toEqual({ status: 'failed' });
      expect(executeAgentRelease).not.toHaveBeenCalled();
    } finally {
      if (change === 'membership') {
        await db.authUser.update({ where: { id: 'mei' }, data: { role: user.role } });
        await db.projectMembership.update({ where: member, data: { role: 'editor' } });
      }
      vi.stubEnv('SHOPGATE_FLOW_JOB_SERVICES', '');
    }
  });

  it('accepts a published external job once and scopes status and result to the authenticated submitter', async () => {
    const trigger = await flow([artifact()]);
    const data = { flowId: trigger.flowId, version: 1, input: '盘点清单', idempotencyKey: randomUUID() };
    expect((await submitJob(request('team', data, ''))).status).toBe(401);
    expect((await submitJob(request('team', data, 'viewer'))).status).toBe(403);
    expect((await submitJob(request('team', { ...data, actorId: 'lin' }))).status).toBe(422);
    expect((await submitJob(request('team', { ...data, version: 2 }))).status).toBe(404);
    const responses = await Promise.all(Array.from({ length: 4 }, () => submitJob(request('team', data))));
    expect(responses.map(r => r.status)).toEqual([202, 202, 202, 202]);
    const jobs = await Promise.all(responses.map(r => r.json()));
    const { id } = jobs[0];
    const ctx = { params: Promise.resolve({ jobId: id as string }) };
    expect(new Set(jobs.map(j => j.id)).size).toBe(1);
    expect(jobs[0].statusUrl).toBe('/api/workbench/flows/jobs/' + id + '?workspace_id=team');
    expect((await submitJob(request('team', { ...data, input: '其他内容' }))).status).toBe(409);
    const draft = await saveFlow('team', { name: '更新稿', nodes: [artifact()] }, { id: trigger.flowId, revision: 2 });
    await publishFlow(team, trigger.flowId, draft.revision);
    expect((await readJob(request('team', undefined, 'lin'), ctx)).status).toBe(404);
    expect((await readJob(request('account:mei'), ctx)).status).toBe(404);
    expect(await (await readJob(request('team'), ctx)).json()).toMatchObject({ id, version: 1, status: 'pending', result: null, receipt: null });
    const before = await sealReceipt(request('team', { sessionId: randomUUID(), commandId: 'insert', baseVersion: 0 }), ctx);
    expect(before.status).toBe(409);
    await drain();
    expect(await (await readJob(request('team'), ctx)).json()).toMatchObject({ id, status: 'completed', version: 1, result: data.input });
    const replay = await (await submitJob(request('team', data))).json();
    expect(replay).toMatchObject({ id, status: 'completed' });
    const session = await db.authSession.findUniqueOrThrow({ where: { id: 'session-mei' }, select: { id: true, expiresAt: true } });
    try {
      await db.authSession.update({ where: { id: session.id }, data: { expiresAt: new Date(0) } });
      expect((await readJob(request('team'), ctx)).status).toBe(401);
    } finally {
      await db.authSession.update({ where: { id: session.id }, data: { expiresAt: session.expiresAt } });
    }
    expect((await getRun('team', id)).events.filter(e => e.nodeId === 'out' && e.status === 'running')).toHaveLength(1);
  });

  it('seals the result and owned image versions in command order, fencing stale versions and foreign canvases', async () => {
    const trigger = await flow([artifact()]);
    async function completed(input: string, actor = 'mei', ws = 'team', flowId = trigger.flowId) {
      const response = await submitJob(request(ws, { flowId, version: 1, input, idempotencyKey: randomUUID() }, actor));
      expect(response.status).toBe(202);
      const { id } = await response.json();
      await drain();
      return { params: Promise.resolve({ jobId: id as string }) };
    }
    const pixels = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/RJkAAAAASUVORK5CYII=', 'base64');
    async function image(owner: string, workspace: string, complete: boolean) {
      const id = randomUUID();
      await db.$executeRaw`INSERT INTO workbench_image_plans
        (id, workspace_id, actor_id, series_id, purpose, instructions, prompt, size, reference_ids,
         model, estimate_cents, cap_cents, state, confirmed_at, version, result)
        VALUES (${id}, ${workspace}, ${owner}, ${id}, 'listing', '', 'fixture', '1024x1024', ARRAY['fixture'],
          'fixture', 1, 1, ${complete ? 'complete' : 'quoted'}, ${complete ? new Date() : null},
          ${complete ? 7 : null}, ${complete ? pixels : null})`;
      return id;
    }
    const job = await completed('第一份交付');
    const photo = await image('mei', 'team', true);
    const secondPhoto = await image('mei', 'team', true);
    const registrations = await Promise.all([registerCanvas(request('team', { externalId: 'inventory-board' })),
      registerCanvas(request('team', { externalId: 'inventory-board' }))]);
    const [session, same] = await Promise.all(registrations.map(r => r.json()));
    expect(session).toEqual(same);
    const canvas = { params: Promise.resolve({ sessionId: session.id as string }) };
    expect(await (await readCanvas(request('team'), canvas)).json()).toMatchObject({ version: 0, receipt: null });
    const payload = { sessionId: session.id, commandId: 'place-card', baseVersion: 0, imageIds: [secondPhoto, photo] };
    const post = (data: unknown) => sealReceipt(request('team', data), job);
    expect((await post({ ...payload, sessionId: randomUUID() })).status).toBe(404);
    expect((await post({ ...payload, imageIds: [photo, photo] })).status).toBe(422);
    for (const invalid of [await image('lin', 'team', true), await image('mei', 'account:mei', true), await image('mei', 'team', false)]) {
      expect((await post({ ...payload, imageIds: [photo, invalid] })).status).toBe(404);
      expect((await (await readJob(request('team'), job)).json()).receipt).toBeNull();
    }
    const writes = await Promise.all([post(payload), post(payload)]);
    expect(writes.map(w => w.status)).toEqual([200, 200]);
    const [one, replay] = await Promise.all(writes.map(w => w.json()));
    expect(one).toEqual(replay);
    expect(one).toMatchObject({ sessionId: payload.sessionId, commandId: payload.commandId, version: 1, result: '第一份交付' });
    expect(one.images).toEqual([secondPhoto, photo].map(id => ({
      planId: id, seriesId: id, version: 7, sha256: createHash('sha256').update(pixels).digest('hex'),
    })));
    expect((await post({ ...payload, imageIds: [photo] })).status).toBe(409);
    const later = await completed('第二份交付');
    expect((await sealReceipt(request('team', { ...payload, commandId: 'next' }), later)).status).toBe(409);
    expect((await sealReceipt(request('team', { ...payload, baseVersion: 1 }), later)).status).toBe(409);
    const appended = await sealReceipt(request('team', { ...payload, commandId: 'next', baseVersion: 1, imageIds: [] }), later);
    expect(await appended.json()).toMatchObject({ version: 2, result: '第二份交付' });
    expect(await (await post(payload)).json()).toEqual(one);
    expect(await (await readCanvas(request('team'), canvas)).json()).toMatchObject({ version: 2 });
    const versionUrl = new URL(request('team').url);
    versionUrl.searchParams.set('version', '1');
    const original = await readCanvas(new Request(versionUrl, { headers: request('team').headers }), canvas);
    expect((await original.json()).receipt).toEqual(one);
    expect((await readCanvas(request('team', undefined, 'lin'), canvas)).status).toBe(404);
    const foreign = await completed('其他成员交付', 'lin');
    expect((await sealReceipt(request('team', { ...payload, baseVersion: 2, imageIds: [] }, 'lin'), foreign)).status).toBe(404);
    const personal = await flow([artifact()], { ...team, workspaceId: 'account:mei' });
    const privateJob = await completed('个人交付', 'mei', 'account:mei', personal.flowId);
    expect((await sealReceipt(request('account:mei', { ...payload, baseVersion: 2, imageIds: [] }), privateJob)).status).toBe(404);
    await expect(db.$executeRaw`UPDATE workbench_flow_canvas_receipts SET result='changed' WHERE id=${one.id}`).rejects.toThrow();
    await expect(db.$executeRaw`DELETE FROM workbench_flow_canvas_images WHERE receipt_id=${one.id}`).rejects.toThrow();
    expect((await (await readJob(request('team'), job)).json()).receipt).toEqual(one);
  }, 20000);

  it('publishes through scoped design routes and rejects unavailable release and connection references', async () => {
    const bindings = await (await listBindings(request('team'))).json();
    expect(bindings.agents).toContainEqual(expect.objectContaining({ agentId:'stock-agent', version:3 }));
    expect(bindings.connections).toContainEqual(expect.objectContaining({ id:'inventory' }));
    for (const ws of ['team','account:mei']) {
      const draft = await (await newFlow(request(ws,{ name:'库存读取',nodes:[connector,artifact(['stock'])] }))).json();
      const ctx = { params: Promise.resolve({ flowId:draft.id as string }) };
      const response = await publish(request(ws,{ revision: draft.revision }),ctx);
      expect(response.status).toBe(ws === 'team' ? 200 : 400);
      if (ws === 'team') {
        const release = await getPublished(new Request('http://localhost/api/workbench/flows?workspace_id=team&version=1',{ headers:{ 'x-test-actor':'mei' } }),ctx);
        expect(await release.json()).toMatchObject({ name:'库存读取', version:1, nodes:[connector,artifact(['stock'])] });
        expect((await publish(request(ws,{ revision: draft.revision }),ctx)).status).toBe(409);
      }
    }
    const bad = await saveFlow('team',{ name:'未发布版本',nodes:[{ ...agent(),version:7 },artifact(['analyst'])] });
    await expect(publishFlow(team,bad.id,bad.revision)).rejects.toThrow('不可用的智能体版本');
  });

  it('deduplicates concurrent triggers and freezes versions, input and node operations across reruns', async () => {
    const trigger = await flow([connector, agent(['stock']), artifact(['analyst'])]);
    const context = { params: Promise.resolve({ flowId: trigger.flowId }) };
    const payload = { version: 1, input: trigger.input, idempotencyKey: trigger.idempotencyKey };
    const requests = await Promise.all(Array.from({ length: 6 }, () => launch(request('team',payload),context)));
    for (const response of requests) expect(response.status).toBe(200);
    const ids = await Promise.all(requests.map(async r => (await r.json()).id as string));
    expect(new Set(ids).size).toBe(1);
    const id = ids[0];
    expect((await launch(request('team',{ ...payload, input: '别的任务' }),context)).status).toBe(409);
    const later = await saveFlow('team', { name: '新定义', nodes: [artifact()] }, { id: trigger.flowId, revision: 2 });
    await publishFlow(team, trigger.flowId, later.revision);
    vi.mocked(readConnection).mockResolvedValue({ text: '库存 42' });
    vi.mocked(executeAgentRelease).mockResolvedValue({ text: '已核对 42 件' });
    await Promise.all([drain(),drain()]);
    expect(readConnection).toHaveBeenCalledTimes(1);
    expect(readConnection).toHaveBeenCalledWith(expect.objectContaining({ ...team, input: '春季库存', operationId: id + ':stock' }));
    expect(executeAgentRelease).toHaveBeenCalledTimes(1);
    expect(executeAgentRelease).toHaveBeenCalledWith(expect.objectContaining({ version: 3, context: expect.stringContaining('库存 42') }));
    expect(await getFlowOutcome('team',id)).toEqual({ status:'completed', output:'已核对 42 件' });
    await expect(db.$executeRaw`UPDATE workbench_flow_runs SET input='changed' WHERE workspace_id='team' AND id=${id}`).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE workbench_flow_versions SET name='changed' WHERE workspace_id='team' AND flow_id=${trigger.flowId} AND version=1`).rejects.toThrow();
    const original = await getRun('team',id);
    expect(original.version).toBe(1);
    expect(original.events.filter(e => e.status === 'pending')).toHaveLength(1);
    const key = randomUUID();
    const [rerun, replay] = await Promise.all([rerunFlow(team,id,key),rerunFlow(team,id,key)]);
    expect(rerun.id).toBe(replay.id);
    expect(rerun.id).not.toBe(id);
    expect(await getRun('team',rerun.id)).toMatchObject({ rerunOf: id, version: 1, input: trigger.input, name: '库存复核' });
    await cancelRun(team,rerun.id);
  });

  it('overlaps two roles in one worker pass, then joins their outputs in dependency order', async () => {
    const trigger = await flow([
      role('buy', '采购'), role('stock', '库存'), role('counted', '盘点', ['stock']),
      role('join', '汇总', ['counted', 'buy']), artifact(['join']),
    ]);
    const { id } = await enqueueFlow(trigger);
    const buy = Promise.withResolvers<void>();
    const stock = Promise.withResolvers<void>();
    const execute = vi.mocked(executeAgentRelease);
    execute.mockImplementation(async ({ operationId }) => {
      if (operationId === id + ':buy') { await buy.promise; return { text: '订购 4 件' }; }
      if (operationId === id + ':stock') { await stock.promise; return { text: '现存 8 件' }; }
      if (operationId === id + ':counted') return { text: '核实 8 件' };
      return { text: '已汇总' };
    });
    const pass = tickFlows();
    try {
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2), { timeout: 5000 });
      for (const [step, name] of [['buy', '采购'], ['stock', '库存']]) {
        expect(execute).toHaveBeenCalledWith(expect.objectContaining({
          ...team, version: 3, operationId: id + ':' + step, context: trigger.input,
          instruction: '角色：' + name + '\n整理库存',
        }));
      }
      const view = renderToStaticMarkup(await FlowsPage({ searchParams: Promise.resolve({ workspace_id: 'team', run_id: id }) }));
      expect(view).toContain('2 个步骤并行执行中');
      expect(view).toContain('筛选步骤活动');
      expect(await Promise.all([tickFlows(), tickFlows()])).toEqual([0, 0]);
      stock.resolve();
      await vi.waitFor(async () => {
        const run = await getRun('team', id);
        expect(run.progress.find(p => p.id === 'counted')?.status).toBe('completed');
        expect(run.progress.find(p => p.id === 'buy')?.status).toBe('running');
        expect(run.progress.find(p => p.id === 'join')?.status).toBe('pending');
      }, { timeout: 5000 });
      expect(await claimNext()).toBeNull();
      buy.resolve();
      await pass;
      await drain();
      expect(execute).toHaveBeenCalledTimes(4);
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({
        operationId: id + ':counted', context: '任务输入\n春季库存\n\n上游结果\n现存 8 件',
      }));
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({
        operationId: id + ':join', context: '任务输入\n春季库存\n\n上游结果\n采购\n订购 4 件\n\n盘点\n核实 8 件',
      }));
      const run = await getRun('team', id);
      expect(run.output).toBe('已汇总');
      expect(run.events.filter(e => e.nodeId === 'join').map(e => e.status)).toEqual(['running', 'completed']);
    } finally {
      buy.resolve();
      stock.resolve();
      await pass;
      execute.mockReset();
      const { status } = await getFlowOutcome('team', id);
      if (status === 'running' || status === 'pending' || status === 'waiting') await cancelRun(team, id);
    }
  }, 20000);

  it('records one request and measured usage per role through the real executor with a local event source', async () => {
    const { createAgentExecutor } = await vi.importActual<typeof import('@/lib/workbench/agents/runtime')>('@/lib/workbench/agents/runtime');
    let calls = 0;
    const execute = createAgentExecutor(() => ({
      name: 'fixture',
      async *complete({ model }): AsyncGenerator<PiAgentModelEvent> {
        yield { type: 'response_start', responseId: 'local-' + ++calls, model };
        yield { type: 'text_delta', delta: '核对完成' };
        yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 } };
        yield { type: 'finish', reason: 'stop' };
      },
    }));
    const trigger = await flow([role('buy', '采购'), role('stock', '盘点'), artifact(['buy', 'stock'])]);
    const { id } = await enqueueFlow(trigger);
    const executorErrors: string[] = [];
    vi.mocked(executeAgentRelease).mockImplementation(async input => {
      try { return await execute(input); }
      catch (error) {
        const signature = error instanceof Prisma.PrismaClientKnownRequestError
          ? [error.code, error.meta?.code].filter(Boolean).join('/') : error instanceof Error ? error.message : 'unknown';
        executorErrors.push(input.operationId + ' ' + signature);
        throw error;
      }
    });
    try {
      await Promise.all([drain(), drain()]);
      const failures = (await getRun('team', id)).events.filter(e => e.status === 'failed').map(e => [e.nodeId, e.detail]);
      expect(await getFlowOutcome('team', id), JSON.stringify({ failures, executorErrors })).toEqual({ status: 'completed', output: '采购\n核对完成\n\n盘点\n核对完成' });
      expect(await enqueueFlow(trigger)).toEqual({ id });
      await drain();
      expect(calls).toBe(2);
      const operations = await db.$queryRaw<{ id: string; operationId: string; tokens: bigint }[]>`
        SELECT id, operation_id AS "operationId", tokens FROM workbench_agent_operations
        WHERE workspace_id='team' AND actor_id='mei' AND operation_id IN (${id + ':buy'}, ${id + ':stock'}) ORDER BY operation_id`;
      expect(operations.map(o => [o.operationId, o.tokens])).toEqual([[id + ':buy', 12n], [id + ':stock', 12n]]);
      for (const operation of operations) {
        expect(await db.usageEvent.findMany({ where: { sourceId: operation.id }, select: { metric: true, quantity: true },
          orderBy: { metric: 'asc' } })).toEqual([
          { metric: 'agent.requests.daily', quantity: 1n }, { metric: 'llm.total_tokens.monthly', quantity: 12n },
        ]);
      }
    } finally { vi.mocked(executeAgentRelease).mockReset(); }
  }, 20000);

  it('rechecks a rolled-back agent operation under the same claim and operation identifier', async () => {
    const execute = vi.mocked(executeAgentRelease);
    execute.mockReset();
    execute.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('transaction rolled back', {
      code: 'P2034', clientVersion: 'fixture',
    })).mockResolvedValueOnce({ text: '已入账' });
    try {
      const { id } = await enqueueFlow(await flow([agent(), artifact(['analyst'])]));
      await drain();
      expect(execute.mock.calls.map(([input]) => input.operationId)).toEqual([id + ':analyst', id + ':analyst']);
      expect(await getFlowOutcome('team', id)).toEqual({ status: 'completed', output: '已入账' });
      const { attempts } = await getNodeSession(team, id, 'analyst');
      expect(attempts).toHaveLength(2);
      expect(attempts[0]).toMatchObject({ attempt: 1, status: 'retried', context: '春季库存', output: null });
      expect(attempts[1]).toMatchObject({ attempt: 2, status: 'completed', context: '春季库存', output: '已入账' });
    } finally { execute.mockReset(); }
  });

  it('unblocks only the approved branch while a sibling owns a different claim', async () => {
    const { id } = await enqueueFlow(await flow([
      review('lin'), role('slow', '盘点'), role('after', '采购', ['review']), artifact(['after', 'slow']),
    ]));
    const gate = await take(id, 'review');
    const slow = await take(id, 'slow');
    await finishClaim(gate, { output: '待审' });
    expect(await claimNext()).toBeNull();
    const approve = () => submitAction(request('team', { action: 'approve', nodeId: 'review' }, 'lin'), params(id));
    expect((await Promise.all([approve(), approve()])).map(r => r.status).sort()).toEqual([200, 409]);
    const after = await take(id, 'after');
    expect(after.token).not.toBe(slow.token);
    await finishClaim({ ...after, token: slow.token }, { output: '错误租约' });
    await finishClaim(after, { output: '已核准' });
    await finishClaim(after, { output: '重复回写' });
    expect(await claimNext()).toBeNull();
    await finishClaim(slow, { output: '库存 8 件' });
    await drain();
    expect(await getFlowOutcome('team', id)).toEqual({ status: 'completed', output: '采购\n已核准\n\n盘点\n库存 8 件' });
    const { events } = await getRun('team', id);
    expect(events.filter(e => e.nodeId === 'review' && e.status === 'completed')).toHaveLength(1);
    expect(events.filter(e => e.nodeId === 'after' && e.status === 'completed')).toHaveLength(1);
  });

  it.each(['cancel', 'failure', 'expiry'] as const)('fences both role claims after %s and deduplicates an explicit rerun', async reason => {
    const { id } = await enqueueFlow(await flow([role('a', '采购'), role('b', '盘点'), artifact(['a', 'b'])]));
    const a = await take(id, 'a');
    const b = await take(id, 'b');
    if (reason === 'cancel') await cancelRun(team, id);
    if (reason === 'failure') await finishClaim(a, { error: '采购步骤失败' });
    if (reason === 'expiry') {
      await db.$executeRaw`UPDATE workbench_flow_runs SET ready_at=now()-interval '1 second' WHERE workspace_id='team' AND id=${id}`;
      expect(await claimNext()).toBe('expired');
    }
    await Promise.all([finishClaim(a, { output: '迟到的结果' }), finishClaim(b, { output: '迟到的结果' })]);
    const original = await getRun('team', id);
    expect(original.status).toBe(reason === 'cancel' ? 'cancelled' : 'failed');
    expect(original.progress.find(p => p.id === 'b')?.status).toBe('cancelled');
    expect(original.progress.every(p => p.output === undefined)).toBe(true);
    expect(original.events.some(e => e.nodeId === 'out' && e.status === 'running')).toBe(false);
    const key = randomUUID();
    const [retry, replay] = await Promise.all([rerunFlow(team, id, key), rerunFlow(team, id, key)]);
    expect(retry).toEqual(replay);
    expect(await getRun('team', retry.id)).toMatchObject({ rerunOf: id, status: 'pending', version: original.version });
    await cancelRun(team, retry.id);
  });

  it.each(['finish', 'expire'] as const)('handles %s of a historical run-wide claim without redispatching its step', async action => {
    const { id } = await enqueueFlow(await flow([artifact()]));
    const token = randomUUID();
    await db.$executeRaw`UPDATE workbench_flow_runs SET status='running', progress='[{"id":"out","status":"running"}]'::jsonb,
      claim_id=${token},ready_at=clock_timestamp()+interval '90 seconds' WHERE workspace_id='team' AND id=${id}`;
    expect(await claimNext()).toBeNull();
    if (action === 'finish') {
      const run = await db.$transaction(tx => lockedRun(tx, 'team', id));
      await finishClaim({ run, node: run.nodes[0], token }, { output: '旧任务成果' });
      expect(await getFlowOutcome('team', id)).toEqual({ status: 'completed', output: '旧任务成果' });
      return;
    }
    await db.$executeRaw`UPDATE workbench_flow_runs SET ready_at=now()-interval '1 second' WHERE workspace_id='team' AND id=${id}`;
    expect(await claimNext()).toBe('expired');
    expect(await getFlowOutcome('team', id)).toEqual({ status: 'failed' });
    expect(executeAgentRelease).not.toHaveBeenCalled();
  });

  it('fails a dependency and never dispatches its downstream agent or artifact', async () => {
    const trigger = await flow([connector, agent(['stock']), artifact(['analyst'])]);
    const { id } = await enqueueFlow(trigger);
    vi.mocked(readConnection).mockRejectedValueOnce(new Error('provider-private-diagnostics'));
    await drain();
    const run = await getRun('team',id);
    expect(run.status).toBe('failed');
    expect(run.progress.map(p => p.status)).toEqual(['failed','skipped','skipped']);
    expect(executeAgentRelease).not.toHaveBeenCalled();
    expect(JSON.stringify(run)).not.toContain('provider-private-diagnostics');
  });

  it('checks approver membership, assignment, and cancellation under the run lock', async () => {
    const trigger = await flow([review('lin'), artifact(['review'])]);
    const { id } = await enqueueFlow(trigger);
    await drain();
    expect(await getFlowOutcome('team',id)).toEqual({ status:'waiting' });
    const approve = (who: string) => submitAction(request('team',{ action:'approve',nodeId:'review' },who),params(id));
    expect((await approve('mei')).status).toBe(403);
    expect((await approve('viewer')).status).toBe(403);
    vi.mocked(recheckWorkbenchActor).mockRejectedValueOnce(new WorkbenchProblem(403, '成员权限已撤回'));
    expect((await approve('lin')).status).toBe(403);
    expect((await submitAction(request('team',{ action:'cancel' }),params(id))).status).toBe(200);
    expect((await approve('lin')).status).toBe(409);
    await drain();
    const run = await getRun('team',id);
    expect(run.progress.every(p => p.status === 'cancelled')).toBe(true);
    expect(run.output).toBeNull();
    expect(run.events.at(-1)?.status).toBe('cancelled');
  });

  it('retains review evidence and resumes independent branches after approval', async () => {
    const { id } = await enqueueFlow(await flow([review(), connector, artifact(['stock','review'])]));
    vi.mocked(readConnection).mockResolvedValueOnce({ text:'盘点完毕' });
    await drain();
    expect(await getRun('team',id)).toMatchObject({ status:'waiting',
      progress: [{ status:'waiting' },{ status:'completed' },{ status:'pending' }] });
    await reviewNode({ ...team, actorId:'lin' },id,'review',true,'核验通过');
    await drain();
    const run = await getRun('team',id);
    expect(run.output).toContain('盘点完毕');
    expect(run.output).toContain('春季库存');
    expect(run.events).toContainEqual(expect.objectContaining({ nodeId:'review', actorId:'lin', detail:'审核通过 · 核验通过' }));
  });

  it('signals an in-flight adapter after cancellation and keeps its late result out of history', async () => {
    const { id } = await enqueueFlow(await flow([connector,artifact(['stock'])]));
    let entered!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>(resolve => { entered = resolve; });
    vi.mocked(readConnection).mockImplementationOnce(async ({ signal }) => {
      entered(signal);
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return { text:'late result' };
    });
    const work = tickFlows();
    const signal = await started;
    await cancelRun(team,id);
    await work;
    expect(signal.aborted).toBe(true);
    expect(await getFlowOutcome('team',id)).toEqual({ status:'cancelled' });
    expect((await getRun('team',id)).progress.every(p => p.output === undefined)).toBe(true);
  });

  it('fences expired and cancelled claims even when an adapter returns late', async () => {
    for (const expire of [false,true]) {
      const { id } = await enqueueFlow(await flow([artifact()]));
      const claim = await claimNext();
      if (!claim || claim === 'expired') throw new Error('expected claim');
      if (expire) {
        await db.$executeRaw`UPDATE workbench_flow_runs SET ready_at=now()-interval '1 second' WHERE id=${id} AND workspace_id='team'`;
      } else await cancelRun(team,id);
      await finishClaim(claim,{ output:'stale result' });
      await drain();
      expect(await getFlowOutcome('team',id)).toEqual({ status:expire ? 'failed' : 'cancelled' });
    }
  });

  it('rejects missing or mismatched workspace and rechecks a personal run actor before dispatch', async () => {
    const personal = { ...team, workspaceId:'account:mei' };
    const trigger = await flow([agent(),artifact(['analyst'])],personal);
    const { id } = await enqueueFlow(trigger);
    expect((await inspect(request(''),params(id))).status).toBe(400);
    expect((await inspect(request('account:mei',undefined,'lin'),params(id))).status).toBe(404);
    expect((await inspect(request('team'),params(id))).status).toBe(404);
    expect((await inspect(request('account:mei'),params(id))).status).toBe(200);
    expect((await submitAction(request('account:mei',{ action:'cancel', workspace_id:'team' }),params(id))).status).toBe(400);
    vi.mocked(recheckWorkbenchActor).mockRejectedValueOnce(new WorkbenchProblem(403,'访问已撤销'));
    await drain();
    expect(executeAgentRelease).not.toHaveBeenCalled();
    expect(await getFlowOutcome(personal.workspaceId,id)).toEqual({ status:'failed' });
  });
  it('lists actionable nodes across releases, including a waiting node in a running branch, with real workspace permissions', async () => {
    const mine = { ...review('mei'), id:'assigned', name:'采购审批' };
    const open = { ...review(), id:'open', name:'开放复核' };
    const other = { ...review('lin'), id:'other', name:'财务审批' };
    const future = { ...review('mei',['assigned']), id:'later', name:'下一轮' };
    const trigger = await flow([mine,open,other,future,artifact(['open','other','later'])],{ ...team, actorId:'lin' });
    const { id } = await enqueueFlow(trigger);
    const personal = { ...team, workspaceId:'account:mei' };
    const privateRun = await enqueueFlow(await flow([review(),artifact(['review'])],personal));
    try {
      expect((await inbox()).reviews).toHaveLength(0);
      const claim = await claimNext();
      if (!claim || claim === 'expired') throw new Error('expected claim');
      expect(claim.run.id).toBe(id);
      await finishClaim(claim,{ output:trigger.input });
      expect(await getFlowOutcome('team',id)).toEqual({ status:'running' });
      expect((await inbox()).reviews.map(r => r.nodeId)).toEqual(['assigned']);
      await drain();
      const changed = await saveFlow('team',{ name:'新版',nodes:[artifact()] },{ id:trigger.flowId,revision:2 });
      await publishFlow(team,trigger.flowId,changed.revision);
      expect((await inbox('mei','team',{ actor_id:'lin' })).reviews.map(r => [r.nodeId,r.assigned,r.version,r.actorId]))
        .toEqual([['assigned',true,1,'lin'],['open',false,1,'lin']]);
      expect((await inbox('lin')).reviews.map(r => r.nodeId)).toEqual(['open','other']);
      expect((await inbox('mei',personal.workspaceId)).reviews.map(r => r.id)).toEqual([privateRun.id]);
      expect((await queue('lin',personal.workspaceId)).status).toBe(404);
      expect((await queue('viewer')).status).toBe(403);
      const roleKey = { projectId_userId: { projectId:'team',userId:'mei' } };
      await db.projectMembership.update({ where:roleKey,data:{ role:'viewer' } });
      try { expect((await queue()).status).toBe(403); }
      finally { await db.projectMembership.update({ where:roleKey,data:{ role:'editor' } }); }
      await reviewNode(team,id,'assigned',true,'');
      expect((await inbox()).reviews.map(r => r.nodeId)).toEqual(['open']);
    } finally {
      await cancelRun(team,id);
      await cancelRun(personal,privateRun.id);
    }
    expect((await inbox()).reviews).toEqual([]);
  });

  it('pages on nodes in PostgreSQL with stable cursors after earlier items have been handled', async () => {
    const nodes = Array.from({ length:16 },(_,i) => ({ ...review(),id:'n' + String(i).padStart(2,'0') }));
    const ids = [];
    for (const name of ['门店复核','仓库复核']) {
      const draft = await saveFlow('team',{ name,nodes:[...nodes,artifact(nodes.map(n => n.id))] });
      await publishFlow(team,draft.id,draft.revision);
      ids.push((await enqueueFlow({ ...team,flowId:draft.id,version:1,input:name,idempotencyKey:randomUUID() })).id);
    }
    try {
      await drain();
      const first = await inbox();
      expect(first.reviews).toHaveLength(30);
      expect(first.previous).toBeNull();
      expect(new Set(first.reviews.map(r => r.name))).toEqual(new Set(['门店复核','仓库复核']));
      const keys = (page: typeof first) => page.reviews.map(r => r.id + '/' + r.nodeId);
      const second = await inbox('mei','team',{ after:first.next! });
      expect(second.reviews).toHaveLength(2);
      expect(second.next).toBeNull();
      expect(new Set([...keys(first),...keys(second)]).size).toBe(32);
      expect(keys(await inbox('mei','team',{ before:second.previous! }))).toEqual(keys(first));
      await reviewNode(team,first.reviews[0].id,first.reviews[0].nodeId,true,'');
      expect(keys(await inbox('mei','team',{ after:first.next! }))).toEqual(keys(second));
      expect((await queue('mei','team',{ after:'invalid' })).status).toBe(400);
      expect((await queue('mei','team',{ after:first.next!,before:second.previous! })).status).toBe(400);
    } finally { for (const id of ids) await cancelRun(team,id); }
  });

  it('links each pending review to its own input and clears cancelled reviews', async () => {
    const root = { ...review('mei'),id:'a_root',name:'凭单复核' };
    const downstream = { ...review('',['stock']),id:'remote',name:'库存复核' };
    const trigger = await flow([root,connector,downstream,artifact(['a_root','remote'])]);
    const { id } = await enqueueFlow(trigger);
    const render = async (params: { workspace_id: string; view?: string; filter?: string; run_id?: string }) =>
      renderToStaticMarkup(await FlowsPage({ searchParams: Promise.resolve(params) }));
    const filters = { workspace_id: 'team', view: 'runs', filter: 'my-reviews' };
    let browser: import('playwright').Browser | undefined;
    try {
      vi.mocked(readConnection).mockResolvedValueOnce({ text:'门店盘点共 42 件' });
      await drain();
      const queueMarkup = await render(filters);
      const runMarkup = await render({ ...filters, run_id: id });
      for (const [node, material] of [['a_root', trigger.input], ['remote', '门店盘点共 42 件']]) {
        expect(queueMarkup).toContain('run_id=' + id + '#flow-node-' + node + '"');
        const article = runMarkup.split('id="flow-node-' + node + '"')[1]?.split('</article>')[0];
        expect(article).toContain(material);
        expect(article).toContain('审核通过');
      }
      if (process.env.SHOPGATE_FLOWS_TEST_UI !== '1') {
        await cancelRun(team, id);
        expect(await render(filters)).toContain('当前空间没有需要你审核的节点。');
        return;
      }
      const { chromium } = await import('playwright');
      browser = await chromium.launch({ executablePath: process.env.SHOPGATE_FLOWS_TEST_CHROMIUM, args: ['--disable-background-networking'] });
      const tab = await browser.newPage();
      tab.setDefaultTimeout(6000);
      // Render the actual workspace page for each local navigation; no external app, login cookie or provider is needed.
      await tab.route('**/*',async route => {
        const url = new URL(route.request().url());
        if (url.origin !== 'http://workbench.test' || url.pathname !== '/workbench/flows') return route.abort();
        const element = await FlowsPage({ searchParams:Promise.resolve(Object.fromEntries(url.searchParams)) });
        await route.fulfill({ contentType:'text/html; charset=utf-8',body:renderToStaticMarkup(element) });
      });
      await tab.goto('http://workbench.test/workbench/flows?workspace_id=team&run_id=' + id);
      const filter = tab.getByRole('group',{ name:'任务筛选' }).getByRole('link',{ name:'待我审核' });
      for (const [node,name,material] of [['a_root','凭单复核',trigger.input],['remote','库存复核','门店盘点共 42 件']]) {
        await filter.click();
        const list = tab.getByRole('region',{ name:'待我审核' });
        await list.getByRole('link').filter({ has: tab.getByText(name,{ exact:true }) }).click();
        await tab.waitForURL(url => url.hash === '#flow-node-' + node);
        const url = new URL(tab.url());
        expect(url.searchParams.get('workspace_id')).toBe('team');
        expect(url.searchParams.get('run_id')).toBe(id);
        expect(url.hash).toBe('#flow-node-' + node);
        const target = tab.locator('article:target');
        expect(await target.locator('details[open] pre').textContent()).toBe(material);
        expect(await target.getByRole('button',{ name:'审核通过' }).isVisible()).toBe(true);
        expect(await tab.getByRole('region',{ name:'流程顺序' }).isVisible()).toBe(true);
      }
      await cancelRun(team,id);
      await filter.click();
      expect(await tab.getByText('当前空间没有需要你审核的节点。').isVisible()).toBe(true);
    } finally {
      await cancelRun(team,id);
      await browser?.close();
    }
  },90000);

});
