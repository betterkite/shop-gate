import { z } from 'zod';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { dailyFile, maxDailyProducts, type DailyFile } from './contracts';

const token = z.string().regex(/^[A-Za-z0-9_.~:+/=-]{1,256}$/);
const reportPage = dailyFile.safeExtend({
  snapshot: token.optional(),
  cursor: token.nullish(),
  nextCursor: token.nullish(),
});
export const fetchLimits = { pages: 320, pageBytes: 32768, totalBytes: 8 * 1024 * 1024, products: maxDailyProducts } as const;
type Query = Pick<DailyFile, 'store' | 'site' | 'day'>;
type ReadPage = (input: string, operationId: string) => Promise<{ text: string }>;

export async function fetchDaily(query: Query, requestId: string, read: ReadPage, signal: AbortSignal) {
  const { store, site, day } = query;
  const products: DailyFile['products'] = [];
  const spus = new Set<string>();
  const cursors = new Set<string>();
  let bytes = 0;
  let cursor: string | undefined;
  let snapshot: string | undefined;
  let source: string | undefined;
  for (let page = 1; page <= fetchLimits.pages; page++) {
    signal.throwIfAborted();
    // Page one retains the original query and operation ID for existing providers and cached reads.
    const input = JSON.stringify({ store, site, day, ...(cursor && { snapshot, cursor }) });
    const operationId = page === 1 ? requestId : 'marketplace:' + requestId + ':page:' + page;
    const { text } = await read(input, operationId);
    signal.throwIfAborted();
    const size = Buffer.byteLength(text, 'utf8');
    bytes += size;
    if (size > fetchLimits.pageBytes || bytes > fetchLimits.totalBytes)
      throw new WorkbenchProblem(413, '日报分页结果超过读取字节上限。');
    let value: unknown;
    try { value = JSON.parse(text); }
    catch { throw new WorkbenchProblem(502, '数据源返回的日报格式无法读取。'); }
    const row = reportPage.parse(value);
    if (row.store !== store || row.site !== site || row.day !== day)
      throw new WorkbenchProblem(409, '返回的店铺、站点或业务日期与请求不一致。');
    if (page === 1) { source = row.source; snapshot = row.snapshot; }
    if (row.source !== source || row.snapshot !== snapshot || (row.nextCursor && !snapshot))
      throw new WorkbenchProblem(409, '分页日报的来源或快照缺失或已变更。');
    if (row.cursor != null && row.cursor !== cursor)
      throw new WorkbenchProblem(409, '数据源返回了与请求不符的游标。');
    if (products.length + row.products.length > fetchLimits.products)
      throw new WorkbenchProblem(413, '整份日报最多允许一万个商品。');
    for (const product of row.products) {
      if (spus.has(product.spu)) throw new WorkbenchProblem(409, '分页日报中出现重复的商品编号。');
      spus.add(product.spu);
      products.push(product);
    }
    if (!row.nextCursor) return { file: { store, site, day, source: row.source, products }, snapshot };
    if (cursors.has(row.nextCursor) || !row.products.length)
      throw new WorkbenchProblem(409, '数据源重复返回游标或分页没有进展。');
    cursors.add(row.nextCursor);
    cursor = row.nextCursor;
  }
  throw new WorkbenchProblem(413, '日报超过允许读取的页数。');
}
