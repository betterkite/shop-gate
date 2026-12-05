import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';

const title = '示例门店订单';
const csvPath = 'daily.csv';
const firstCsv = 'store,orders\nA,12\nB,25\n';
const secondCsv = 'store,orders\nA,20\nB,25\n';
const script = [
  "fetch('./daily.csv').then(response => response.text()).then(csv => {",
  "  const rows = csv.trim().split('\\n').slice(1);",
  "  const orders = rows.reduce((sum, row) => sum + Number(row.split(',')[1]), 0);",
  "  const card = document.createElement('div');",
  "  const label = document.createElement('dt');",
  "  const value = document.createElement('dd');",
  "  label.textContent = '示例订单合计';",
  '  value.textContent = String(orders);',
  '  card.append(label, value);',
  "  document.querySelector('#metrics').replaceChildren(card);",
  '});',
].join('\n');
const screenshots = ['studio-editor-desktop.png', 'studio-share-mobile.png'];

function button(page, name) {
  return page.getByRole('button', { name, exact: true });
}

async function fileEditor(page, name) {
  await page.getByRole('combobox', { name: /^当前文件/ }).selectOption(name);
  return page.getByRole('textbox', { name: '文件正文 ' + name, exact: true });
}

async function previewValue(page, value) {
  const outer = 'iframe[title="应用工坊沙箱预览"]';
  const inner = 'iframe[title="应用内容"]';
  const shell = page.frameLocator(outer);
  const content = shell.frameLocator(inner);
  await content
    .locator('dd')
    .filter({ hasText: new RegExp('^' + value + '$') })
    .waitFor();
  assert.equal(await page.locator(outer).getAttribute('sandbox'), 'allow-scripts');
  assert.equal(await shell.locator(inner).getAttribute('sandbox'), 'allow-scripts');
  assert.equal(await content.locator('main').evaluate(() => self.origin), 'null');
}

async function mutation(page, workspace, action, name) {
  const [response] = await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      const request = response.request();
      return (
        url.origin === new URL(page.url()).origin &&
        url.pathname === '/api/workbench/studio' &&
        url.searchParams.get('workspace_id') === workspace &&
        request.method() === 'POST' &&
        request.postDataJSON().action === action
      );
    }),
    button(page, name).click(),
  ]);
  assert(response.ok(), 'Studio ' + action + ' returned HTTP ' + response.status());
}

// Next can retain the previous route as a hidden subtree during navigation.
function visibleText(page, text) {
  return page.getByText(text, { exact: true }).filter({ visible: true });
}

function head(page, version) {
  return visibleText(page, '创建者草稿 · v' + version).waitFor();
}

async function checkDownload(page, expected) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: '下载此版本 ZIP', exact: true }).click(),
  ]);
  assert.equal(download.suggestedFilename(), 'shopgate-studio-v2.zip');
  assert.equal(await download.failure(), null);
  const chunks = [];
  let bytes = 0;
  const stream = await download.createReadStream();
  for await (const chunk of stream) {
    bytes += chunk.length;
    assert(bytes <= 512 * 1024, 'Studio archive exceeded the download budget');
    chunks.push(chunk);
  }

  // Read the actual browser download with an independent ZIP reader, without extracting files.
  const reader = [
    'import hashlib, io, json, sys, zipfile',
    'with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:',
    '    entries = archive.infolist()',
    '    assert 0 < len(entries) <= 24',
    '    assert len({e.filename for e in entries}) == len(entries)',
    '    assert all(not e.is_dir() and e.file_size <= 96 * 1024 for e in entries)',
    '    assert sum(e.file_size for e in entries) <= 384 * 1024',
    '    assert archive.testzip() is None',
    '    print(json.dumps({e.filename: hashlib.sha256(archive.read(e)).hexdigest() for e in entries}))',
  ].join('\n');
  const checked = spawnSync('python3', ['-I', '-c', reader], {
    input: Buffer.concat(chunks),
    encoding: 'utf8',
  });
  if (checked.error) throw checked.error;
  assert.equal(checked.status, 0, 'Independent ZIP integrity check failed');
  const hashes = Object.fromEntries(
    Object.entries(expected).map(([name, body]) => [
      name,
      createHash('sha256').update(body, 'utf8').digest('hex'),
    ]),
  );
  assert.deepEqual(
    JSON.parse(checked.stdout),
    hashes,
    'Export differs from the files in the published version',
  );
  return { files: Object.keys(expected).sort(), bytes };
}

