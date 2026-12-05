import { z } from 'zod';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { limitedBody } from '@/lib/workbench/connections/bounded-text';
import { token, type WikiBranch } from './catalog';

const nodeSchema = z.object({
  space_id: z.string(),
  node_token: token,
  parent_node_token: z.union([token, z.literal('')]).optional(),
  node_type: z.enum(['origin', 'shortcut']),
  obj_token: token,
  obj_type: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  title: z
    .string()
    .max(2048)
    .refine((value) => !value.includes('\0') && value.isWellFormed()),
  has_child: z.boolean(),
});
export type WikiNode = z.infer<typeof nodeSchema>;
const denied = () => new WorkbenchProblem(404, '当前授权分支中找不到这个节点。');
const unavailable = () => new WorkbenchProblem(502, '飞书读取失败，请检查分支授权或稍后重试。');
const origin = 'https://open.feishu.cn/open-apis';
const cursor = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => !value.includes('\0') && value.isWellFormed());

export function createWikiReader(
  branch: WikiBranch,
  request: typeof fetch = fetch,
  secret = process.env[branch.appSecretRef],
) {
  const signal = AbortSignal.timeout(25_000);
  let auth: Promise<string> | undefined;

  async function call(path: string, init: RequestInit) {
    try {
      const response = await request(origin + path, {
        ...init,
        signal,
        redirect: 'error',
        cache: 'no-store',
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw unavailable();
      }
      const payload = JSON.parse(await limitedBody(response, 1024 * 1024));
      if (payload?.code !== 0) throw unavailable();
      return payload;
    } catch {
      throw unavailable();
    }
  }

  async function authorize() {
    if (!secret) throw new WorkbenchProblem(503, '飞书只读应用尚未配置。');
    const response = await call('/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: branch.appId, app_secret: secret }),
    });
    if (typeof response.tenant_access_token !== 'string' || !response.tenant_access_token)
      throw unavailable();
    return response.tenant_access_token as string;
  }

  async function get(path: string) {
    auth ??= authorize();
    return (await call(path, { headers: { Authorization: 'Bearer ' + (await auth) } })).data;
  }

  async function getNode(id: string) {
    const data = await get('/wiki/v2/spaces/get_node?' + new URLSearchParams({ token: token.parse(id) }));
    const parsed = nodeSchema.safeParse(data?.node);
    if (!parsed.success) throw unavailable();
    const node = parsed.data;
    if (node.space_id !== branch.spaceId || node.node_token !== id || node.node_type !== 'origin')
      throw denied();
    return node;
  }

  // Re-walk the live parent chain before using an indexed token. A document may have moved since the scan.
  async function resolve(id: string) {
    const leaf = await getNode(id);
    let node = leaf;
    const seen = new Set([id]);
    while (node.node_token !== branch.rootToken) {
      const parent = node.parent_node_token;
      if (!parent || seen.has(parent) || seen.size >= 64) throw denied();
      seen.add(parent);
      node = await getNode(parent);
    }
    return leaf;
  }

  return {
    resolve,
    async children(parent: string, pageToken?: string) {
      await resolve(parent);
      const params = new URLSearchParams({ parent_node_token: parent, page_size: '50' });
      if (pageToken) params.set('page_token', pageToken);
      const data = await get('/wiki/v2/spaces/' + branch.spaceId + '/nodes?' + params);
      const page = z
        .object({
          items: z.array(nodeSchema).max(50),
          has_more: z.boolean(),
          page_token: z.string().nullable().optional(),
        })
        .safeParse(data);
      if (!page.success || (page.data.has_more && !cursor.safeParse(page.data.page_token).success))
        throw unavailable();
      const nodes = page.data.items;
      if (nodes.some((node) => node.space_id !== branch.spaceId || node.parent_node_token !== parent))
        throw denied();
      // The parent may have left the authorized subtree while its remote listing was in flight.
      await resolve(parent);
      return {
        nodes: nodes.filter((node) => node.node_type === 'origin'),
        next: page.data.has_more ? page.data.page_token! : null,
      };
    },
    async read(id: string) {
      const node = await resolve(id);
      const url = branch.siteOrigin + '/wiki/' + node.node_token;
      if (node.obj_type !== 'docx') return { title: node.title, url, text: null, objectType: node.obj_type };
      const data = await get('/docx/v1/documents/' + node.obj_token + '/raw_content');
      if (typeof data?.content !== 'string' || !data.content.isWellFormed()) throw unavailable();
      // Check again after reading to discard content if the source moved or changed object during the request.
      const current = await resolve(id);
      if (current.obj_type !== node.obj_type || current.obj_token !== node.obj_token) throw denied();
      return { title: current.title, url, text: data.content as string, objectType: node.obj_type };
    },
  };
}
