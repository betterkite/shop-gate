import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const team = '团队空间「门店运营验收」';
const personal = '你的个人空间';
const summary = '导入完整日报或从授权连接读取';

async function openImport(page, destination) {
  const details = page.locator('details').filter({ has: page.getByText(summary, { exact: true }) });
  const notice = details.locator('#daily-report-visibility');
  await notice.getByText('完整日报将保存到' + destination + '。', { exact: true }).waitFor({ state: 'attached' });
  if ((await details.getAttribute('open')) === null) await details.locator('summary').click();
  await notice.waitFor();
  const text = await notice.innerText();
  assert(text.includes(destination === personal ? '只有你可以在个人空间的看板查看日报' : '能查看这个团队看板的人都可以查看这份日报'));
  assert(text.includes('助手开启日报查询后，只能查到提问人有权查看的日报'));
  assert(text.includes('停用连接会停止取新数据。之前保存的日报仍可在这个空间查看'));
  for (const form of await details.getByRole('form').all()) {
    assert.equal(await form.getAttribute('aria-describedby'), 'daily-report-visibility');
  }
  return details;
}

async function saveFromForm(page, api, button, destination, file) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url() === api),
    button.click(),
  ]);
  assert.equal(response.status(), 200);
  const receipt = await response.json();
  assert.deepEqual(receipt, { store: file.store, site: file.site, day: file.day, revision: 1, products: file.products.length });
  await page.waitForURL(url => url.searchParams.get('workspace_id') === new URL(api).searchParams.get('workspace_id')
    && url.searchParams.get('store') === file.store && url.searchParams.get('end') === file.day);
  const message = `已保存到${destination}。${file.store} · ${file.site} · ${file.day}，第 1 版，共 ${receipt.products} 个商品。`;
  await page.getByRole('status').filter({ hasText: message }).waitFor();
}

function upload(page, report) {
  return page.getByLabel('本地 JSON 日报').setInputFiles({
    name: 'temu-daily.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(report)),
  });
}

