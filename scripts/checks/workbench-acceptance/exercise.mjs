import { exerciseAppStudio } from './studio-parity-exercise.mjs';
import { exerciseMarketplace } from './parity-exercise.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import pg from 'pg';
import { checkNavigation } from './navigation.mjs';

const root = await realpath(process.argv[2]);
const f = JSON.parse(await readFile(path.join(root, 'fixture.json'), 'utf8'));
const database = new URL(f.databaseUrl);
assert.match(database.pathname, /^\/qa125_[a-f0-9]+$/);
assert.equal(database.hostname, '127.0.0.1');
assert.equal(new URL(f.origin).hostname, '127.0.0.1');
const db = new pg.Client({ connectionString: f.databaseUrl });
await db.connect();
const query = async (sql, params) => (await db.query(sql, params)).rows;
const one = async (sql, params) => {
  const rows = await query(sql, params); assert.equal(rows.length, 1, 'Expected one scoped record'); return rows[0];
};
const evidencePath = path.join(root, 'evidence.json');
const resume = process.argv.includes('--resume');
assert(resume || !existsSync(evidencePath), 'Use a fresh directory for a repeat run, or --resume this interrupted attempt');
const e = resume && existsSync(evidencePath) ? JSON.parse(await readFile(evidencePath, 'utf8'))
  : { workspace: f.workspace, origin: f.origin, stages: {}, startedAt: new Date().toISOString() };
