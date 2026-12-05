// node scripts/checks/workbench-acceptance/resources-exercise.mjs <running disposable QA directory>
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import pg from 'pg';

const root = await realpath(process.argv[2]);
assert.match(path.basename(root), /^shop-gate-125-[\w-]+$/);
assert([await realpath(tmpdir()), await realpath('/tmp').catch(() => null)].includes(path.dirname(root)));
const app = path.join(root, 'checkout');
assert.equal(await realpath(app), app);
assert(!existsSync(path.join(app, '.git')) && !existsSync(path.join(app, '.env')));
const json = async file => JSON.parse(await readFile(path.join(root, file), 'utf8'));
const ready = await json('ready.json'), f = await json('fixture.json'), snapshot = await json('snapshot.json');
const { origin } = ready, database = new URL(f.databaseUrl);
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
assert.equal(f.origin, origin);
assert.equal(f.workspace, ready.workspace);
assert.match(database.href, /^postgresql:\/\//);
assert.equal(database.hostname, '127.0.0.1');
assert.match(database.pathname, /^\/qa125_[a-f0-9]+$/);
assert(!database.search && !database.hash);
const [owner, viewer] = f.users;
assert.equal(owner.profile, 'member-default');
assert.equal(viewer.profile, 'readonly-default');
assert.notEqual(owner.id, viewer.id);
const previewOnly = process.argv[3] === '--preview-only';
const retry = process.argv[3] === '--retry-preview';
assert(retry ? process.argv.length === 5 : process.argv.length === (previewOnly ? 4 : 3));
const run = retry ? process.argv[4] : randomUUID();
assert.match(run, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
const project = 'resources-' + run, personal = 'account:' + owner.id;
assert.notEqual(project, f.workspace);
const name = '成果验收 ' + run.slice(0, 8);
const originalFile = 'resources-' + run + '-evidence.json';
const evidenceFile = path.join(root, retry ? 'resources-' + run + '-preview-' + randomUUID().slice(0, 8) + '.json' : originalFile);
const evidence = { run, project, snapshot: snapshot.sourceSha256, started: new Date().toISOString(), checks: {} };
const digest = data => createHash('sha256').update(data).digest('hex');
const sha = data => 'sha256:' + digest(data);
const url = (route, ws, more = {}) => origin + route + '?' + new URLSearchParams({ workspace_id: ws, ...more });
const studio = (ws, more = {}) => url('/workbench/projects', ws, more);
const library = ws => url('/workbench/library', ws);
const api = '/api/workbench/library', handoffs = '/api/workbench/projects/handoffs';
const db = new pg.Client({ connectionString: f.databaseUrl });
let receipt = 'receipt_' + randomUUID();
const requestId = randomUUID(), generationId = randomUUID();
const heading = '静态验收成果 ' + run;
const html = '<!doctype html><html lang="zh-CN"><body><h1>' + heading + '</h1><p>归档只读样本</p></body></html>';
const artifactPath = 'data_file/final/resources.html';
const projectDir = path.join(app, 'data/projects', project), file = path.join(projectDir, artifactPath);
const unexpectedWrites = [];
let browser;

// Older acceptance snapshots omit the release catalog required by the normal library page.
// Restore only its packaged public data from the recorded local Git revision.
async function prepareCatalog() {
  const revision = snapshot.revision;
  assert.match(revision, /^[a-f0-9]{40}$/);
  const manifests = ['skills.registry.json', 'skills.changelog.json', 'skills.lock.json',
    'skills/commerce-metrics/assets/ledger-methods.json'].map(name => '.pi/' + name);
  const files = execFileSync('git', ['ls-tree', '-r', '--name-only', revision, '--',
    ...manifests, '.pi/skill-packages/versions'], { encoding: 'utf8' }).trim().split('\n');
  assert(manifests.every(file => files.includes(file)));
  for (const file of files) {
    if (!manifests.includes(file) && !/^\.pi\/skill-packages\/versions\/[a-z0-9-]+\/\d+\.\d+\.\d+\.tgz$/.test(file)) continue;
    const dest = path.join(app, file);
    if (existsSync(dest)) continue;
    await mkdir(path.dirname(dest), { recursive: true });
    assert.equal(await realpath(path.dirname(dest)), path.dirname(dest));
    const data = execFileSync('git', ['cat-file', 'blob', revision + ':' + file]);
    await writeFile(dest, data, { flag: 'wx', mode: 0o600 });
  }
}

async function seed() {
  await db.connect();
  const { rows: [identity] } = await db.query("SELECT current_database() db,current_setting('data_directory') dir");
  assert.equal(identity.db, database.pathname.slice(1));
  assert.equal(await realpath(identity.dir), path.join(root, 'postgres'));
  assert.equal((await db.query('SELECT id FROM projects WHERE id=$1 AND owner_id=$2', [ready.workspace, owner.id])).rowCount, 1);
  await prepareCatalog();
  evidence.projectPreviewSources = {};
  for (const sourcePath of ['lib/workbench/projects/preview.ts', 'lib/workbench/projects/results.ts',
    'app/api/workbench/projects/preview/route.ts', 'app/workbench/projects/actions.tsx']) {
    evidence.projectPreviewSources[sourcePath] = digest(await readFile(path.join(app, 'src', sourcePath)));
  }
  if (retry) {
    const earlier = await json(originalFile);
    assert(earlier.run === run && earlier.project === project && earlier.snapshot === snapshot.sourceSha256);
    for (const key of ['personalKnowledge', 'projectDocument', 'projectHandoff']) {
      assert.equal(earlier.checks[key]?.passed, true);
      evidence.checks[key] = earlier.checks[key];
    }
    evidence.earlierBrowserEvidence = originalFile;
    const { rows } = await db.query(`SELECT m.accepted_receipt_id FROM projects p
      JOIN project_memberships v ON v.project_id=p.id AND v.user_id=$3 AND v.role='viewer'
      JOIN agent_missions m ON m.project_id=p.id AND m.status='completed'
      WHERE p.id=$1 AND p.owner_id=$2 AND p.name=$4 AND p.repo_path=$5 AND p.preview_url IS NULL AND p.preview_port IS NULL`,
      [project, owner.id, viewer.id, name, projectDir]);
    assert.equal(rows.length, 1);
    receipt = rows[0].accepted_receipt_id;
    assert.equal(await realpath(file), file);
    assert.equal(await readFile(file, 'utf8'), html);
    return;
  }
  // A completed receipt is an input fixture. No generation job, preview process or delivery is created.
  const missionId = randomUUID();
  const provenance = value => sha(JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item));
  const items = [{ path: artifactPath, role: 'subject', bytes: Buffer.byteLength(html), sha256: sha(html) }];
  const manifest = provenance(items), specHash = provenance({});
  const payload = { schemaVersion: 1, missionId, generationId, projectId: project, requestId, candidateVersion: 1,
    missionSpecSha256: specHash, artifacts: { subjectManifestSha256: manifest, items, issues: [] },
    decision: { verdict: 'accepted' }, validation: { runId: requestId },
    preview: { url: 'http://localhost:4100', port: 4100, httpStatus: 200, responseSha256: sha(html) } };
  const dataDir = path.join(app, 'data');
  for (const dir of [dataDir, path.dirname(projectDir)]) {
    await mkdir(dir, { recursive: true });
    assert.equal(await realpath(dir), dir);
  }
  await mkdir(projectDir);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, html, { flag: 'wx', mode: 0o600 });
  await db.query('BEGIN');
  try {
    await db.query('INSERT INTO projects(id,owner_id,name,repo_path,updated_at) VALUES($1,$2,$3,$4,now())',
      [project, owner.id, name, projectDir]);
    for (const [user, role] of [[owner, 'owner'], [viewer, 'viewer']]) {
      await db.query('INSERT INTO project_memberships(id,project_id,user_id,role,updated_at) VALUES($1,$2,$3,$4,now())',
        [randomUUID(), project, user.id, role]);
    }
    await db.query("INSERT INTO user_requests(id,project_id,instruction,status,completed_at) VALUES($1,$2,$3,'completed',now())",
      [requestId, project, '只读历史成果验收样本']);
    await db.query(`INSERT INTO agent_missions(id,generation_id,project_id,request_id,spec,spec_hash,status,active_slot,
      candidate_version,updated_at,completed_at) VALUES($1,$2,$3,$4,'{}',$5,'completed',NULL,1,now(),now())`,
      [missionId, generationId, project, requestId, specHash]);
    await db.query(`INSERT INTO agent_evidence_receipts(id,mission_id,candidate_version,receipt_type,verdict,subject_hash,receipt_hash,payload)
      VALUES($1,$2,1,'acceptance','accepted',$3,$4,$5)`, [receipt, missionId, manifest, provenance(payload), payload]);
    await db.query('UPDATE agent_missions SET accepted_receipt_id=$2 WHERE id=$1 AND project_id=$3', [missionId, receipt, project]);
    await db.query('COMMIT');
  } catch (error) { await db.query('ROLLBACK'); throw error; }
}

