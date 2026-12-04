// Run in the product checkout: node scripts/checks/workbench-acceptance/studio-exercise.mjs <fixture directory> [--resume]
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const [, , directory, flag] = process.argv;
assert(directory && (!flag || flag === '--resume'), '请指定本机隔离服务目录，可选 --resume。');
const file = name => path.join(directory, name);
const json = async name => JSON.parse(await readFile(file(name), 'utf8'));
const fixture = await json('fixture.json');
const origin = new URL(fixture.origin);
assert(origin.protocol === 'http:' && origin.hostname === '127.0.0.1' && origin.port && origin.origin === fixture.origin);
assert.equal((await json('ready.json')).origin, origin.origin);
const [owner] = fixture.users;
const workspace = 'account:' + owner.id;
const scoped = (pathname, params = {}) => origin.origin + pathname + '?' + new URLSearchParams({ workspace_id: workspace, ...params });
const evidenceFile = 'studio-evidence.json';
const evidence = flag === '--resume' ? await json(evidenceFile) : {
  startedAt: new Date().toISOString(), agentName: '门店双版复核-' + randomUUID().slice(0, 8), stages: {},
};
if (!flag) await writeFile(file(evidenceFile), JSON.stringify(evidence), { mode: 0o600, flag: 'wx' });
async function save() {
  await writeFile(file(evidenceFile + '.tmp'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
  await rename(file(evidenceFile + '.tmp'), file(evidenceFile));
}
const hash = data => createHash('sha256').update(data).digest('hex');
const prompts = ['依据周报核对库存。', '先核对库存，再给出周报摘要。'];
const questions = ['请复核本周门店库存。', '结合上一轮，给出库存摘要。'];
const answer = '门店周报已复核，库存摘要已生成。';
const model = 'local_qwen:qwen3.5-9b-q5km';
const samples = [
  { title: '库存摘要', instruction: '生成库存摘要。', context: '本周补货已入库。', checks: [{ kind: 'contains', value: '库存摘要' }] },
  { title: '缺货检查', instruction: '是否确认缺货？', context: '货架还有五件商品。', checks: [{ kind: 'equals', value: '已确认缺货' }] },
];
let stageName = '启动浏览器';
async function stage(name, run) {
  stageName = name;
  if (Object.hasOwn(evidence.stages, name)) return evidence.stages[name];
  console.log(name);
  evidence.currentStage = name;
  delete evidence.failure;
  await save();
  const result = await run();
  evidence.stages[name] = result;
  delete evidence.failure;
  await save();
  return result;
}
async function until(check, timeout = 180000) {
  const end = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(700);
  } while (Date.now() < end);
  throw Error('等待阶段完成超时');
}
const browser = await chromium.launch({ executablePath: fixture.chromium, args: ['--disable-background-networking'] });
try {
  const ctx = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
  await ctx.route('**/*', route => {
    const u = new URL(route.request().url());
    const wrongScope = u.pathname.startsWith('/api/workbench/') && (u.searchParams.has('workspace_id') || route.request().method() !== 'GET') && u.searchParams.get('workspace_id') !== workspace;
    return u.origin === origin.origin && !wrongScope ? route.continue() : route.abort();
  });
  const page = await ctx.newPage();
  ctx.setDefaultTimeout(45000);
  page.setDefaultTimeout(45000);
  page.on('pageerror', error => console.error('页面运行错误', error.name, error.message.slice(0,160)));
  page.on('response', response => {
    const u = new URL(response.url());
    const method = response.request().method();
    if (u.origin === origin.origin && u.pathname.startsWith('/api/workbench/') && ['PATCH', 'POST'].includes(method)) {
      console.log(stageName, method, response.status());
    }
  });
  const go = async (section, params) => {
    const response = await page.goto(scoped('/workbench/' + section, params), { waitUntil: 'load' });
    assert(response?.ok(), section + ' HTTP ' + response?.status());
    await page.getByRole('button', { name: /^打开账号菜单/ }).first().waitFor();
  };
  const api = async (pathname, params) => {
    const response = await ctx.request.get(scoped('/api/workbench/' + pathname, params), { maxRedirects: 0, timeout: 180000 });
    assert(response.ok(), '工作台读取返回 HTTP ' + response.status());
    return response.json();
  };
  const submit = async (button, matches, method = 'POST') => {
    const control = page.getByRole('button', { name: button, exact: true });
    if (await control.isDisabled()) console.log('等待操作按钮启用', button);
    await control.waitFor({ state: 'visible' });
    const form = control.locator('xpath=ancestor::form[1]');
    if (await form.count()) {
      const missing = await form.locator(':invalid').evaluateAll(elements => elements.map(el => el.labels?.[0]?.textContent?.trim().slice(0,16) || el.tagName));
      assert.equal(missing.length, 0, '表单校验未通过 ' + missing.join('、'));
    }
    const [response] = await Promise.all([
      page.waitForResponse(r => {
        const u = new URL(r.url());
        return r.request().method() === method && u.origin === origin.origin &&
          u.searchParams.get('workspace_id') === workspace && matches(u.pathname);
      }), control.click(),
    ]);
    assert(response.ok(), '工作台提交返回 HTTP ' + response.status());
    return response.json();
  };
  stageName = '登录个人空间';
  const login = await ctx.request.post(origin.origin + '/api/auth/sign-in/email', {
    data: { email: owner.email, password: owner.password, rememberMe: false },
    headers: { Origin: origin.origin }, maxRedirects: 0,
  });
  assert(login.ok(), '隔离登录 HTTP ' + login.status());
  if (!evidence.stages['发布第一版']) {
    await go('agents');
    await page.getByText('个人工作空间 · 智能体仅自己可见').waitFor();
  }
  const tokens = async () => Number((await page.locator('dt').filter({ hasText: '模型用量（词元）' }).locator('..').locator('dd').innerText()).replaceAll(',', ''));
  const initialTokens = await stage('个人空间初始词元', async () => { await go('activity'); return tokens(); });

  const first = await stage('发布第一版', async () => {
    const { releases } = await api('agents/releases');
    const existing = releases.find(r => r.name === evidence.agentName && r.version === 1);
    if (existing) {
      const saved = (await api('agents/' + existing.agentId + '/releases/1')).release;
      assert.equal(saved.definition.prompt, prompts[0]);
      return { id: existing.agentId, version: 1, sha256: hash(JSON.stringify(saved)) };
    }
    await go('agents');
    await page.getByRole('link', { name: '新建智能体' }).click();
    await page.waitForURL(url => url.searchParams.get('create') === '1');
    await page.getByRole('heading', { name: '新建智能体', exact: true }).waitFor();
    await page.getByRole('button', { name: /^打开账号菜单/ }).first().waitFor();
    await page.getByLabel('智能体名称').fill(evidence.agentName);
    await page.getByLabel('用途', { exact: true }).fill('核对门店库存周报');
    await page.getByLabel('系统提示词').fill(prompts[0]);
    await page.getByLabel('模型').selectOption(model);
    await page.getByLabel('最多运行轮数').selectOption('1');
    const { release } = await submit('保存并发布版本', p => /^\/api\/workbench\/agents\/[^/]+\/releases$/.test(p));
    assert.equal(release.version, 1);
    assert.equal(release.definition.prompt, prompts[0]);
    const saved = (await api('agents/' + release.agentId + '/releases/1')).release;
    assert.deepEqual(saved, release);
    return { id: release.agentId, version: release.version, sha256: hash(JSON.stringify(saved)) };
  });
  const agentId = first.id;
  const label = version => evidence.agentName + ' · v' + version;
  const releasePath = 'agents/' + agentId + '/releases/';
  if (!evidence.stages['提交双版本评测']) {
    const worker = await json('worker.json');
    assert.equal(worker.command, 'npm run worker:workbench');
    process.kill(worker.pid, 0);
  }
  const chatPage = id => api('chat', { chat_id: id });
  for (const [index, question] of questions.entries()) {
    const seq = index + 1;
    await stage('完成私聊第' + seq + '轮', async () => {
      let chatId = evidence.chatId;
      if (evidence.pendingTurn !== seq) {
        await go('chat', chatId ? { chat_id: chatId } : {});
        if (!chatId) await page.getByRole('combobox', { name: /智能体发布版本/ }).selectOption({ label: label(1) });
        const field = page.getByLabel(index ? '继续提问' : '你的问题');
        const send = page.getByRole('button', { name: '发送提问', exact: true });
        await until(async () => {
          await field.fill('');
          await field.fill(question);
          return send.isEnabled();
        }, 15000);
        evidence.pendingTurn = seq;
        await save();
        const result = await submit('发送提问', p => p === '/api/workbench/chat');
        assert(!chatId || chatId === result.chatId);
        evidence.chatId = chatId = result.chatId;
        await save();
      }
      // Reconcile an uncertain submit from history without ever resending it.
      if (!chatId) {
        chatId = await until(async () => (await api('chat')).rows.find(row => row.agentId === agentId)?.id);
        evidence.chatId = chatId;
        await save();
      }
      const turn = await until(async () => {
        const { chat, turns } = await chatPage(chatId);
        assert.equal(chat.agentId, agentId);
        assert.equal(chat.version, 1);
        const latest = turns.find(t => t.seq === seq);
        if (!latest || ['queued', 'running'].includes(latest.status)) return;
        assert.equal(latest.status, 'completed');
        assert.equal(latest.question, question);
        assert.equal(latest.answer, index ? '上一轮库存摘要已复核。' : answer);
        return latest;
      });
      await go('chat', { chat_id: chatId });
      await page.getByRole('listitem').filter({ hasText: question }).getByText(turn.answer, { exact: true }).waitFor();
      delete evidence.pendingTurn;
      return { seq, version: 1, answer: turn.answer };
    });
  }
  await stage('下载并核对私聊导出', async () => {
    await go('chat', { chat_id: evidence.chatId });
    await page.reload();
    const settled = await chatPage(evidence.chatId);
    assert.equal(settled.chat.turnCount, 2);
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: '导出对话' }).click()]);
    const stream = await download.createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const exported = JSON.parse(bytes.toString('utf8'));
    assert.deepEqual(exported, { conversation: settled.chat, turns: settled.turns });
    assert.deepEqual(exported.turns.map(t => t.question), questions);
    return { turns: exported.turns.length, bytes: bytes.length, sha256: hash(bytes) };
  });

  await stage('发布第二版并核对快照', async () => {
    const { releases } = await api(releasePath.slice(0, -1));
    let release;
    if (releases.some(r => r.version === 2)) {
      release = (await api(releasePath + '2')).release;
    } else {
      await go('agents', { agent_id: agentId });
      const prompt = page.getByLabel('系统提示词');
      if (await prompt.inputValue() !== prompts[1]) {
        await prompt.fill(prompts[1]);
        const { agent } = await submit('保存草稿', p => p === '/api/workbench/agents/' + agentId, 'PATCH');
        assert.equal(agent.definition.prompt, prompts[1]);
        await go('agents', { agent_id: agentId });
      }
      ({ release } = await submit('发布此草稿', p => p === '/api/workbench/' + releasePath.slice(0, -1)));
    }
    await go('agents', { agent_id: agentId, version: '2' });
    assert.equal(release.version, 2);
    assert.equal(release.definition.prompt, prompts[1]);
    assert.equal(hash(JSON.stringify((await api(releasePath + '1')).release)), first.sha256);
    await page.getByRole('button', { name: '比较版本' }).click();
    await page.getByRole('heading', { name: 'v1 → v2 的变更' }).waitFor();
    for (const prompt of prompts) await page.getByText(prompt, { exact: true }).waitFor();
    return { version: 2, sha256: hash(JSON.stringify(release)), verifiedFirstVersion: true };
  });

  const suiteName = '同组样本-' + evidence.agentName;
  const suiteId = await stage('保存同组评测样本', async () => {
    await go('evaluations', { view: 'new' });
    await page.getByLabel('评测集名称').fill(suiteName);
    await page.getByLabel('基准发布版本').selectOption({ label: label(1) });
    for (const [i, sample] of samples.entries()) {
      if (i) await page.getByRole('button', { name: /添加样本/ }).click();
      const group = page.getByRole('group', { name: '样本 ' + (i + 1), exact: true });
      await group.getByLabel('样本名称').fill(sample.title);
      await group.getByLabel('指令', { exact: true }).fill(sample.instruction);
      await group.getByLabel('输入材料').fill(sample.context);
      await group.getByRole('combobox').selectOption(sample.checks[0].kind);
      await group.getByLabel('检查 1 的期望文本').fill(sample.checks[0].value);
    }
    const { suite } = await submit('保存评测集', p => p === '/api/workbench/evaluations');
    assert.deepEqual(suite.definition.cases, samples);
    return suite.id;
  });

  const runs = 'evaluations/' + suiteId + '/runs';
  const runId = await stage('提交双版本评测', async () => {
    if (evidence.runPending) return until(async () => (await api(runs)).items[0]?.id);
    await go('evaluations', { suite_id: suiteId });
    await page.getByLabel('对照版本').selectOption({ label: label(2) });
    evidence.runPending = true;
    await save();
    const { run } = await submit('比较两个版本', p => p === '/api/workbench/' + runs);
    delete evidence.runPending;
    return run.id;
  });
  await stage('从历史打开持久化报告', async () => {
    const fetchReport = async () => (await api(runs + '/' + runId)).report;
    const report = await until(async () => {
      const r = await fetchReport();
      assert(r.cells.every(c => c.state !== 'error'), '评测执行失败');
      return r.cells.length === 4 && r.cells.every(c => c.state === 'scored') && r;
    });
    assert.deepEqual(report.snapshot.suite.cases, samples);
    assert.deepEqual(report.snapshot.releases.map(r => [r.agentId, r.version]), [[agentId, 1], [agentId, 2]]);
    assert.deepEqual(report.cells.map(c => [c.ordinal, c.score, c.checks, c.output]),
      [100, 100, 0, 0].map((score, i) => [i, score, [!!score], answer]));
    assert.deepEqual(report.differences, samples.map(() => ({ scoreDelta: 0, changedChecks: [], textDifference: null })));
    await go('evaluations', { suite_id: suiteId });
    await page.locator('a').filter({ hasText: '已处理 4/4' }).click();
    await page.waitForURL(url => url.searchParams.get('run_id') === runId);
    await page.reload();
    await page.getByRole('heading', { name: '运行报告 · ' + suiteName }).waitFor();
    for (const [i, sample] of samples.entries()) {
      const article = page.getByRole('article').filter({ hasText: sample.title }).filter({ has: page.getByRole('heading', { name: (i + 1) + '. ' + sample.title }) });
      await article.getByText(/对照得分变化 0 分/).waitFor();
      await article.getByText('查看本次输入与期望').click();
      await article.getByText(sample.context, { exact: true }).waitFor();
      for (const version of [1, 2]) await article.getByText('v' + version + ' · ' + (i ? 0 : 100) + ' 分', { exact: true }).waitFor();
    }
    assert.deepEqual(await fetchReport(), report);
    return { sha256: hash(JSON.stringify(report)), samples: samples.map(s => s.title), versions: [1, 2],
      scores: report.cells.map(c => c.score), differences: report.differences };
  });
  await stage('核对六次模型用量', async () => {
    await go('activity');
    const rows = await page.locator('tbody tr').filter({ has: page.getByRole('cell', { name: evidence.agentName, exact: true }) })
      .evaluateAll(elements => elements.map(row => Array.from(row.cells, td => td.textContent)));
    assert.equal(rows.length, 6);
    assert.deepEqual(rows.map(r => r[1]).sort(), ['v1', 'v1', 'v1', 'v1', 'v2', 'v2']);
    for (const row of rows) { assert.equal(row[2], '已完成'); assert.equal(row[4], '30'); }
    const total = await tokens();
    assert.equal(total - initialTokens, 180);
    return { operations: 6, perOperation: 30, version1: 120, version2: 60, added: total - initialTokens };
  });
  delete evidence.currentStage;
  evidence.passed = true;
  evidence.finishedAt = new Date().toISOString();
  await save();
  console.log('通过：两个不可变发布版本、两轮私聊、导出、同组评测报告和词元核对。');
} catch (error) {
  // Browser traces, page content and login errors can carry credentials or private scope IDs.
  const safeReason = error instanceof assert.AssertionError ? '断言失败' : error.name === 'TimeoutError' ? '浏览器等待超时' : '阶段未完成';
  const line = error.stack?.match(/studio-exercise\.mjs:(\d+):/);
  const status = error.message?.match(/HTTP (\d{3})/);
  evidence.failure = { stage: stageName, reason: safeReason, line: line && Number(line[1]), httpStatus: status && Number(status[1]) };
  await save();
  console.error(error.message.split('\n')[0].replace(/https?:\/\/[^ ]+/g, '[local]').slice(0,180));
  console.error(stageName, safeReason, line ? '脚本第 ' + line[1] + ' 行' : '', status?.[0] ?? '');
  process.exitCode = 1;
} finally { await browser.close(); }
