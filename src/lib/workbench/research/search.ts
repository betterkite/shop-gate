import { z } from 'zod';
import { limitedBody } from '../connections/bounded-text';
import type { Target } from '../connections/catalog';

export const braveSearchUrl = 'https://api.search.brave.com/res/v1/web/search';
export const querySchema = z.strictObject({ query: z.string().trim().min(1).max(240) });
const hit = z.object({ title: z.string(), url: z.string(), description: z.string().optional() });
const result = z.object({ web: z.object({ results: z.array(z.unknown()) }).optional() });

export async function searchWeb(target: Target, query: string, signal: AbortSignal, transport: typeof fetch) {
  if (target.url !== braveSearchUrl || !target.token) throw new Error('搜索服务尚未配置。');
  const endpoint = new URL(braveSearchUrl);
  endpoint.search = new URLSearchParams({
    q: querySchema.parse({ query }).query,
    count: '5',
    text_decorations: 'false',
    extra_snippets: 'false',
    result_filter: 'web',
    safesearch: 'moderate',
  }).toString();
  const response = await transport(endpoint, {
    method: 'GET',
    headers: { Accept: 'application/json', 'X-Subscription-Token': target.token },
    redirect: 'error',
    cache: 'no-store',
    signal,
  });
  if (!response.ok || response.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
    await response.body?.cancel();
    throw new Error('搜索服务请求未成功。');
  }
  const body = result.parse(JSON.parse(await limitedBody(response, 256 * 1024)));
  const sources = [];
  const seen = new Set<string>();
  for (const item of body.web?.results ?? []) {
    const parsed = hit.safeParse(item);
    if (!parsed.success || parsed.data.url.length > 2048 || !parsed.data.title.trim()) continue;
    const url = URL.parse(parsed.data.url);
    if (
      !url ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      seen.has(url.href)
    )
      continue;
    seen.add(url.href);
    sources.push({
      title: parsed.data.title.slice(0, 200),
      url: url.href,
      excerpt: (parsed.data.description ?? '').slice(0, 640),
    });
    if (sources.length === 5) break;
  }
  return JSON.stringify({ query, sources });
}
