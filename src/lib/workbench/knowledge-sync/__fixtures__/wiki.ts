import type { WikiNode } from '../feishu';

export const registration = {
  workspaceId: 'team',
  id: 'handbook',
  label: '运营手册',
  spaceId: '101',
  rootToken: 'root',
  siteOrigin: 'https://example.feishu.cn',
  appId: 'cli_fixture',
  appSecretRef: 'SHOPGATE_WB_WIKI_SECRET_FIXTURE',
};

export function node(id: string, parent: string, title: string, extra: Partial<WikiNode> = {}): WikiNode {
  return {
    space_id: '101',
    node_token: id,
    parent_node_token: parent,
    title,
    node_type: 'origin',
    obj_token: 'obj_' + id,
    obj_type: 'docx',
    has_child: false,
    ...extra,
  };
}

/** An in-process Feishu transport. Unknown URLs fail immediately, including every other host. */
export function wikiFixture() {
  const root = node('root', 'spacehome', '运营手册', { has_child: true });
  const nodes = new Map(
    [
      root,
      node('guide', 'root', '上架流程'),
      node('sub', 'root', '区域手册', { has_child: true }),
      node('old', 'sub', '上架旧稿'),
      node('foreign', 'other', '私有原文'),
      node('other', '', '其他分支'),
      node('link', 'root', '快捷方式', { node_type: 'shortcut', obj_token: 'obj_foreign' }),
    ].map((item) => [item.node_token, item]),
  );
  const calls: string[] = [];
  const state = {
    pageSize: 2,
    content: null as string | null,
    failCursor: '',
    repeatCursor: false,
    beforeBody: undefined as (() => void | Promise<void>) | undefined,
    beforeDirectory: undefined as (() => void | Promise<void>) | undefined,
  };
  const ok = (data: object) => Response.json({ code: 0, data });
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname;
    calls.push(path + url.search);
    if (url.origin !== 'https://open.feishu.cn' || init?.redirect !== 'error')
      throw new Error('unexpected destination');
    if (path === '/open-apis/auth/v3/tenant_access_token/internal' && init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      if (body.app_id !== registration.appId || body.app_secret !== 'fixture-only')
        throw new Error('unexpected fixture identity');
      return Response.json({ code: 0, tenant_access_token: 'fixture-access' });
    }
    if (new Headers(init?.headers).get('authorization') !== 'Bearer fixture-access')
      throw new Error('missing fixture grant');
    if (path === '/open-apis/wiki/v2/spaces/get_node') {
      const item = nodes.get(url.searchParams.get('token') ?? '');
      return item ? ok({ node: item }) : Response.json({ code: 131005, msg: 'fixture missing' });
    }
    if (path === '/open-apis/wiki/v2/spaces/101/nodes') {
      await state.beforeDirectory?.();
      const token = url.searchParams.get('page_token') || '';
      if (token && token === state.failCursor) return new Response('fixture failure', { status: 503 });
      const start = token ? Number(token.slice(1)) : 0;
      const children = [...nodes.values()].filter(
        (item) => item.parent_node_token === url.searchParams.get('parent_node_token'),
      );
      const next = start + state.pageSize;
      return ok({
        items: children.slice(start, next),
        has_more: state.repeatCursor || next < children.length,
        page_token: state.repeatCursor ? 'p2' : 'p' + next,
      });
    }
    if (path.startsWith('/open-apis/docx/v1/documents/') && path.endsWith('/raw_content')) {
      const object = path.split('/').at(-2);
      if (![...nodes.values()].some((item) => item.obj_token === object))
        throw new Error('unknown fixture document');
      await state.beforeBody?.();
      return ok({ content: state.content ?? '受控正文 ' + object });
    }
    throw new Error('unexpected fixture request');
  };
  return { nodes, calls, state, request };
}
