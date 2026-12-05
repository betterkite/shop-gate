import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GET as listBindings } from '@/app/api/workbench/flows/bindings/route';
import { GET as getPublished, POST as publish } from '@/app/api/workbench/flows/[flowId]/versions/route';
import { POST as newFlow } from '@/app/api/workbench/flows/route';
import { PI_AGENT_MODEL_DEFINITIONS } from '@/lib/constants/models';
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
import { type listPendingReviews, getRun, publishFlow, rerunFlow, saveFlow } from '@/lib/workbench/flows/store';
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
const agent = (dependsOn: string[] = []): FlowNode => ({
  id: 'analyst', name: '分析', kind: 'agent', agentId: 'stock-agent', version: 3, instruction: '整理库存', role: '运营', dependsOn,
});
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
