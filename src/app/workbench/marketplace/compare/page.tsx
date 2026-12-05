import Link from 'next/link';
import { headers } from 'next/headers';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { compareTraffic } from '@/lib/workbench/marketplace/compare';
import { windowInput } from '@/lib/workbench/marketplace/contracts';

export const metadata = { title: '商品曝光与点击率对比 · Shop Gate' };
type Params = {
  workspace_id?: string;
  store?: string;
  site?: string;
  days?: string;
  end?: string;
  page?: string;
};

export default async function Compare({ searchParams }: { searchParams: Promise<Params> }) {
  const params = await searchParams;
  try {
    const { workspaceId } = await requireWorkbenchAccess(await headers(), params.workspace_id);
    const query = windowInput.safeParse({
      store: params.store,
      site: params.site,
      days: Number(params.days || 7),
      end: params.end || undefined,
      page: Number(params.page || 1),
    });
    if (!query.success) throw new WorkbenchProblem(422, '请从跨境运营看板选择店铺、站点和统计天数。');
    const result = await compareTraffic(workspaceId, query.data);
    const { periods, products } = result;
    const scope = {
      workspace_id: workspaceId,
      store: result.store,
      site: result.site,
      days: String(result.days),
    };
    const overview =
      '/workbench/marketplace?' + new URLSearchParams({ ...scope, ...(params.end && { end: params.end }) });
    const toPage = (page: number) =>
      '/workbench/marketplace/compare?' +
      new URLSearchParams({ ...scope, end: periods.currentEnd, page: String(page) });
    const pct = (rate: number) => (rate * 100).toFixed(2) + '%';
    return (
      <main className="mx-auto max-w-6xl space-y-5">
        <Link className="text-sm text-primary" href={overview}>
          返回跨境运营看板
        </Link>
        <h1 className="text-3xl font-semibold">哪些商品的曝光增加了，点击率却下降了？</h1>
        <p>
          {result.store} · {result.site}。上期 {periods.priorStart} 至 {periods.priorEnd}，本期{' '}
          {periods.currentStart} 至 {periods.currentEnd}。
        </p>
        {result.missing.length ? (
          <p className="rounded-lg border p-4">
            还缺 {result.missing.length} 天日报。补齐后可比较这两个周期。缺报日期为{' '}
            {result.missing.join('、')}。
          </p>
        ) : (
          <section className="space-y-3 rounded-xl border bg-card p-5">
            <p>比较两个周期都有曝光的商品，用周期总点击除以总曝光计算点击率，按曝光增加量从高到低排列。</p>
            {products.length ? (
              <div className="overflow-x-auto">
                <table className="w-full whitespace-nowrap text-left text-sm">
                  <thead>
                    <tr>
                      {['商品', '商品款号（SPU）', '上期曝光', '本期曝光', '上期点击率', '本期点击率'].map(
                        (t) => (
                          <th className="p-2" key={t}>
                            {t}
                          </th>
                        ),
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {products.map((p) => (
                      <tr className="border-t" key={p.spu}>
                        {[
                          p.name,
                          p.spu,
                          p.priorImpressions,
                          p.currentImpressions,
                          pct(p.priorRate),
                          pct(p.currentRate),
                        ].map((v, i) => (
                          <td className="p-2" key={i}>
                            {v}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p>本页没有符合条件的商品。</p>
            )}
            {(result.page > 1 || result.more) && (
              <nav aria-label="对比结果分页" className="flex gap-4 text-primary">
                {result.page > 1 && (
                  <Link scroll={false} href={toPage(result.page - 1)}>
                    上一页
                  </Link>
                )}
                <span>第 {result.page} 页</span>
                {result.more && (
                  <Link scroll={false} href={toPage(result.page + 1)}>
                    下一页
                  </Link>
                )}
              </nav>
            )}
          </section>
        )}
        <details className="rounded-xl border p-4">
          <summary>核对两个周期的日报来源</summary>
          <ul>
            {result.sources.map((row) => (
              <li key={row.day}>
                {row.day}　{row.source} · 第 {row.revision} 版
              </li>
            ))}
          </ul>
        </details>
      </main>
    );
  } catch (error) {
    if (error instanceof WorkbenchProblem) return <p role="alert">{error.message}</p>;
    throw error;
  }
}