async function login(user) {
  const context = await browser.newContext({ locale: 'zh-CN', serviceWorkers: 'block', acceptDownloads: true });
  await context.route('**/*', route => {
    const req = route.request(), u = new URL(req.url());
    if (u.origin !== origin) return route.abort();
    if (['GET', 'HEAD'].includes(req.method())) return route.continue();
    const ws = u.searchParams.get('workspace_id');
    const allowed = req.method() === 'POST' && (u.pathname === '/api/auth/sign-in/email' ||
      (user === owner && (([personal, project].includes(ws) && /^\/api\/workbench\/library(?:\/(?:import|[0-9a-f-]{36}))?$/.test(u.pathname)) ||
      (ws === project && u.pathname === handoffs && u.searchParams.get('project_id') === project))));
    if (allowed) return route.continue();
    unexpectedWrites.push(u.pathname);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(60000);
  page.setDefaultNavigationTimeout(120000);
  const next = studio('account:' + user.id);
  await page.goto(origin + '/login?next=' + encodeURIComponent(next.slice(origin.length)));
  assert.equal(new URL(page.url()).origin, origin);
  await page.getByLabel('账号或邮箱').fill(user.email);
  await page.getByLabel('密码', { exact: true }).fill(user.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL(next);
  await page.getByRole('heading', { name: '项目工作室', exact: true }).waitFor();
  return page;
}

async function responseTo(page, method, pathname, click) {
  const [r] = await Promise.all([page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname === pathname), click()]);
  assert(r.ok(), method + ' ' + pathname + ' returned ' + r.status());
  return r;
}
const button = (page, name) => page.getByRole('button', { name, exact: true });
const link = (page, name) => page.getByRole('link', { name, exact: true });
async function status(page, target) {
  assert.equal(new URL(target).origin, origin);
  return page.evaluate(async target => (await fetch(target, { cache: 'no-store', redirect: 'error' })).status, target);
}
async function publish(page, observer, ws, kind) {
  const note = kind === 'note', token = (note ? 'personal' : 'team') + run.replaceAll('-', '');
  const title = (note ? '复核笔记-' : '交接文档-') + run.slice(0, 8) + (note ? '' : '.txt');
  const body = '验收检索码 ' + token + '\n只读版本记录：货架标签核对。';
  await page.goto(library(ws));
  await link(page, '管理草稿与发布').click();
  let create;
  if (note) {
    await button(page, '新建笔记').click();
    await page.getByLabel('标题', { exact: true }).fill(title);
    await page.getByLabel('正文', { exact: true }).fill(body);
    create = await responseTo(page, 'POST', api, () => button(page, '保存草稿').click());
  } else {
    create = await responseTo(page, 'POST', api + '/import', async () => {
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button(page, '导入 UTF-8 文档、表格和 PDF').click()]);
      await chooser.setFiles({ name: title, mimeType: 'text/plain', buffer: Buffer.from(body) });
    });
  }
  const { id, version } = await create.json();
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.equal(version, 1);
  const downloadUrl = url(api + '/' + id + '/download', ws, { version: '1' });
  const draftStatus = await status(observer, downloadUrl);
  assert.equal(draftStatus, 404);
  const article = page.getByRole('article').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  await article.getByText(/· 草稿$/).waitFor();
  await responseTo(page, 'POST', api + '/' + id, () => button(article, '确认已审核').click());
  await article.getByText(/· 已审核$/).waitFor();
  await responseTo(page, 'POST', api + '/' + id, () => button(article, '发布此版本').click());
  await article.getByText(/· 已发布$/).waitFor();
  await link(page, '浏览已发布资料').click();
  await link(page, '管理草稿与发布').waitFor();
  await page.getByLabel('关键词').fill(token);
  await button(page, '搜索').click();
  await page.waitForURL(u => u.searchParams.get('q') === token && u.searchParams.get('workspace_id') === ws && !u.searchParams.has('drafts'));
  await page.getByRole('link').filter({ has: page.locator('strong', { hasText: title }) }).click();
  await page.waitForURL(u => u.searchParams.get('id') === id && u.searchParams.get('version') === '1');
  assert.equal(await article.locator('pre').innerText(), body);
  const [download] = await Promise.all([page.waitForEvent('download'), link(article, '下载文本').click()]);
  assert.equal(download.url(), downloadUrl);
  const bytes = await readFile(await download.path());
  assert.equal(digest(bytes), digest(body));
  const viewerStatus = await status(observer, downloadUrl);
  assert.equal(viewerStatus, note ? 404 : 200);
  return { kind, id, version, title, reviewedAndPublished: true, foundByBodySearch: true, bodySha256: digest(bytes),
    downloadBytes: bytes.length, draftViewerStatus: draftStatus, publishedViewerStatus: viewerStatus };
}

