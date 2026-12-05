import { expect, it } from 'vitest';
import { displayable } from './results';
import { staticDocument } from './preview';
import { locationSchema, queryObject, snapshotCommand, studioHref } from './contracts';
import { projectFilter } from './access';

it('scopes the directory and preserves project, tab and revision in links', () => {
  const a = { actorId: 'a', sessionId: 's', workspaceId: 'account:a' };
  expect(projectFilter(a)).toEqual({ ownerId: 'a' });
  expect(projectFilter({ ...a, workspaceId: 'store' })).toMatchObject({
    id: 'store',
    OR: [
      { ownerId: 'a' },
      {
        memberships: { some: { userId: 'a', role: { in: ['owner', 'editor', 'viewer'] } } },
      },
    ],
  });
  const url = new URL(studioHref('store', 'store', { tab: 'editor' }), 'http://localhost');
  expect(locationSchema.parse(queryObject(url.searchParams))).toMatchObject({
    project_id: 'store',
    workspace_id: 'store',
    tab: 'editor',
  });
  expect(() => queryObject(new URLSearchParams('workspace_id=a&workspace_id=b'))).toThrow();
  expect(
    snapshotCommand.safeParse({ action: 'create', project_id: 'other', body: 'arbitrary text' }).success,
  ).toBe(false);
});
it('shows final text products and named application sources, excluding credentials and control files', () => {
  expect(displayable('data_file/final/winter-report.csv')).toBe(true);
  expect(displayable('app/page.tsx')).toBe(true);
  for (const name of [
    '.env',
    'data_file/final/credentials.json',
    'data_file/final/../secrets.txt',
    '.data-agent/events.jsonl',
    'public/reports/.secret.md',
    'lib/database.ts',
    'app/api/commerce/route.ts',
  ])
    expect(displayable(name)).toBe(false);
});
it('reconstructs static preview markup with text and safe structure only', () => {
  const doc = staticDocument(
    '<html><body><h2>汇总</h2><table><tr><td>0</td></tr></table>' +
      '<a href="https://example.invalid">来源</a><script>unused</script><form>hidden input</form>' +
      '<img src="https://example.invalid/image"><p class="test">&lt;draft&gt;</p></body></html>',
  );
  for (const text of ['<h2>汇总</h2>', '<td>0</td>', '来源', '&lt;draft&gt;']) expect(doc).toContain(text);
  for (const text of ['example.invalid', '<script', 'hidden input', '<img', 'class="test"'])
    expect(doc).not.toContain(text);
  expect(() => staticDocument('<body><script>unused</script></body>')).toThrow();
});
