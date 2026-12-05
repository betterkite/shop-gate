import Link from 'next/link';
import { settledImageBills } from '@/lib/workbench/governance/image-settlements';
import { ManualImageBill } from './manual-image-bill';
import { CheckReceipt } from './audit';
import { outstandingImages } from '@/lib/workbench/governance/image-audit';
import { headers } from 'next/headers';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { policyView, requireOwner } from '@/lib/workbench/governance/store';
import { spaceUsage, dateRange, recentRange } from '@/lib/workbench/governance/usage';
import { PolicyForm } from './form';

export const metadata = { title: '空间预算与用量 · Shop Gate' };
const stages: Record<string, string> = { planning: '规划', execution: '执行', acceptance: '验收', studio: '应用工坊构建' };
const yuan = (v: number) => v.toLocaleString('zh-CN', { maximumFractionDigits: 6 });
export default async function Governance({
  searchParams,
}: {
  searchParams: Promise<{ workspace_id?: string; start?: string; end?: string; images_page?: string; bills_page?: string }>;
}) {
  const params = await searchParams,
    defaults = recentRange();
  try {
    const s = await requireWorkbenchAccess(await headers(), params.workspace_id);
    await requireOwner(s);
    const range = dateRange.safeParse({
      start: params.start ?? defaults.start,
      end: params.end ?? defaults.end,
    });
    if (!range.success) throw new WorkbenchProblem(422, '请选择起止顺序正确、跨度不超过一年的日期。');
    const imagePage = Number(params.images_page || 1);
    if (!Number.isSafeInteger(imagePage) || imagePage < 1 || imagePage > 100000)
      throw new WorkbenchProblem(422, '图片费用页码无效。');
    const pending = await outstandingImages(s.workspaceId, imagePage);
    const billPage = Number(params.bills_page || 1);
    if (!Number.isSafeInteger(billPage) || billPage < 1 || billPage > 100000)
      throw new WorkbenchProblem(422, '人工核销页码无效。');
    const history = await settledImageBills(s, billPage);
    const link = (p: number, b = billPage) =>
      '/workbench/governance?' +
      new URLSearchParams({ workspace_id: s.workspaceId, ...range.data, images_page: String(p), bills_page: String(b) }) +
      (b === billPage ? '#image-receipts' : '#image-bills');
    const policy = await policyView(s.workspaceId),
      usage = await spaceUsage(s.workspaceId, range.data);
    return (
      <main className="mx-auto max-w-5xl space-y-5">
        <h1 className="text-3xl font-semibold">空间预算与用量</h1>
        <section className="grid gap-3 sm:grid-cols-3">
          {[
            ['本月文本已用及预留', policy.tokens.toLocaleString() + ' 词元'],
            ['本月图片已用及预留', yuan(policy.images / 100) + ' 元'],
            ['资料已用及预留', (policy.storage / 1048576).toFixed(2) + ' MiB'],
          ].map(([label, value]) => (
            <div className="rounded-xl border bg-card p-4" key={label}>
              <p className="text-sm text-muted-foreground">{label}</p>
              <strong>{value}</strong>
            </div>
          ))}
        </section>
        <PolicyForm key={s.workspaceId + policy.revision} workspace={s.workspaceId} policy={policy} />
        <section className="space-y-3 rounded-xl border bg-card p-5">
          <h2 className="text-lg font-semibold">核对统计期的用量</h2>
          <form className="flex flex-wrap items-end gap-3 text-sm">
            <input type="hidden" name="workspace_id" value={s.workspaceId} />
            {(['start', 'end'] as const).map((k, i) => (
              <label key={k}>
                {i ? '结束日期' : '开始日期'}（UTC）
                <input
                  className="block rounded-md border bg-background p-2"
                  type="date"
                  name={k}
                  defaultValue={range.data[k]}
                  required
                />
              </label>
            ))}
            <button className="rounded border px-3 py-2">查询</button>
          </form>
          <p>
            文本运行 {usage.text.runs} 次，共记录 {usage.text.tokens.toLocaleString()} 词元。图片已确认{' '}
            {usage.image.attempts} 次，完成 {usage.image.completed} 张，已核实费用{' '}
            {yuan(usage.image.cents / 100)} 元，其中 {usage.image.zero} 次确认为零扣费，另有 {usage.image.unsettled} 次金额未知。
          </p>
          <p>总体缓存命中率 · {usage.cache.percent === null ? '暂无可计算的输入' : usage.cache.percent.toFixed(1)+'%'}
            {' · 命中 ' + usage.cache.hits.toLocaleString() + ' / 已知输入 ' + usage.cache.knownInput.toLocaleString() + ' Token'}
            {' · ' + usage.cache.knownCalls + ' 次有缓存记录的调用'}
          </p>
          <Link className="text-sm text-primary underline" href={'/workbench/evaluations?'+new URLSearchParams({workspace_id:s.workspaceId})}>查看评测运行与版本用量</Link>
          {usage.breakdown.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full whitespace-nowrap text-left text-sm">
                <thead>
                  <tr>
                    {[
                      '模型',
                      '阶段',
                      '调用',
                      '已记录输入 / 输出',
                      '缓存命中率',
                      '可核价的调用',
                      '估算费用（元）',
                    ].map((x) => (
                      <th key={x} className="p-2">
                        {x}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {usage.breakdown.map((r) => (
                    <tr key={r.model + '/' + r.stage} className="border-t">
                      {[
                        r.model,
                        stages[r.stage] ?? r.stage,
                        r.calls,
                        r.inputs.toLocaleString() + ' / ' + r.outputs.toLocaleString(),
                        r.cacheInputs
                          ? ((100 * r.cached) / r.cacheInputs).toFixed(1) +
                            '%（' +
                            r.cacheKnown +
                            ' 次有记录）'
                          : '缺少可计算的输入',
                        r.priced + ' / ' + r.calls,
                        r.priced ? yuan(r.estimatedYuan) : '缺少用量或费率',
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
          )}
          <p className="text-xs text-muted-foreground">
            统计使用运行开始日期和图片确认日期。缓存命中率只纳入服务商返回缓存计数的调用。较早的运行可能只有总词元数。
          </p>
        </section>
        <section id="image-receipts" className="space-y-3 rounded-xl border bg-card p-5">
          <h2 className="font-semibold">待核对的图片费用</h2>
          {!pending.rows.length && <p className="text-sm">本页没有待核对的费用。</p>}
          <ul className="divide-y">
            {pending.rows.map((r) => (
              <li className="space-y-1 py-2 text-sm" key={r.id}>
                <strong>
                  {r.actor} · {r.model}
                </strong>
                <p>
                  {r.at.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}（北京时间） · 已预留{' '}
                  {yuan(r.cap / 100)} 元
                  {r.disputed !== null ? ' · 回执金额 ' + yuan(r.disputed / 100) + ' 元，高于确认上限' : ''}
                </p>
                <p className="break-all">{r.provider} · 请求 {r.id}{r.upstreamId && ' · 上游请求 ' + r.upstreamId}</p>
                <ManualImageBill workspace={s.workspaceId} id={r.id} cap={r.cap} />
                <CheckReceipt ws={s.workspaceId} id={r.id} />
              </li>
            ))}
          </ul>
          {(pending.more || imagePage > 1) && (
            <nav className="flex gap-4 text-sm text-primary" aria-label="图片费用分页">
              {imagePage > 1 && (
                <Link scroll={false} href={link(imagePage - 1)}>
                  上一页
                </Link>
              )}
              {pending.more && (
                <Link scroll={false} href={link(imagePage + 1)}>
                  下一页
                </Link>
              )}
            </nav>
          )}
        </section>
        <section id="image-bills" className="space-y-3 rounded-xl border bg-card p-5">
          <h2 className="font-semibold">人工核销记录</h2>
          {!history.rows.length && <p className="text-sm">本页没有人工核销记录。</p>}
          <ul className="divide-y">
            {history.rows.map((r) => (
              <li key={r.id} className="space-y-1 break-all py-2 text-sm">
                <strong>{r.actualCents === 0 ? '确认零扣费' : '已核销 ' + yuan(r.actualCents / 100) + ' 元'} · {r.billLine}</strong>
                <p>{r.provider} · 请求 {r.id}{r.upstreamId && ' · 上游请求 ' + r.upstreamId} · 执行人 {r.actor}</p>
                <p>{r.reviewer}（{r.reviewedBy}） · {r.reviewedAt.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}（北京时间）</p>
                <p>核对依据 · {r.evidence}</p>
                {r.disputed !== null && <p>服务商曾报告超上限金额 {yuan(r.disputed / 100)} 元。</p>}
                {r.providerCents !== null && <p>
                  {r.providerCents === r.actualCents ? '供应商回执金额一致' : '迟到回执金额与人工记录不符'} · {r.providerReceipt} · {yuan(r.providerCents / 100)} 元
                </p>}
                {r.provider === 'gateway-v1' && <CheckReceipt ws={s.workspaceId} id={r.id} />}
              </li>
            ))}
          </ul>
          {(history.more || billPage > 1) && <nav className="flex gap-4 text-sm text-primary" aria-label="人工核销记录分页">
            {billPage > 1 && <Link scroll={false} href={link(imagePage, billPage - 1)}>上一页</Link>}
            {history.more && <Link scroll={false} href={link(imagePage, billPage + 1)}>下一页</Link>}
          </nav>}
        </section>
      </main>
    );
  } catch (error) {
    if (error instanceof WorkbenchProblem) return <p role="alert">{error.message}</p>;
    throw error;
  }
}