async function handoff(page, observer, doc) {
  await page.goto(studio(personal));
  await page.getByRole('link').filter({ has: page.getByRole('heading', { name, exact: true }) }).click();
  await link(page, '项目交接').click();
  await page.waitForURL(u => u.searchParams.get('workspace_id') === project && u.searchParams.get('tab') === 'handoffs');
  const row = page.getByRole('listitem').filter({ has: link(page, doc.title + ' · v1') });
  await row.getByText('交接这个版本', { exact: true }).click();
  await row.getByLabel('接收成员账号 ID').fill(viewer.id);
  await row.getByLabel('有效期').selectOption('1');
  const created = await responseTo(page, 'POST', handoffs, () => button(row, '创建只读交接').click());
  const { id } = await created.json();
  const record = page.locator('article').filter({ hasText: doc.title });
  const target = new URL(await link(record, '只读交接链接').getAttribute('href'), origin);
  assert.equal(target.origin, origin);
  assert.equal(target.searchParams.get('handoff'), id);
  await observer.goto(target.href);
  await observer.getByText('已发布文档 · 固定版本 1').waitFor();
  await observer.getByText('SHA-256 · ' + doc.bodySha256, { exact: true }).waitFor();
  await link(observer, '打开此版本').click();
  await observer.waitForURL(u => u.pathname === '/workbench/library' && u.searchParams.get('workspace_id') === project &&
    u.searchParams.get('id') === doc.id && u.searchParams.get('version') === '1');
  assert.equal(digest(await observer.locator('article pre').innerText()), doc.bodySha256);
  await responseTo(page, 'POST', handoffs, () => button(record, '撤销交接').click());
  await record.getByText(/已撤销/).first().waitFor();
  await observer.goto(target.href);
  await observer.getByRole('alert').filter({ hasText: '未找到这项项目成果' }).waitFor();
  assert.equal(await link(observer, '打开此版本').count(), 0);
  const rejected = await status(observer, url(handoffs, project, { project_id: project, id }));
  assert.equal(rejected, 404);
  return { id, version: doc.version, expiryDays: 1, viewerOpenedVersion: true, revokedPageDenied: true, revokedApiStatus: rejected };
}

