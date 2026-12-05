import { describe, it, expect, vi } from 'vitest';
import { catalogFor } from '../connections/catalog';
import { braveSearchUrl, searchWeb } from './search';

const config = {
  SHOPGATE_WORKBENCH_CONNECTIONS: JSON.stringify([
    {
      id: 'research',
      label: '网页检索',
      adapter: 'brave-search',
      method: 'search_web',
      workspaceIds: ['team'],
      credentialRef: 'SHOPGATE_WB_TOKEN_SEARCH',
      endpointRef: 'SHOPGATE_WB_DEST_SEARCH',
    },
  ]),
  SHOPGATE_WB_DEST_SEARCH: braveSearchUrl,
  SHOPGATE_WB_TOKEN_SEARCH: 'fixture-only',
};
const target = catalogFor('team', config).find((t) => t.item.id === 'research')!;
const signal = new AbortController().signal;

describe('workspace web research', () => {
  it('exposes the provider only in its configured workspace at the fixed service URL', () => {
    expect(catalogFor('other', config).some((t) => t.item.id === 'research')).toBe(false);
    expect(target.item.ready).toBe(true);
    for (const env of [
      { SHOPGATE_WB_TOKEN_SEARCH: '' },
      { SHOPGATE_WB_DEST_SEARCH: 'https://example.invalid' },
    ]) {
      expect(
        catalogFor('team', { ...config, ...env }).find((t) => t.item.id === 'research')?.item.ready,
      ).toBe(false);
    }
  });
  it('provides bounded, deduplicated source links and sends only the query to the provider', async () => {
    const source = { title: '来源', url: 'https://example.invalid/guide', description: '商品上架流程' };
    const transport = vi.fn<typeof fetch>(async () =>
      Response.json({
        web: {
          results: [
            source,
            source,
            { ...source, url: 'javascript:alert(0)' },
            { ...source, url: 'https://demo:secret@example.invalid' },
            ...Array.from({ length: 12 }, (_, i) => ({ ...source, url: source.url + i })),
          ],
        },
      }),
    );
    const result = JSON.parse(await searchWeb(target, '商品上架', signal, transport));
    const [url, options] = transport.mock.calls[0];
    expect(new URL(String(url)).searchParams.get('q')).toBe('商品上架');
    expect(options?.redirect).toBe('error');
    expect(new Headers(options?.headers).get('X-Subscription-Token')).toBe('fixture-only');
    expect(result.sources).toHaveLength(5);
    expect(result.sources[0]).toEqual({ title: source.title, url: source.url, excerpt: source.description });
    expect(JSON.stringify(result)).not.toMatch(/javascript:|secret|fixture-only/);
  });
  it('distinguishes an empty search from a failed service request', async () => {
    const empty = await searchWeb(target, '未收录的商品', signal, async () =>
      Response.json({ web: { results: [] } }),
    );
    expect(JSON.parse(empty).sources).toEqual([]);
    await expect(
      searchWeb(target, '商品', signal, async () => new Response('error', { status: 503 })),
    ).rejects.toThrow();
  });
});