export async function exerciseMarketplace(page, origin, workspace, directory, personalId, reader) {
  const query = new URLSearchParams({ workspace_id: workspace });
  const api = origin + '/api/workbench/marketplace?' + query;
  const headers = { Origin: origin };
  const connections = origin + '/api/workbench/connections';
  const bound = await page.request.post(connections + '?' + query, { headers, data: { catalog_id: 'fixture-daily' } });
  assert.equal(bound.status(), 200);
  const { data: binding } = await bound.json();
  const bindingUrl = connections + '/' + binding.id + '?' + query;
  if (!binding.enabled) assert.equal((await page.request.patch(bindingUrl, { headers, data: { enabled: true } })).status(), 200);
  function daily(day, index) {
    return {
      store: '示例家居店',
      site: '美国站',
      day,
      source: '验收演示日报',
      products: Array.from({ length: 24 }, (_, n) => ({
        spu: 'SG-' + String(1001 + n),
        name: ['旅行水杯', '收纳篮', '桌面灯', '纯棉毛巾'][n % 4] + ' ' + (n + 1) + ' 款',
        impressions: 320 + (((n + 3) * (index + 5) * 13) % 400),
        clicks: 40 + (((n + 1) * index) % 51),
        orders: 2 + ((n + index) % 9),
        units: 4 + ((n + index) % 9),
      })),
    };
  }
  // Import five source days, leave one missing, then exercise the ordinary file picker for the final day.
  for (const [i, d] of ['23', '24', '26', '27', '28'].entries()) {
    const resp = await page.request.post(api, {
      headers: { Origin: origin },
      data: { action: 'import', revision: 0, file: daily('2026-11-' + d, i) },
    });
    assert.equal(
      resp.status(),
      200,
      'seed an authorized complete daily source through the normal import API',
    );
    await resp.dispose();
  }
  await page.goto(origin + '/workbench/marketplace?' + query);
  const teamForms = await openImport(page, team);
  assert.equal(await teamForms.getByRole('form').count(), 2);
  const file = daily('2026-11-29', 6);
  await upload(page, file);
  await saveFromForm(page, api, teamForms.getByRole('button', { name: '导入日报', exact: true }), team, file);
  await page.getByText(/已收到 6 \/ 7 天日报/).waitFor();
  assert.equal(await page.locator('tbody tr').count(), 20);
  await page.getByRole('link', { name: '下一页', exact: true }).click();
  await page.getByText('第 2 页', { exact: true }).waitFor();
  assert.equal(await page.locator('tbody tr').count(), 4);
  await page.getByRole('link', { name: '上一页', exact: true }).click();
  await page.getByText('第 1 页', { exact: true }).waitFor();
  await page.getByText('核对数据来源和缺报日期', { exact: true }).click();
  await page.getByText(/2026-11-25.*缺少日报/).waitFor();
  const details = page
    .locator('details')
    .filter({ has: page.getByText('导入完整日报或从授权连接读取', { exact: true }) });
  if ((await details.getAttribute('open')) !== null) await details.locator('summary').click();
  await page.screenshot({ path: path.join(directory, 'marketplace-report.png'), fullPage: true });
  await page.getByRole('link',{name:'对比两个周期，查看曝光增加但点击率下降的商品'}).click();
  await page.getByRole('heading',{name:'哪些商品的曝光增加了，点击率却下降了？'}).waitFor();
  await page.getByText('还缺', { exact: false }).filter({visible:true}).waitFor();
  await page.getByRole('link',{name:'返回跨境运营看板'}).click();
  await page.getByRole('heading',{name:'跨境电商运营看板',exact:true}).waitFor();
  const panel = await openImport(page, team);
  const fromSource = panel.getByRole('form', { name: '从授权连接读取日报' });
  const dimensions = { store: '连接样本店', site: '美国站', day: '2026-11-29' };
  await fromSource.getByLabel('只读数据源').selectOption(binding.id);
  for (const [label, value] of [['店铺', dimensions.store], ['站点', dimensions.site], ['业务日期', dimensions.day]]) {
    await fromSource.getByLabel(label, { exact: true }).fill(value);
  }
  await saveFromForm(page, api, fromSource.getByRole('button', { name: '读取并保存' }), team,
    { ...dimensions, products: [{ spu: 'QA-133' }] });
  const disabled = await page.request.patch(bindingUrl, { headers, data: { enabled: false } });
  assert.equal(disabled.status(), 200);
  assert.equal((await disabled.json()).data.enabled, false);
  const rejected = await page.request.post(api, { headers, data: {
    ...dimensions, action: 'fetch', revision: 1, connection: binding.id, requestId: randomUUID(),
  } });
  assert.equal(rejected.status(), 404);

  const personalApi = origin + '/api/workbench/marketplace?' + new URLSearchParams({ workspace_id: personalId });
  const filter = '&' + new URLSearchParams({ store: dimensions.store, site: dimensions.site, end: dimensions.day });
  await reader.goto(origin + '/workbench/marketplace?' + query + filter);
  await reader.getByRole('cell', { name: 'QA-133', exact: true }).waitFor();
  assert.equal(await reader.getByText(summary, { exact: true }).count(), 0);
  const stored = await reader.request.get(api + filter);
  assert.equal(stored.status(), 200);
  const teamReport = await stored.json();
  assert.equal(teamReport.ranking[0].spu, 'QA-133');
  assert.equal(teamReport.totals.orders, 3);
  assert.equal(teamReport.series.at(-1).report.source, '验收日报连接 · 店铺原始日报');
  assert.equal((await reader.request.get(personalApi + filter)).status(), 404);

  // Leave a selected file, a draft version and a successful receipt in the team importer.
  await upload(page, file);
  await panel.getByRole('form', { name: '从本地文件导入日报' }).getByRole('spinbutton').fill('9');
  // Change only the workspace query with the live App Router. A full page load
  // would discard uncontrolled inputs even if the importer itself leaked state.
  const personalUrl = '/workbench/marketplace?' + new URLSearchParams({ workspace_id: personalId });
  await page.evaluate(href => window.next.router.push(href), personalUrl);
  await page.waitForURL(origin + personalUrl);
  const mine = await openImport(page, personal);
  assert.equal(await mine.getByLabel('本地 JSON 日报').inputValue(), '');
  assert.equal(await mine.getByRole('spinbutton').inputValue(), '0');
  assert.equal(await mine.getByRole('status').innerText(), '');
  assert.equal(await mine.getByRole('form', { name: '从授权连接读取日报' }).count(), 0);

  // The same store, site and day can hold an independent report in each space.
  const privateFile = { ...dimensions, source: '个人核对资料', products: [] };
  await upload(page, privateFile);
  await saveFromForm(page, personalApi, mine.getByRole('button', { name: '导入日报', exact: true }), personal, privateFile);
  const copy = await page.request.get(personalApi + filter);
  assert.equal(copy.status(), 200);
  const privateReport = await copy.json();
  assert.equal(privateReport.series.at(-1).report.source, privateFile.source);
  assert.deepEqual(privateReport.ranking, []);
  const sharedCopy = await reader.request.get(api + filter);
  assert.equal(sharedCopy.status(), 200);
  assert.deepEqual(await sharedCopy.json(), teamReport);
  return { comparedPeriods: 2, days: 7, reported: 6, missing: '2026-11-25', products: 24, pages: 2,
    checkedSpaces: 2, savedFromConnection: true, readAfterDisable: true };
}