async function preview(page, observer) {
  await page.goto(studio(personal));
  await page.getByRole('link').filter({ has: page.getByRole('heading', { name, exact: true }) }).click();
  await page.getByText('查看验收来源', { exact: true }).click();
  await page.getByText(receipt, { exact: true }).waitFor();
  // Open the shared result from the recipient's viewer session.
  await observer.goto(studio(project));
  await observer.getByRole('link').filter({ has: observer.getByRole('heading', { name, exact: true }) }).click();
  const open = button(observer, '核验并打开沙箱预览');
  const route = '/api/workbench/projects/preview';
  const r = await responseTo(observer, 'GET', route, () => open.click());
  const u = new URL(r.url());
  assert.deepEqual(Object.fromEntries(u.searchParams), { workspace_id: project, project_id: project, revision: receipt });
  const headers = await r.allHeaders();
  assert.match(headers['content-type'], /^text\/plain\b/i);
  assert.equal(headers['x-content-type-options'], 'nosniff');
  const frame = observer.locator('iframe[title="验收页面静态预览"]');
  assert.equal(await frame.getAttribute('sandbox'), '');
  const policy = await frame.contentFrame().locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  assert.match(policy, /default-src 'none'/);
  await frame.contentFrame().getByRole('heading', { name: heading, exact: true }).waitFor();
  assert.equal(await frame.contentFrame().locator('script,iframe,a[href]').count(), 0);
  const wrongScope = await status(observer, url(route, 'account:' + viewer.id, { project_id: project, revision: receipt }));
  assert.equal(wrongScope, 404);
  await writeFile(file, html + '\n');
  try {
    const [changed] = await Promise.all([observer.waitForResponse(r => r.url() === u.href), open.click()]);
    assert.equal(changed.status(), 409);
    await observer.getByRole('status').filter({ hasText: '文件已变化' }).waitFor();
    assert.equal(await frame.count(), 0);
  } finally { await writeFile(file, html); }
  return { input: 'seeded completed receipt and archived HTML', receipt, http: r.status(), viewerSandboxRendered: true,
    apiContentType: headers['content-type'], nosniff: true, frameDefaultSrc: 'none',
    htmlSha256: digest(html), changedFileStatus: 409, wrongWorkspaceStatus: wrongScope };
}

