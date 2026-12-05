import { describe, expect, it, vi } from 'vitest';
import { wikiBranches } from './catalog';
import { createWikiReader } from './feishu';
import { registration, wikiFixture } from './__fixtures__/wiki';

vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));
vi.mock('@/lib/db/client', () => ({ prisma: {} }));
const branch = wikiBranches('team', JSON.stringify([registration]))[0];

describe('workspace Wiki authorization directory', () => {
  it('pins the branch, tenant, credential reference and exact workspace', () => {
    const read = (patch: Partial<typeof registration>) =>
      wikiBranches('team', JSON.stringify([{ ...registration, ...patch }]));
    expect(read({ workspaceId: 'elsewhere' })).toEqual([]);
    expect(read({ label: '新名称' })[0].revision).toBe(branch.revision);
    for (const patch of [
      { rootToken: 'different' },
      { spaceId: '102' },
      { appId: 'cli_other' },
      { appSecretRef: 'SHOPGATE_WB_WIKI_SECRET_OTHER' },
      { siteOrigin: 'https://other.feishu.cn' },
    ])
      expect(read(patch)[0].revision).not.toBe(branch.revision);
    for (const patch of [
      { workspaceId: '*' },
      { siteOrigin: 'https://example.feishu.cn.example.org' },
      { rootToken: '../other' },
      { appSecretRef: 'UNRELATED_SETTING' },
    ])
      expect(() => read(patch)).toThrow();
    expect(() => wikiBranches('team', JSON.stringify([registration, registration]))).toThrow();
  });
});

describe('Feishu read-only branch adapter with an in-process transport', () => {
  it('reads paginated children, omits shortcuts and returns a verified original', async () => {
    const fixture = wikiFixture();
    const reader = createWikiReader(branch, fixture.request, 'fixture-only');
    const page = await reader.children('root');
    expect(page.nodes.map((item) => item.node_token)).toEqual(['guide', 'sub']);
    expect(await reader.children('root', page.next!)).toEqual({ nodes: [], next: null });
    expect(await reader.read('old')).toMatchObject({
      text: '受控正文 obj_old',
      url: 'https://example.feishu.cn/wiki/old',
    });
    expect(fixture.calls.filter((path) => path.includes('/auth/'))).toHaveLength(1);
  });

  it('blocks moved, foreign-space and shortcut nodes before fetching document content', async () => {
    const fixture = wikiFixture();
    const reader = createWikiReader(branch, fixture.request, 'fixture-only');
    for (const id of ['foreign', 'link'])
      await expect(reader.read(id)).rejects.toMatchObject({ status: 404 });
    fixture.nodes.get('guide')!.space_id = '102';
    await expect(reader.read('guide')).rejects.toMatchObject({ status: 404 });
    fixture.nodes.get('sub')!.parent_node_token = 'sub';
    await expect(reader.children('sub')).rejects.toMatchObject({ status: 404 });
    expect(fixture.calls.some((path) => path.includes('/raw_content'))).toBe(false);
  });

  it('discards an original moved while open and returns only a live link for spreadsheets', async () => {
    const fixture = wikiFixture();
    const reader = createWikiReader(branch, fixture.request, 'fixture-only');
    fixture.state.beforeBody = () => {
      fixture.nodes.get('guide')!.parent_node_token = 'other';
    };
    await expect(reader.read('guide')).rejects.toMatchObject({ status: 404 });
    fixture.nodes.get('sub')!.obj_type = 'sheet';
    expect(await reader.read('sub')).toMatchObject({
      text: null,
      objectType: 'sheet',
      url: branch.siteOrigin + '/wiki/sub',
    });
    expect(fixture.calls.filter((path) => path.includes('/raw_content'))).toHaveLength(1);
  });

  it('discards children if the listed parent moves outside the branch during pagination', async () => {
    const fixture = wikiFixture();
    fixture.state.beforeDirectory = () => {
      fixture.nodes.get('sub')!.parent_node_token = 'other';
    };
    await expect(
      createWikiReader(branch, fixture.request, 'fixture-only').children('sub'),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('fails closed for an invalid listing and redacts remote diagnostics', async () => {
    const fixture = wikiFixture();
    fixture.nodes.get('guide')!.space_id = '102';
    await expect(
      createWikiReader(branch, fixture.request, 'fixture-only').children('root'),
    ).rejects.toMatchObject({ status: 404 });
    const broken: typeof fetch = async () => Response.json({ code: 42, msg: 'private upstream diagnostic' });
    await expect(createWikiReader(branch, broken, 'fixture-only').read('guide')).rejects.toMatchObject({
      status: 502,
      message: '飞书读取失败，请检查分支授权或稍后重试。',
    });
  });
});
