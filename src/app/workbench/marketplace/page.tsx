import { headers } from 'next/headers';
import Link from 'next/link';
import { requireWorkbenchAccess, recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { prisma } from '@/lib/db/client';
import { dailyReportConnections } from '@/lib/workbench/connections/store';
import { windowInput } from '@/lib/workbench/marketplace/contracts';
import { availableStores, marketplaceReport } from '@/lib/workbench/marketplace/store';
import { ImportReport } from './import';
import { MarketplaceTrend } from './trend';

export const metadata = { title: '跨境电商运营看板 · Shop Gate' };
const panel = 'rounded-xl border bg-card p-5';
const field = 'rounded-md border bg-background px-3 py-2';
const fmt = (v: number) => v.toLocaleString('zh-CN');
const pct = (v: number | null) => (v === null ? '无可用分母' : (v * 100).toFixed(2) + '%');
type Params = {
  workspace_id?: string;
  store?: string;
  site?: string;
  scope?: string;
  end?: string;
  days?: string;
  page?: string;
};
export default async function Marketplace({ searchParams }: { searchParams: Promise<Params> }) {
  const params = await searchParams;
  try {
    const auth = await requireWorkbenchAccess(await headers(), params.workspace_id);
    const ws = auth.workspaceId,
      stores = await availableStores(ws);
    let canEdit = true;
    try {
      await recheckWorkbenchActor(ws, auth.actorId, 'edit');
    } catch (error) {
      if (!(error instanceof WorkbenchProblem) || error.status !== 403) throw error;
      canEdit = false;
    }
    const personal = ws === 'account:' + auth.actorId;
    const [sources, project] = await Promise.all([
      canEdit ? dailyReportConnections(ws) : [],
      canEdit && !personal ? prisma.project.findUnique({ where: { id: ws }, select: { name: true } }) : null,
    ]);
    if (canEdit && !personal && !project) throw new WorkbenchProblem(404, '找不到这个工作空间。');
    const selected = params.scope
      ? stores.find((s) => JSON.stringify([s.store, s.site]) === params.scope)
      : params.store || params.site
        ? stores.find((s) => s.store === params.store && s.site === params.site)
        : stores[0];
    const query = selected
      ? windowInput.safeParse({
          ...selected,
          days: Number(params.days || 7),
          end: params.end || undefined,
          page: Number(params.page || 1),
        })
      : null;
    if (query && !query.success) throw new WorkbenchProblem(422, '请选择有效的日期、页码和统计天数。');
    const report = query?.success ? await marketplaceReport(ws, query.data) : null;
    const pageUrl = (page: number) =>
      '/workbench/marketplace?' +
      new URLSearchParams({
        workspace_id: ws,
        store: report!.store,
        site: report!.site,
        days: String(report!.days),
        end: report!.end,
        page: String(page),
      });
    return (
      <main key={ws} className="mx-auto max-w-6xl space-y-5">
        <h1 className="text-3xl font-semibold">跨境电商运营看板</h1>
        <p className="text-muted-foreground">按店铺和站点查看 Temu 完整日报，核对流量、订单和商品表现。</p>
        {canEdit && <ImportReport workspace={ws} teamName={project?.name ?? null} connections={sources} />}
        {stores.length > 0 && (
          <form className="flex flex-wrap items-end gap-4 text-sm">
            <input type="hidden" name="workspace_id" value={ws} />
            <label className="grid gap-1">
              店铺与站点
              <select
                className={field}
                name="scope"
                defaultValue={selected ? JSON.stringify([selected.store, selected.site]) : ''}
              >
                {stores.map((s) => {
                  const id = JSON.stringify([s.store, s.site]);
                  return (
                    <option value={id} key={id}>
                      {s.store} · {s.site}
                    </option>
                  );
                })}
              </select>
            </label>
            <label className="grid gap-1">
              统计天数
              <select className={field} name="days" defaultValue={params.days || '7'}>
                {[7, 14, 30].map((d) => (
                  <option key={d} value={d}>
                    {d} 天
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1">
              截至业务日（留空取最近有记录日期）
              <input className={field} type="date" name="end" defaultValue={params.end} />
            </label>
            <button className={field}>查看</button>
          </form>
        )}
        {!report ? (
          <p className={panel}>
            {stores.length ? '请选择当前空间已有的店铺和站点。' : '当前空间还没有导入 Temu 日报。'}
          </p>
        ) : (
          <>
            <p className="text-sm">
              {report.store} · {report.site}　{report.start} 至 {report.end}，已收到 {report.reported} /{' '}
              {report.days} 天日报。
            </p>
            <dl className="grid grid-cols-2 gap-3 lg:grid-cols-6">
              {[
                ['曝光次数', fmt(report.totals.impressions)],
                ['点击次数', fmt(report.totals.clicks)],
                ['订单数', fmt(report.totals.orders)],
                ['售出件数', fmt(report.totals.units)],
                ['点击率', pct(report.totals.clickRate)],
                ['点击成单率', pct(report.totals.orderRate)],
              ].map(([label, v]) => (
                <div className={panel} key={label}>
                  <dt className="text-sm text-muted-foreground">{label}</dt>
                  <dd className="mt-2 text-xl font-semibold">{report.reported ? v : '缺少日报'}</dd>
                </div>
              ))}
            </dl>
            <section className={panel}>
              <h2 className="mb-4 text-lg font-semibold">每日流量与成交</h2>
              <MarketplaceTrend rows={report.series} />
            </section>
            <section className={panel}>
              <h2 className="text-lg font-semibold">按商品款号（SPU）排名</h2>
              <p className="my-2 text-sm text-muted-foreground">
                按统计期内订单数从高到低排列。点击率为点击次数除以曝光次数，点击成单率为订单数除以点击次数。
              </p>
              <div className="overflow-x-auto">
                <table className="w-full whitespace-nowrap text-left text-sm">
                  <thead>
                    <tr>
                      {['商品', '商品编号', '曝光', '点击', '订单', '售出件数', '点击率', '点击成单率'].map(
                        (k) => (
                          <th className="p-2" key={k}>
                            {k}
                          </th>
                        ),
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {report.ranking.map((p) => (
                      <tr key={p.spu} className="border-t">
                        {[
                          p.name,
                          p.spu,
                          p.impressions,
                          p.clicks,
                          p.orders,
                          p.units,
                          pct(p.clickRate),
                          pct(p.orderRate),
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
              {!report.ranking.length && <p>本页没有商品记录。</p>}
              {(report.page > 1 || report.more) && (
                <nav aria-label="商品排行分页" className="mt-3 flex gap-4 text-sm text-primary">
                  {report.page > 1 && (
                    <Link scroll={false} href={pageUrl(report.page - 1)}>
                      上一页
                    </Link>
                  )}
                  <span>第 {report.page} 页</span>
                  {report.more && (
                    <Link scroll={false} href={pageUrl(report.page + 1)}>
                      下一页
                    </Link>
                  )}
                </nav>
              )}
            </section>
            <Link className="inline-block text-primary underline" href={'/workbench/marketplace/compare?' + new URLSearchParams({
              workspace_id: ws, store: report.store, site: report.site, days: String(report.days),
              ...(params.end ? { end: params.end } : {}),
            })}>对比两个周期，查看曝光增加但点击率下降的商品</Link>
            <details className={panel}>
              <summary>核对数据来源和缺报日期</summary>
              <ul className="mt-2 space-y-1 text-sm">
                {report.series.map((s) => (
                  <li key={s.day}>
                    {s.day}　{s.report ? s.report.source + ' · 第 ' + s.report.revision + ' 版' : '缺少日报'}
                  </li>
                ))}
              </ul>
            </details>
          </>
        )}
      </main>
    );
  } catch (error) {
    if (error instanceof WorkbenchProblem) return <p role="alert">{error.message}</p>;
    throw error;
  }
}