async function check(key, action) {
  console.log(key);
  try {
    const value = await action();
    evidence.checks[key] = { passed: true, ...value };
    return value;
  } catch (error) {
    const brief = String(error.message).split('\n').slice(0, 2).join(' ').slice(0, 350);
    evidence.checks[key] = { passed: false, error: redact(brief) };
    console.error(key, evidence.checks[key].error);
    process.exitCode = 1;
  }
}
function redact(s) {
  for (const secret of [f.databaseUrl, ...f.users.flatMap(u => [u.email, u.password])]) s = s.replaceAll(secret, '[redacted]');
  return s;
}
try {
  await seed();
  browser = await chromium.launch({ executablePath: f.chromium, headless: true, args: ['--disable-background-networking'] });
  const page = await login(owner), observer = await login(viewer);
  if (!retry && !previewOnly) {
    await check('personalKnowledge', () => publish(page, observer, personal, 'note'));
    const doc = await check('projectDocument', () => publish(page, observer, project, 'document'));
    if (doc) await check('projectHandoff', () => handoff(page, observer, doc));
    else evidence.checks.projectHandoff = { passed: false, reason: 'Project document was not published and verified.' };
  }
  await check('staticPreview', () => preview(page, observer));
  await check('sideEffects', async () => {
    assert.deepEqual(unexpectedWrites, []);
    const counts = await db.query(`SELECT
      (SELECT count(*)::int FROM user_requests WHERE project_id=$1) requests,
      (SELECT count(*)::int FROM agent_generation_jobs WHERE project_id=$1) jobs,
      (SELECT count(*)::int FROM agent_runs WHERE project_id=$1) runs,
      (SELECT count(*)::int FROM workbench_connection_operations WHERE workspace_id=$1 AND kind='deliver') deliveries,
      (SELECT count(*)::int FROM workbench_agent_operations WHERE workspace_id=$1) agent_calls`, [project]);
    assert.deepEqual(counts.rows[0], { requests: 1, jobs: 0, runs: 0, deliveries: 0, agent_calls: 0 });
    return { seededRequests: 1, generationJobs: 0, agentRuns: 0, deliveries: 0, workbenchAgentOperations: 0, unexpectedBrowserWrites: 0 };
  });
} catch (error) {
  evidence.setupError = redact(String(error.message).split('\n')[0].slice(0, 300));
  console.error(evidence.setupError);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await db.end();
  evidence.finished = new Date().toISOString();
  evidence.passed = !process.exitCode;
  await writeFile(evidenceFile, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(evidenceFile);
}
