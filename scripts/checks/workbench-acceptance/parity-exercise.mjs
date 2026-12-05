import assert from 'node:assert/strict';
import path from 'node:path';

export async function exerciseMarketplace(page, origin, workspace, directory) {
  const query = new URLSearchParams({ workspace_id: workspace });
  const api = origin + '/api/workbench/marketplace?' + query;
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
  await page.getByText('导入完整日报或从授权连接读取', { exact: true }).click();
  const file = daily('2026-11-29', 6);
  await page
    .getByLabel('本地 JSON 日报')
    .setInputFiles({
      name: 'temu-daily.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(file)),
    });
  const [imported] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url() === api),
    page.getByRole('button', { name: '导入日报', exact: true }).click(),
  ]);
  assert.equal(imported.status(), 200);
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
  return { comparedPeriods:2, days: 7, reported: 6, missing: '2026-11-25', products: 24, pages: 2 };
}