async function mobileOfflineRoundTrip(page, url) {
  await button(page, '添加到主屏幕').waitFor();
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
  assert.equal(
    await page.evaluate(() => new URL(navigator.serviceWorker.controller.scriptURL).pathname),
    '/workbench/service-worker.js',
  );
  try {
    await page.context().setOffline(true);
    const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
    assert.equal(response?.status(), 503);
    assert.equal(response.fromServiceWorker(), true);
    await page.getByRole('heading', { name: '工作台暂时无法连接', exact: true }).waitFor();
    assert.equal(await page.getByRole('textbox').count(), 0);
  } finally {
    await page.context().setOffline(false);
  }
  await page.getByRole('link', { name: '重试连接', exact: true }).click();
  await visibleText(page, '工作空间共享 · 固定版本 v2').waitFor();
}

export async function exerciseAppStudio(page, origin, workspace, root) {
  const initialViewport = page.viewportSize();
  const base = new URL(origin);
  assert.equal(new URL(page.url()).origin, base.origin, 'Pass a logged-in workbench page');
  const url = new URL('/workbench/studio', base);
  url.searchParams.set('workspace_id', workspace);
  const expected = {};
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(url.href);
    const templates = page.getByRole('group', { name: '应用模板' });
    await templates.waitFor();
    assert.deepEqual(await templates.getByRole('button').allTextContents(), ['空白页', '数据看板', '落地页']);
    await button(templates, '数据看板').click();
    await page.getByRole('textbox', { name: '应用名称', exact: true }).fill(title);
    await mutation(page, workspace, 'create', '创建并编辑');
    await head(page, 1);
    const editorUrl = page.url();
    assert.equal(new URL(editorUrl).searchParams.get('workspace_id'), workspace);
    assert(new URL(editorUrl).searchParams.get('id'));
    const projectChat = page.getByRole('link', {
      name: '原项目对话',
      exact: true,
    });
    const chatUrl = new URL(await projectChat.getAttribute('href'), base);
    assert.equal(chatUrl.origin, base.origin);
    assert.equal(chatUrl.pathname, '/' + encodeURIComponent(workspace) + '/chat');
    assert.equal(chatUrl.searchParams.get('workspace_id'), workspace);
    const resultsUrl = new URL(
      await page.getByRole('link', { name: '查看关联项目与成果' }).getAttribute('href'),
      base,
    );
    assert.equal(resultsUrl.origin, base.origin);
    assert.equal(resultsUrl.pathname, '/workbench/projects');
    assert.equal(resultsUrl.searchParams.get('workspace_id'), workspace);
    assert.equal(resultsUrl.searchParams.get('project_id'), workspace);
    await previewValue(page, 128);
    for (const name of ['index.html', 'styles.css', 'metrics.json']) {
      expected[name] = await (await fileEditor(page, name)).inputValue();
    }
    const manage = page.locator('summary').filter({ hasText: '管理文件与入口' });
    await manage.click();
    await page.getByRole('textbox', { name: '新路径', exact: true }).fill(csvPath);
    await button(page, '添加空文件').click();
    await (await fileEditor(page, csvPath)).fill(firstCsv);
    await manage.click();
    await (await fileEditor(page, 'app.js')).fill(script);
    expected['app.js'] = script;
    expected[csvPath] = firstCsv;
    await previewValue(page, 37);
    await mutation(page, workspace, 'save', '保存新版本');
    await head(page, 2);
    await fileEditor(page, csvPath);
    await previewValue(page, 37);
    // Crop to the two application panels. Account, workspace navigation and chat stay outside the image.
    const editorPanels = page
      .getByRole('heading', { name: '应用文件', exact: true })
      .locator('xpath=ancestor::section[1]/..');
    await editorPanels.getByRole('heading', { name: '即时预览', exact: true }).waitFor();
    await editorPanels.screenshot({
      path: path.join(root, screenshots[0]),
      animations: 'disabled',
    });
    await mutation(page, workspace, 'publish', '共享固定版本 v2');
    const sharedLink = page.getByRole('link', {
      name: '打开 v2 共享链接',
      exact: true,
    });
    await sharedLink.waitFor();
    const shareUrl = new URL(await sharedLink.getAttribute('href'), base);
    assert.equal(shareUrl.origin, base.origin);
    assert.equal(shareUrl.searchParams.get('workspace_id'), workspace);
    assert(shareUrl.searchParams.get('share'));

    await (await fileEditor(page, csvPath)).fill(secondCsv);
    await previewValue(page, 45);
    await mutation(page, workspace, 'save', '保存新版本');
    await head(page, 3);
    await previewValue(page, 45);
    await page.setViewportSize({ width: 390, height: 844 });
    await sharedLink.click();
    await page.waitForURL(shareUrl.href);
    const sharedVersion = visibleText(page, '工作空间共享 · 固定版本 v2');
    await sharedVersion.waitFor();
    await mobileOfflineRoundTrip(page, shareUrl.href);
    const sharedCsv = await fileEditor(page, csvPath);
    assert.equal(await sharedCsv.inputValue(), firstCsv);
    assert.equal(await sharedCsv.evaluate((el) => el.readOnly), true);
    assert.equal(await page.locator('iframe[title="应用工坊沙箱预览"]').count(), 0);
    await button(page, '运行沙箱预览').click();
    await previewValue(page, 37);
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      'Shared Studio page overflows the mobile viewport',
    );
    const sharedMain = sharedVersion.locator('xpath=ancestor::main[1]');
    await sharedMain.screenshot({
      path: path.join(root, screenshots[1]),
      animations: 'disabled',
    });
    const downloadLink = page.getByRole('link', {
      name: '下载此版本 ZIP',
      exact: true,
    });
    const downloadUrl = new URL(await downloadLink.getAttribute('href'), base);
    assert.equal(downloadUrl.origin, base.origin);
    assert.equal(downloadUrl.searchParams.get('share'), shareUrl.searchParams.get('share'));
    const archive = await checkDownload(page, expected);

    await page.goto(editorUrl);
    await head(page, 3);
    await page.getByRole('link', { name: 'v2 · 已共享', exact: true }).click();
    await visibleText(page, '历史版本 · v2').waitFor();
    await mutation(page, workspace, 'restore', '恢复为新草稿版本');
    await head(page, 4);
    await page.getByRole('link', { name: 'v4 · 恢复自 v2', exact: true }).waitFor();
    await previewValue(page, 37);
    assert.equal(await (await fileEditor(page, csvPath)).inputValue(), firstCsv);
    assert.equal(await (await fileEditor(page, 'app.js')).inputValue(), script);
    await mutation(page, workspace, 'revoke', '撤回共享');
    await visibleText(page, '共享已撤回。').waitFor();
    await page.goto(shareUrl.href);
    await page.getByRole('alert').filter({ hasText: '应用或版本不可用' }).waitFor();
    assert.equal(await downloadLink.count(), 0);
    const revokedZip = await page.request.get(downloadUrl.href, {
      maxRedirects: 0,
    });
    try {
      assert.equal(revokedZip.status(), 404);
      assert.equal(revokedZip.headers()['content-disposition'], undefined);
    } finally {
      await revokedZip.dispose();
    }
    return {
      template: 'dashboard',
      publishedVersion: 2,
      restoredVersion: 4,
      previewTotals: [37, 45, 37],
      revoked: true,
      mobileWidth: 390,
      offlineStatus: 503,
      archive,
      screenshots,
    };
  } finally {
    if (initialViewport) await page.setViewportSize(initialViewport);
  }
}
