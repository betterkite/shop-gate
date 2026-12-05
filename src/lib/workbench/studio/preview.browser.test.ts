import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { previewDocument, previewSandbox } from './preview';
import { fromTemplate } from './templates';

describe.runIf(process.env.SHOPGATE_STUDIO_TEST_BROWSER === '1')('opaque studio preview in Chromium', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({
      executablePath:
        process.env.SHOPGATE_STUDIO_TEST_CHROMIUM ??
        [
          chromium.executablePath(),
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/usr/bin/chromium',
          '/usr/bin/google-chrome',
        ].find((candidate) => existsSync(candidate)),
      headless: true,
      args: ['--disable-background-networking'],
    });
  }, 30000);
  afterAll(async () => {
    await browser?.close();
  });
  it('runs local JavaScript, resolves project CSS and JSON/CSV, and gives the preview its own origin', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const requests: string[] = [];
    await context.route(/^https?:\/\//, async (route) => {
      const url = route.request().url();
      if (url === 'http://studio.test/')
        return route.fulfill({
          contentType: 'text/html',
          headers: {
            'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
            'X-Frame-Options': 'DENY',
          },
          body: '<!doctype html><title>工坊</title><link rel="icon" href="data:,">',
        });
      requests.push(url);
      return route.abort();
    });
    try {
      await page.goto('http://studio.test/');
      const bundle = fromTemplate('dashboard');
      bundle.files.push({ path: 'days.csv', content: 'day,sales\nMon,0' });
      bundle.files.find((f) => f.path === 'app.js')!.content +=
        '\nfetch("./days.csv").then(r=>r.text()).then(csv=>document.querySelector("main").dataset.csv=csv);';
      await page.evaluate(
        ({ doc, sandbox }) => {
          const el = document.createElement('iframe');
          el.setAttribute('sandbox', sandbox);
          el.srcdoc = doc;
          document.body.append(el);
        },
        { doc: previewDocument(bundle), sandbox: previewSandbox },
      );
      const frame = page.frameLocator('iframe').frameLocator('iframe');
      await frame.getByText('128', { exact: true }).waitFor();
      await frame.locator('main[data-csv]').waitFor();
      const main = frame.locator('main');
      expect(await main.getAttribute('data-csv')).toBe('day,sales\nMon,0');
      expect(await main.evaluate((el) => getComputedStyle(el).maxWidth)).toBe('768px');
      expect(await main.evaluate(() => self.origin)).toBe('null');
      expect(requests).toEqual([]);
    } finally {
      await context.close();
    }
  }, 20000);
});
