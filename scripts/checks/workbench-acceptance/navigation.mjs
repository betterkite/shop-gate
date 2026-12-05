import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function checkNavigation(sessionPage, origin, workspace, directory) {
  const expected = ['', 'agents', 'automation', 'connections', 'flows', 'chat', 'boards', 'library', 'evaluations', 'activity', 'projects', 'inbox', 'marketplace', 'environments', 'hooks', 'model-connections', 'files', 'studio', 'images', 'channels', 'knowledge-sync', 'governance']
    .map(section => section ? '/workbench/' + section : '/workbench').sort();
  const screens = [];
  const query = '?' + new URLSearchParams({ workspace_id: workspace });
  for (const size of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    for (const route of expected) {
      // Give each direct URL a fresh document while retaining the authenticated session.
      const page = await sessionPage.context().newPage();
      await page.setViewportSize(size);
      const screen = { route, viewport: size.width };
      try {
        const target = origin + route + query;
        const response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 120000 });
        // Chromium may report a same-document navigation during a Next dev refresh.
        // Keep a real authenticated HTTP check as well as the rendered page assertions.
        if (response) {
          screen.http = response.status();
        } else {
          const document = await page.request.get(target, { maxRedirects: 0, timeout: 120000 });
          screen.http = document.status();
          screen.httpSource = 'authenticated GET';
          await document.dispose();
        }
        await page.waitForURL(target, { waitUntil: 'domcontentloaded' });
        screen.documentUrl = page.url();
        assert.equal(screen.http, 200);
        await page.locator('h1').first().waitFor({ timeout: 30000 });
        screen.heading = (await page.locator('h1').allTextContents()).join(' / ');
        assert(!screen.heading.includes('没有访问权限'), 'Screen rendered an access denial');
        if (route === '/workbench') await page.getByRole('region', { name: '项目成员' }).waitFor();
        const nav = page.getByRole('navigation', { name: 'Agent 工作台导航' });
        await nav.waitFor({ timeout: 30000 });
        const links = await nav.getByRole('link').evaluateAll(nodes => nodes.map(n => n.href));
        assert.deepEqual(links.map(s => new URL(s).pathname).sort(), expected);
        assert(links.every(s => new URL(s).searchParams.get('workspace_id') === workspace));
        assert.equal(await nav.locator('a[aria-current=page]').getAttribute('href'), route + query);
        screen.width = await page.evaluate(async () => { await document.fonts.ready; return document.documentElement.scrollWidth; });
        screen.alerts = (await page.locator('[role=alert]:visible').allTextContents()).filter(text => text.trim());
        assert.equal(screen.documentUrl, target);
        assert(screen.heading && screen.width <= size.width + 1 && !screen.alerts.length, 'Page heading, width or alert check failed');
      } catch (error) { screen.error = error.message; }
      screen.screenshot = route.split('/').at(-1) + '-' + size.width + '.png';
      try { await page.screenshot({ path: path.join(directory, screen.screenshot), fullPage: true, timeout: 60000 }); }
      catch (error) { screen.error = [screen.error, error.message].filter(Boolean).join(' / '); }
      await page.close();
      screens.push(screen);
      await writeFile(path.join(directory, 'navigation.json'), JSON.stringify(screens, null, 2));
    }
  }
  assert.deepEqual(screens.filter(s => s.error).map(s => [s.route, s.viewport]), [], 'See navigation.json for page failures');
  return { views: screens.length, routes: expected.length, widths: [1440, 390] };
}