assert(!e.passed, 'This evidence already describes a completed run');
const ws = f.workspace, [owner, viewer] = f.users;
const save = () => writeFile(evidencePath, JSON.stringify(e, null, 2), { mode: 0o600 });
async function stage(name, work) {
  if (e.stages[name]) return e.stages[name];
  console.log('Running:', name);
  const result = await work();
  e.stages[name] = result; delete e.failure; await save(); return result;
}
const url = (section, params = {}) => f.origin + '/workbench/' + section + '?' + new URLSearchParams({ workspace_id: ws, ...params });
async function until(label, read, timeout = 90000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await read(); if (result) return result; await delay(400); }
  throw Error('Timed out: ' + label);
}
const browser = await chromium.launch({ executablePath: f.chromium, headless: true, args: ['--disable-background-networking'] });
async function login(person) {
  const context = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 1000 } });
  await context.route('**/*', route => new URL(route.request().url()).origin === f.origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(45000);
  page.setDefaultNavigationTimeout(120000);
  await page.goto(f.origin + '/login?next=' + encodeURIComponent('/workbench/agents?workspace_id=' + ws));
  await page.getByLabel('账号或邮箱').fill(person.email);
  await page.getByLabel('密码', { exact: true }).fill(person.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL(url('agents'));
  return page;
}
async function mutation(page, click, matches) {
  const [response] = await Promise.all([page.waitForResponse(r => r.request().method() === 'POST' && matches(new URL(r.url()).pathname)), click()]);
  assert(response.ok(), 'Mutation failed ' + response.status() + ' ' + new URL(response.url()).pathname + ' ' + (await response.text()).slice(0, 300));
  return response.json();
}
const countInbox = async () => Number((await one(`SELECT count(*) AS n FROM workbench_connection_operations
  WHERE workspace_id=$1 AND inbox_text IS NOT NULL`, [ws])).n);
let page;
try {
  page = await login(owner);
  await stage('assignViewerInBrowser', async () => {
    assert.equal((await query('SELECT id FROM project_memberships WHERE project_id=$1 AND user_id=$2', [ws, viewer.id])).length, 0);
    await page.goto(f.origin + '/workbench?' + new URLSearchParams({ workspace_id: ws }));
    await page.getByLabel('成员账号邮箱').fill(viewer.email);
    await page.getByLabel('成员权限').selectOption('viewer');
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'PUT' && new URL(r.url()).pathname === '/api/projects/' + ws + '/members'),
      page.getByRole('button', { name: '保存成员' }).click(),
    ]);
    assert.equal(response.status(), 200, 'Owner saves viewer membership by email');
    const member = await one('SELECT role FROM project_memberships WHERE project_id=$1 AND user_id=$2', [ws, viewer.id]);
    assert.equal(member.role, 'viewer');
    await page.reload();
    await page.getByRole('region', { name: '项目成员' }).getByText(new RegExp(viewer.name)).waitFor();
    return { method: 'PUT', status: response.status(), role: member.role, userId: viewer.id };
  });
  const bound = await stage('bindConnectors', async () => {
    await page.goto(url('connections'));
    const bind = async name => {
      const row = page.getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });
      const reply = await mutation(page, () => row.getByRole('button', { name: '绑定', exact: true }).click(),
        p => p === '/api/workbench/connections');
      await row.getByRole('button', { name: '查看绑定' }).waitFor();
      return reply.data.id;
    };
    return { inbox: await bind('工作区收件箱'), search: await bind('收件箱检索'), environment: await bind('门店文件目录') };
  });
  const agent = await stage('publishAgent', async () => {
    await page.goto(url('agents'));
    await page.getByRole('link', { name: '新建智能体' }).click();
    await page.getByLabel('智能体名称').fill('库存摘要助手');
    await page.getByLabel('用途', { exact: true }).fill('为门店运营人员整理库存周报。');
    await page.getByLabel('系统提示词').fill('根据当前工作空间的材料编写简短中文摘要。');
    const released = await mutation(page, () => page.getByRole('button', { name: '保存并发布版本' }).click(), p => p.endsWith('/releases'));
    await page.waitForURL(u => u.pathname === '/workbench/agents' && u.searchParams.get('version') === '1');
    const id = new URL(page.url()).searchParams.get('agent_id');
    assert.equal(released.release.version, 1);
    await one('SELECT 1 FROM workbench_agent_releases WHERE workspace_id=$1 AND agent_id=$2 AND version=1 AND published_by=$3', [ws, id, owner.id]);
    return { id, version: 1 };
  });
  const flow = await stage('publishFlow', async () => {
    await page.goto(url('flows', { view: 'new' }));
    await page.getByLabel('流程名称').fill('库存整理与人工复核');
    const add = async kind => {
      await page.getByLabel('新增节点类型').selectOption(kind);
      await page.getByRole('button', { name: '添加节点' }).click();
    };
    await add('connector');
    await page.getByLabel('只读连接').selectOption({ label: '收件箱检索' });
    await add('agent');
    await page.getByLabel('智能体发布版本').selectOption({ label: '库存摘要助手 · v1' });
    await page.getByLabel('执行指令', { exact: true }).fill('根据检索结果整理库存摘要。');
    const node = name => page.locator('details').filter({ has: page.locator('summary').filter({ hasText: name }) });
    await node('智能体执行').getByRole('checkbox', { name: '连接读取', exact: true }).check();
    await node('材料复核').getByRole('checkbox', { name: '智能体执行', exact: true }).check();
    await page.getByLabel('指定审批成员', { exact: false }).fill(owner.id);
    const saved = await mutation(page, () => page.getByRole('button', { name: '保存草稿' }).click(), p => p === '/api/workbench/flows');
    await page.waitForURL(u => u.searchParams.get('flow_id') === saved.id);
    const published = await mutation(page, () => page.getByRole('button', { name: '发布版本', exact: true }).click(), p => p.endsWith('/versions'));
    assert.equal(published.version, 1);
    const { nodes } = await one('SELECT nodes FROM workbench_flow_versions WHERE workspace_id=$1 AND flow_id=$2 AND version=$3', [ws, saved.id, 1]);
    assert.deepEqual(nodes.map(n => n.kind), ['connector', 'agent', 'review', 'artifact']);
    assert.equal(nodes[0].connectionId, bound.search); assert.equal(nodes[1].agentId, agent.id); assert.equal(nodes[1].version, 1);
    assert.equal(nodes[2].assignee, owner.id);
    return { id: saved.id, version: 1, reviewNode: nodes[2].id };
  });
  const plan = await stage('scheduleByBrowser', async () => {
    await page.goto(url('automation', { view: 'new' }));
    await page.getByLabel('计划名称').fill('门店库存定时交付');
    await page.getByLabel('已发布工作流').selectOption({ label: '库存整理与人工复核 · v1' });
    await page.getByLabel('运行输入').fill('查询本周库存记录');
    await page.getByLabel('完成后投递至').selectOption({ label: '工作区收件箱' });
    await page.getByLabel('每隔多少分钟').fill('1');
    const { plan } = await mutation(page, () => page.getByRole('button', { name: '启用计划' }).click(), p => p === '/api/workbench/automation');
    await page.waitForURL(u => u.searchParams.get('plan_id') === plan.id);
    await page.reload();
    await page.getByRole('heading', { name: '门店库存定时交付' }).waitFor();
    const stored = await one('SELECT * FROM workbench_automation_plans WHERE workspace_id=$1 AND id=$2 AND actor_id=$3', [ws, plan.id, owner.id]);
    assert.equal(stored.connection_id, bound.inbox); assert.equal(stored.flow_id, flow.id); assert.equal(stored.version, flow.version);
    assert.equal(stored.schedule.minutes, 1); assert(stored.next_at.getTime() > Date.now());
    return { id: plan.id, due: stored.next_at.toISOString() };
  });
  await stage('durableTrigger', async () => {
    await page.goto(url('automation', { plan_id: plan.id }));
    const sleep = Date.parse(plan.due) - Date.now() + 800;
    if (sleep > 0) await delay(sleep);
    assert.equal((await query('SELECT id FROM workbench_automation_runs WHERE workspace_id=$1 AND plan_id=$2', [ws, plan.id])).length, 0);
    assert.equal(await countInbox(), 0);
    await writeFile(path.join(root, 'start-worker'), '', { flag: 'wx' });
    const scheduled = await until('overdue scheduled run', async () => (await query('SELECT * FROM workbench_automation_runs WHERE workspace_id=$1 AND plan_id=$2', [ws, plan.id]))[0]);
    assert.equal(scheduled.trigger, 'schedule'); assert.equal(scheduled.scheduled_at.toISOString(), plan.due);
    await mutation(page, () => page.getByRole('button', { name: '暂停计划' }).click(), p => p.endsWith(plan.id));
    await page.getByText('计划已暂停', { exact: true }).waitFor();
    return { id: scheduled.id, due: plan.due, claimedAt: scheduled.created_at.toISOString(), worker: JSON.parse(await readFile(path.join(root, 'worker.json'), 'utf8')).command };
  });
  const run = await stage('awaitHuman', async () => {
    const row = await until('workflow waiting for human approval', async () => {
      const r = (await query('SELECT id,status,progress FROM workbench_flow_runs WHERE workspace_id=$1 AND flow_id=$2', [ws, flow.id]))[0];
      if (r?.status === 'failed') throw Error('Flow failed: ' + JSON.stringify(r.progress));
      return r?.status === 'waiting' ? r : null;
    });
    assert.equal(row.progress.find(n => n.id === flow.reviewNode).status, 'waiting');
    assert.equal(await countInbox(), 0);
    return { id: row.id, inboxBeforeApproval: 0 };
  });
  await stage('refuseUnauthorized', async () => {
    const observer = await login(viewer);
    const api = (section, tail) => f.origin + '/api/workbench/' + section + tail + '?' + new URLSearchParams({ workspace_id: ws });
    await observer.goto(url('flows', { run_id: run.id }));
    await observer.getByRole('heading', { name: '节点进度' }).waitFor();
    assert.equal(await observer.getByRole('button', { name: '审核通过' }).count(), 0);
    const nav = observer.getByRole('navigation', { name: 'Agent 工作台导航' });
    await nav.getByRole('link', { name: '助手对话', exact: true }).waitFor();
    for (const name of ['模型连接', '空间预算与用量']) {
      assert.equal(await nav.getByRole('link', { name, exact: true }).count(), 0);
    }
    for (const section of ['model-connections', 'governance']) {
      const direct = await observer.request.get(api(section, ''));
      assert.equal(direct.status(), 403, 'A direct request to the management endpoint must still be denied');
    }

    const personalNavigation = await page.request.get(f.origin + '/api/workbench/navigation');
    assert.equal(personalNavigation.status(), 200);
    assert((await personalNavigation.json()).paths.includes('/workbench/governance'));
    const unavailable = await observer.request.get(f.origin + '/api/workbench/navigation?workspace_id=missing-team');
    assert.equal(unavailable.status(), 404);
    const denied = {};
    for (const [label, target, data] of [
      ['approve', api('flows', '/runs/' + run.id + '/actions'), { action: 'approve', nodeId: flow.reviewNode }],
      ['deliver', api('connections', '/' + bound.inbox + '/deliver'), { text: '只读成员验收', operation_id: randomUUID() }],
      ['publish', api('flows', '/' + flow.id + '/versions'), { revision: 2 }],
    ]) {
      const refusal = await observer.evaluate(async ({ target, data }) => {
        const res = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
        const body = await res.json(); return { status: res.status, message: body.message };
      }, { target, data });
      assert.equal(refusal.status, 403, label + ' must be refused');
      assert.match(refusal.message, /权限/, label + ' must be denied by authorization');
      denied[label] = refusal.status;
    }
    const personal = await observer.request.get(f.origin + '/api/workbench/automation?' + new URLSearchParams({ workspace_id: 'account:' + owner.id }));
    assert.equal(personal.status(), 404); denied.foreignPersonalWorkspace = personal.status();
    assert.equal(await countInbox(), 0);
    assert.equal((await one('SELECT status FROM workbench_flow_runs WHERE workspace_id=$1 AND id=$2', [ws, run.id])).status, 'waiting');
    assert.equal((await one('SELECT count(*)::int AS n FROM workbench_flow_versions WHERE workspace_id=$1 AND flow_id=$2', [ws, flow.id])).n, 1);
    return denied;
  });
  await stage('approveInBrowser', async () => {
    await page.goto(url('flows', { run_id: run.id }));
    await page.reload();
    await page.getByLabel('审核意见（选填）').fill('已核对库存摘要，批准内部交付。');
    await mutation(page, () => page.getByRole('button', { name: '审核通过' }).click(), p => p.endsWith('/actions'));
    return { actor: owner.id, run: run.id };
  });
  await stage('verifyReceiptAfterReload', async () => {
    const a = await until('automatic delivery receipt', async () => {
      const a = await one('SELECT * FROM workbench_automation_runs WHERE workspace_id=$1 AND id=$2', [ws, e.stages.durableTrigger.id]);
      if (['failed', 'delivery_failed', 'delivery_unknown'].includes(a.status)) throw Error('Delivery failed: ' + JSON.stringify(a.events));
      return a.status === 'completed' ? a : null;
    });
    assert.equal(a.flow_run_id, run.id); assert.equal(a.output, '门店周报已复核，库存摘要已生成。');
    const [receipt] = await query(`SELECT id, inbox_text FROM workbench_connection_operations WHERE workspace_id=$1
      AND connection_id=$2 AND kind='deliver' AND actor_id=$3 AND status='succeeded'`, [ws, bound.inbox, owner.id]);
    assert.deepEqual(a.receipt, { id: receipt.id }); assert.equal(receipt.inbox_text, a.output);
    assert.equal((await one(`SELECT count(*)::int n FROM workbench_agent_operations WHERE workspace_id=$1 AND agent_id=$2
      AND version=1 AND state='complete' AND tokens=30`, [ws, agent.id])).n, 1);
    assert.equal((await one(`SELECT count(*)::int n FROM workbench_connection_operations WHERE workspace_id=$1
      AND connection_id=$2 AND kind='read' AND status='succeeded'`, [ws, bound.search])).n, 1);
    await one(`SELECT id FROM workbench_flow_events WHERE workspace_id=$1 AND run_id=$2 AND node_id=$3
      AND actor_id=$4 AND detail LIKE '审核通过%'`, [ws, run.id, flow.reviewNode, owner.id]);
    await page.goto(url('automation', { plan_id: plan.id })); await page.reload();
    await page.getByText(receipt.id, { exact: true }).waitFor();
    await page.screenshot({ path: path.join(root, 'plan-receipt.png'), fullPage: true });
    await page.goto(url('connections')); await page.reload();
    await page.getByRole('link', { name: '内部收件箱', exact: true }).click();
    await page.getByText(a.output, { exact: true }).waitFor();
    await page.screenshot({ path: path.join(root, 'inbox.png'), fullPage: true });
    assert.equal(await countInbox(), 1);
    const ops = await query("SELECT kind,status FROM workbench_connection_operations WHERE workspace_id=$1 AND kind='deliver'", [ws]);
    assert.deepEqual(ops, [{ kind: 'deliver', status: 'succeeded' }]);
    const runs = await query('SELECT id FROM workbench_automation_runs WHERE workspace_id=$1 AND plan_id=$2', [ws, plan.id]);
    assert.deepEqual(runs, [{ id: a.id }]);
    await one('SELECT id FROM workbench_automation_plans WHERE workspace_id=$1 AND id=$2 AND next_at IS NULL', [ws, plan.id]);
    const provider = JSON.parse(await readFile(path.join(root, 'model-calls.json'), 'utf8'));
    assert.equal(provider.modelCalls, 1);
    return { receipt: receipt.id, flowRun: run.id, scheduledRun: a.id, inboxMessages: 1, agentTokens: 30, provider };
  });
  let chatError;
  await stage('chatViaLoopback', async () => {
    if (!e.chatRequest) {
      await page.goto(url('chat'));
      await page.getByLabel('智能体发布版本').selectOption({ label: '库存摘要助手 · v1' });
      await page.getByLabel('你的问题').fill('请整理本周库存摘要。');
      const before = JSON.parse(await readFile(path.join(root, 'model-calls.json'), 'utf8')).modelCalls;
      const started = await mutation(page, () => page.getByRole('button', { name: '发送提问' }).click(), p => p === '/api/workbench/chat');
      e.chatRequest = { chatId: started.chatId, fixtureCallsBefore: before };
      await save();
      await page.waitForURL(u => u.searchParams.get('chat_id') === started.chatId);
    } else {
      await page.goto(url('chat', { chat_id: e.chatRequest.chatId }));
    }
    const { chatId, fixtureCallsBefore } = e.chatRequest;
    const turn = await until('chat worker result', async () => {
      const row = await one('SELECT id,status,answer,error FROM workbench_chat_turns WHERE workspace_id=$1 AND actor_id=$2 AND chat_id=$3', [ws, owner.id, chatId]);
      if (row.status === 'failed') throw Error(row.error);
      return row.status === 'completed' ? row : null;
    });
    await page.reload();
    await page.getByText(turn.answer, { exact: true }).waitFor();
    const calls = JSON.parse(await readFile(path.join(root, 'model-calls.json'), 'utf8'));
    assert.equal(turn.answer, '门店周报已复核，库存摘要已生成。');
    await one(`SELECT id FROM workbench_agent_operations WHERE workspace_id=$1 AND operation_id=$2
      AND actor_id=$3 AND agent_id=$4 AND version=$5 AND state='complete' AND tokens=30 AND result_text=$6`,
    [ws, 'chat:' + turn.id, owner.id, agent.id, agent.version, turn.answer]);
    // A retained site can also serve other inspectors while a run is resumed.
    assert(calls.modelCalls >= fixtureCallsBefore + 1);
    if (!resume) assert.equal(calls.modelCalls, 2);
    assert.equal(await countInbox(), 1);
    const lanes = await query('SELECT lane FROM workbench_worker_health ORDER BY lane');
    assert.deepEqual(lanes.map(x => x.lane), ['automation', 'chat', 'environments', 'evaluations', 'flows', 'hooks', 'images', 'inbound', 'knowledge', 'retention']);
    return { chat: chatId, turn: turn.id, agentTokens: 30, fixtureCallsBefore, modelCalls: calls.modelCalls, lanes: lanes.map(x => x.lane) };
  }).catch(error => { chatError = error; });
  await stage('mountedFiles', async () => {
    await page.goto(url('environments'));
    await page.getByRole('button',{name:'查看文件',exact:true}).click();
    const row=page.getByRole('listitem').filter({hasText:'门店订单.csv'});
    await row.getByRole('button',{name:'查看内容'}).click();
    await page.locator('pre').filter({hasText:'上海,12'}).waitFor();
    const response=await mutation(page,()=>row.getByRole('button',{name:'核对列统计'}).click(),p=>p==='/api/workbench/environments');
    assert.equal(response.result.rows,2);
    assert.deepEqual(response.result.columns[1],{name:'订单数',filled:2,empty:0,numbers:2,min:12,max:25});
    await page.getByRole('cell',{name:'25',exact:true}).waitFor();
    assert.match(response.receipt,/^[a-f0-9-]{36}$/);
    const snapshot=await mutation(page,()=>page.getByRole('button',{name:'核对文件版本',exact:true}).click(),p=>p==='/api/workbench/environments');
    const report=await mutation(page,()=>page.getByRole('button',{name:'生成汇总报表',exact:true}).click(),p=>p==='/api/workbench/environments');
    assert.equal(report.result.sourceSha256,snapshot.result.sourceSha256);
    assert.deepEqual(report.result.rows,[['杭州',25],['上海',12]]);
    await page.getByRole('row').filter({has:page.getByRole('cell',{name:'杭州',exact:true})}).waitFor();
    return {files:1,rows:2,minimum:12,maximum:25,reportRows:report.result.rows.length};

  });
  await stage('marketplaceReport', async () => {
    const reader = await login(viewer);
    try { return await exerciseMarketplace(page, f.origin, ws, root, 'account:' + owner.id, reader); }
    finally { await reader.context().close(); }
  });
  await stage('appStudio', () => exerciseAppStudio(page, f.origin, ws, root));
  let navigationError;
  await stage('workspaceSettingsAndNodeHistory', async () => {
    await page.goto(url('flows', { run_id: run.id }));
    await page.getByRole('link', { name: '查看节点子会话' }).first().click();
    await page.getByRole('heading', { name: /节点子会话/ }).waitFor();
    await page.getByRole('heading', { name: '模型与工具回执' }).first().waitFor();

    await page.goto(url('model-connections'));
    const compression = page.getByLabel('上下文压缩策略');
    await compression.selectOption('early');
    await page.getByRole('button', { name: '保存默认配置' }).click();
    await page.getByText('默认配置已保存。', { exact: true }).waitFor();
    await page.reload();
    assert.equal(await compression.inputValue(), 'early');

    await page.goto(url('environments'));
    await page.getByRole('heading', { name: '最近运行实例' }).waitFor();
    await page.goto(url('connections/rules'));
    await page.getByRole('heading', { name: '助手经营工具权限' }).waitFor();
    await page.goto(url('governance'));
    await page.getByRole('heading', { name: '人工核销记录' }).waitFor();
    const sessionPath = '**/api/auth/get-session*';
    await page.route(sessionPath, route => route.fulfill({ status: 429, contentType: 'application/json',
      body: JSON.stringify({ code: 'RATE_LIMITED', message: 'Try again later' }) }));
    try {
      await Promise.all([page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/get-session'
        && response.status() === 429), page.reload()]);
      await page.getByRole('navigation', { name: 'Agent 工作台导航' }).getByRole('link', { name: '助手对话' }).click();
      await page.waitForURL(url('chat'));
      assert.equal(new URL(page.url()).searchParams.get('workspace_id'), ws);
    } finally { await page.unroute(sessionPath); }
    return { compression: 'early', nodeReceipts: true, environmentHistory: true, connectorRules: true,
      billingHistory: true, sessionRateLimitRetainsRoute: true };
  });
  try { await stage('responsiveNavigation', () => checkNavigation(page, f.origin, ws, root)); }
  catch (error) { navigationError = error; }
  if (chatError || navigationError) throw new Error([chatError, navigationError].filter(Boolean).map(err => err.message).join(' / '));
  e.passed = true; e.finishedAt = new Date().toISOString(); await save();
  console.log('PASS:', evidencePath);
} catch (error) {
  e.failure = { message: error.message, at: new Date().toISOString(), page: page?.url() };
  await save(); if (page) await page.screenshot({ path: path.join(root, 'failure.png') }).catch(() => {});
  throw error;
} finally { await browser.close(); await db.end(); }
