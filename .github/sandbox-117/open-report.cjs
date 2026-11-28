const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { chromium } = require('playwright');

async function main() {
  const report = JSON.parse(await fs.readFile('tmp/task-e2e-sandbox-117-latest.json', 'utf8'));
  assert.equal(report.results.length, 1);
  const [result] = report.results;
  assert.equal(result.id, 'R08');
  assert(result.passed && result.terminal.acceptedReceiptId);
  const url = new URL(result.terminal.previewUrl);
  assert(['127.0.0.1', 'localhost'].includes(url.hostname));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const response = await page.goto(url.href, {waitUntil:'networkidle',timeout:45000});
    assert.equal(response.status(), 200);
    const body = await page.locator('body').innerText();
    assert(/日报|经营/.test(body) && /成交|GMV|购买/.test(body) && /[1-9]/.test(body), 'Expected the retail operating report and metrics');
    await page.screenshot({path:'tmp/sandbox-117-dashboard.png',fullPage:true});
    console.log(JSON.stringify({case:'R08', requestId:result.requestId, receipt:result.terminal.acceptedReceiptId, http:200, reportAndMetricsVisible:true}));
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
