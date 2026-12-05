import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer as http } from 'node:http';
import { createServer } from 'node:net';
import { closeSync, existsSync, openSync } from 'node:fs';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Postgres from 'embedded-postgres';
import studioChecks from '../studio-browser-suite.js';

const app = process.cwd(), root = path.dirname(app);
assert.equal(path.basename(app), 'checkout');
assert(existsSync(path.join(root, 'snapshot.json')) && !existsSync('.git') && !existsSync('.env'));
assert(!process.env.DATABASE_URL);
const scripts = 'scripts/checks/workbench-acceptance/';
const keep = process.argv.includes('--keep'), serveOnly = process.argv.includes('--serve-only');
const token = () => randomBytes(24).toString('hex');
async function freePort() {
  const sock = createServer();
  await new Promise((resolve, reject) => sock.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = sock.address().port;
  await new Promise(resolve => sock.close(resolve));
  return port;
}
const ports = new Set();
async function distinctPort() {
  let port;
  do { port = await freePort(); } while (ports.has(port));
  ports.add(port); return port;
}
const webPort = Number(process.argv[2]) || await distinctPort();
ports.add(webPort);
const providerPort = await distinctPort(), pgPort = await distinctPort();
const origin = 'http://127.0.0.1:' + webPort;
const database = 'qa125_' + randomBytes(6).toString('hex');
const password = token();
const databaseUrl = 'postgresql://postgres:' + password + '@127.0.0.1:' + pgPort + '/' + database;
const workspace = 'store-' + randomUUID().slice(0, 8);
const users = ['owner', 'viewer'].map((role, i) => ({ id: randomUUID(), email: role + '@qa125.invalid',
  password: 'Qa1!' + token(), name: i ? '验收观察员' : '运营负责人', profile: i ? 'readonly-default' : 'member-default' }));
const fixture = { origin, workspace, users, databaseUrl, chromium: process.env.QA125_CHROMIUM, providerPort };
await writeFile(path.join(root, 'fixture.json'), JSON.stringify(fixture), { mode: 0o600 });
await writeFile(path.join(root, 'visual-login.json'), JSON.stringify({
  url: origin + '/login?next=' + encodeURIComponent('/workbench/automation?workspace_id=' + workspace),
  email: users[0].email, password: users[0].password, workspace,
}, null, 2), { mode: 0o600 });
const volume = path.join(root, 'store-files');
await mkdir(volume, { mode: 0o700 });
await writeFile(path.join(volume, '门店订单.csv'), '店铺,订单数\n上海,12\n杭州,25\n', { mode: 0o600 });
const reportDirectory = path.join(root, 'registered-reports');
await mkdir(reportDirectory, { mode: 0o700 });
const byStore = JSON.stringify({version:1,id:'store-orders',workspaceId:workspace,groupBy:['店铺'],sum:['订单数'],sort:{column:'订单数',direction:'desc'},limit:20});
await writeFile(path.join(reportDirectory,'store-orders.json'),byStore,{mode:0o600});
const environment = { id:'shop-files',label:'门店文件目录',kind:'local',workspaceIds:[workspace],readDirectory:volume,
  reportDirectory,reports:[{id:'store-orders',sha256:createHash('sha256').update(byStore).digest('hex')}] };
// A read-only daily-report source in the same isolated loopback fixture as the model.
const dailySource = { id: 'fixture-daily', label: '验收日报连接', workspaceIds: [workspace],
  adapter: 'data', method: 'temu_daily_report', endpointRef: 'SHOPGATE_WB_DEST_FIXTURE_DAILY' };
const env = { ...process.env, SHOPGATE_WORKBENCH_CONNECTIONS: JSON.stringify([dailySource]),
  SHOPGATE_WB_DEST_FIXTURE_DAILY: 'http://127.0.0.1:' + providerPort + '/temu-daily', SHOPGATE_WORKBENCH_RUNNERS: JSON.stringify([environment]), DATABASE_URL: databaseUrl, BETTER_AUTH_URL: origin, SHOPGATE_AUTH_MODE: 'local',
  SHOPGATE_AUTH_SECRET: token(), SHOPGATE_AUTH_TRUSTED_ORIGINS: origin, MODELPORT_API_KEY: 'fixture-' + token(),
  QA125_PROVIDER: 'http://127.0.0.1:' + providerPort, SHOPGATE_LLM_QUERY_REWRITE_ENABLED: '0' };
const runtime = { ...env, NODE_OPTIONS: '--require=' + JSON.stringify(path.resolve(scripts, 'guard.js')) };
const children = new Set();
function child(name, bin, args, environment = env) {
  const log = openSync(path.join(root, name + '.log'), 'a', 0o600);
  try {
    const p = spawn(bin, args, { env: environment, detached: true, stdio: ['ignore', log, log] });
    children.add(p);
    p.once('close', () => children.delete(p));
    return p;
  } finally { closeSync(log); }
}
async function command(name, bin, args, environment) {
  const p = child(name, bin, args, environment);
  await new Promise((resolve, reject) => {
    p.once('error', reject); p.once('exit', code => code === 0 ? resolve() : reject(Error(name + ' exited ' + code + '; see ' + root + '/' + name + '.log')));
  });
}
const cluster = new Postgres({ databaseDir: path.join(root, 'postgres'), password, port: pgPort, persistent: true,
  postgresFlags: ['-h', '127.0.0.1', '-k', path.join(root, 'scratch')], onLog: () => {} });
let modelCalls = 0;
const provider = http(async (req, res) => {
  const url = new URL(req.url, env.QA125_PROVIDER);
  if (req.method === 'GET' && url.pathname === '/temu-daily') {
    const dimensions = { store: '连接样本店', site: '美国站', day: '2026-11-29' };
    if (url.searchParams.get('q') !== JSON.stringify(dimensions)) { res.writeHead(422).end(); return; }
    const report = { ...dimensions, source: '店铺原始日报',
      products: [{ spu: 'QA-133', name: '来源核对商品', impressions: 80, clicks: 9, orders: 3, units: 4 }] };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: JSON.stringify(report) }));
    return;
  }
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer ' + env.MODELPORT_API_KEY) {
    res.writeHead(403).end(); return;
  }
  let body = ''; for await (const chunk of req) body += chunk;
  const parsed = JSON.parse(body);
  if (parsed.model !== 'local_qwen:qwen3.5-9b-q5km' || !parsed.stream) { res.writeHead(422).end(); return; }
  modelCalls++;
  await writeFile(path.join(root, 'model-calls.json'), JSON.stringify({ modelCalls, model: parsed.model }));
  // Both wire cases finish the choice before a separate choices: [] usage frame.
  const responseId = process.argv.includes('--omit-response-id') ? undefined : 'qa125-' + randomUUID();
  let content = '门店周报已复核，库存摘要已生成。';
  // The second answer depends on the actual prior turn delivered to the provider.
  const user = parsed.messages.findLast(message => message.role === 'user');
  if (typeof user?.content === 'string' && user.content.includes('结合上一轮，给出库存摘要。')) {
    const material = JSON.parse(user.content);
    const context = JSON.parse(material['本次材料']);
    const pair = context.messages;
    content = pair?.length === 2 && pair[0].role === 'user' && pair[0].content === '请复核本周门店库存。' &&
      pair[1].role === 'assistant' && pair[1].content === content ? '上一轮库存摘要已复核。' : '未找到上一轮材料。';
  }
  const chunks = [
    { choices: [{ index: 0, delta: { content }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } },
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(chunks.map(x => 'data: ' + JSON.stringify({ id: responseId, model: parsed.model, ...x }) + '\n\n').join('') + 'data: [DONE]\n\n');
});
let watcher, closing = false;
async function stop(code = 0) {
  if (closing) return; closing = true;
  clearInterval(watcher);
  const groups = [...children].map(p => p.pid).filter(Boolean);
  function signalGroup(pid, signal) {
    try { process.kill(-pid, signal); return true; }
    catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
  }
  for (const pid of groups) signalGroup(pid, 'SIGTERM');
  provider.close();
  await cluster.stop();
  // Next and npm can each leave a child alive briefly after the leader exits.
  const deadline = Date.now() + 5000;
  while (groups.some(pid => signalGroup(pid, 0)) && Date.now() < deadline) await delay(100);
  for (const pid of groups) signalGroup(pid, 'SIGKILL');
  process.exit(code);
}
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
try {
  await cluster.initialise(); await cluster.start(); await cluster.createDatabase(database);
  const pg = cluster.getPgClient(database, '127.0.0.1'); await pg.connect();
  try { assert.match((await pg.query('SHOW server_version')).rows[0].server_version, /^18\./); } finally { await pg.end(); }
  if (!serveOnly) {
    const reportPath = path.join(root, 'studio-preview-vitest.json');
    await command('studio-preview', process.execPath, [
      'node_modules/vitest/vitest.mjs', 'run', '--no-file-parallelism', studioChecks.studioBrowserSuite,
      '--reporter=default', '--reporter=json', '--outputFile=' + reportPath,
    ], { ...process.env, SHOPGATE_STUDIO_TEST_BROWSER: '1', SHOPGATE_STUDIO_TEST_CHROMIUM: fixture.chromium });
    studioChecks.verifyStudioBrowserSuite(JSON.parse(await readFile(reportPath, 'utf8')), app);
  }
  await command('generate', process.execPath, ['node_modules/prisma/build/index.js', 'generate']);
  await command('migrations', process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy']);
  await command('permissions', process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/auth/ensure-access-control.ts']);
  await command('seed', process.execPath, ['node_modules/tsx/dist/cli.mjs', scripts + 'seed.ts']);
  await new Promise((resolve, reject) => provider.once('error', reject).listen(providerPort, '127.0.0.1', resolve));
  const web = child('web', process.execPath, ['node_modules/next/dist/bin/next', 'dev', '-H', '127.0.0.1', '-p', String(webPort)], runtime);
  let ready = false;
  for (let i = 0; i < 90 && !ready; i++) {
    assert(web.exitCode === null && !web.signalCode, 'Isolated web process exited before readiness');
    if (!(await readFile(path.join(root, 'web.log'), 'utf8')).includes('Ready in')) { await delay(500); continue; }
    try { ready = (await fetch(origin + '/login', { signal: AbortSignal.timeout(10000) })).ok; } catch { /* starting */ }
    if (!ready) await delay(500);
  }
  assert(ready, 'Web login did not become ready');
  console.log('Ready for QA:', origin, 'Workspace:', workspace, 'Login:', root + '/visual-login.json');
  await writeFile(path.join(root, 'ready.json'), JSON.stringify({ origin, workspace }));
  let started = false;
  watcher = setInterval(async () => {
    if (started || !existsSync(path.join(root, 'start-worker'))) return;
    started = true;
    try {
      assert(JSON.parse(await readFile('package.json', 'utf8')).scripts['worker:workbench'], 'Normal worker entry is unavailable in this snapshot');
      const p = child('worker', 'npm', ['run', 'worker:workbench'], runtime);
      await writeFile(path.join(root, 'worker.json'), JSON.stringify({ command: 'npm run worker:workbench', pid: p.pid }));
    } catch (error) { console.error(error.message); started = false; }
  }, 400);
  if (!serveOnly) {
    await command('acceptance', process.execPath, [scripts + 'exercise.mjs', root], env);
    console.log('PASS:', path.join(root, 'evidence.json'));
  }
  if (!keep) await stop();
} catch (error) {
  console.error(error.message);
  if (!keep) await stop(1);
  else { process.exitCode = 1; console.error('Inspection retained:', root); }
}
