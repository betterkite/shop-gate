const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { chromium } = require('playwright');

async function main() {
  const report = JSON.parse(await fs.readFile('tmp/task-e2e-sandbox-117-latest.json', 'utf8'));
  assert.equal(report.results.length, 1);
  const [result] = report.results;
  assert.equal(result.id, 'R23');
  assert(result.passed && result.terminal.acceptedReceiptId);
  const url = new URL(result.terminal.previewUrl);
  assert(['127.0.0.1', 'localhost'].includes(url.hostname));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const response = await page.goto(url.href, {waitUntil:'networkidle',timeout:45000});
    assert.equal(response.status(), 200);
    const body = await page.locator('body').innerText();
    const labels=['商品经营阶段','渠道毛利拆解','价格与成交关系参考','库存健康样本','价格实验'];
    for (const label of labels) assert(body.includes(label),label);
    const layout={};
    for(const width of [1440,390]){
      await page.setViewportSize({width,height:900});
      const boxes=await page.locator('.action-strip > article').evaluateAll(items=>items.map(el=>({label:el.querySelector('span').textContent,top:Math.round(el.getBoundingClientRect().top),width:el.clientWidth})));
      assert.deepEqual(boxes.map(b=>b.label),['经营建议','数据边界','价格弹性','价格实验']);
      assert(boxes.every(b=>b.width>0));
      assert.equal(new Set(boxes.map(b=>b.top)).size,width===1440?1:2);
      layout[width]=boxes;
    }
    await fs.writeFile('tmp/r23-layout.json',JSON.stringify(layout));
    await page.setViewportSize({width:1440,height:900});
    await page.screenshot({path:'tmp/sandbox-117-dashboard.png',fullPage:true});
    console.log(JSON.stringify({case:'R23', requestId:result.requestId, receipt:result.terminal.acceptedReceiptId, http:200, reportAndMetricsVisible:true}));
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
