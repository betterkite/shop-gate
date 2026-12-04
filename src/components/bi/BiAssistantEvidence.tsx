import React from 'react';
import type { z } from 'zod';
import { CHOICE_LABELS, decimalLabel } from '@/lib/bi/data-contracts';
import { DIMENSION_LABELS } from '@/lib/bi/overview-contracts';
import { AGENT_METRIC_LABELS, type agentResultSchema } from '@/lib/bi/agent/browser';
import type { definitionEvidenceSchema } from '@/lib/bi/agent/metric-contracts';
import { entityFields } from '@/lib/bi/agent/selection-contracts';
import { PRODUCT_CONDITIONS } from '@/lib/bi/sections';
import { REPORT_NAMES } from '@/lib/bi/report-config';
import { displayBiQuality } from '@/lib/bi/agent/presentation';

export function BiDefinitionEvidence({ evidence, open, onOpenChange }: { evidence: z.infer<typeof definitionEvidenceSchema>; open?: boolean; onOpenChange?: (open: boolean) => void }) {
  const dimensions: Record<string, string> = { overall: '全部范围', ...DIMENSION_LABELS };
  return <details className="rounded-lg border border-border p-3" open={open}><summary onClick={onOpenChange ? (event) => { event.preventDefault(); onOpenChange(!open); } : undefined} className="cursor-pointer text-sm font-medium">查看指标说明依据</summary>
    <p className="mt-3 text-xs text-muted-foreground">来自系统指标说明，保留回答时的版本。记录时间：{evidence.recorded_at.replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')}。</p>
    {evidence.metrics.map((metric) => <section key={metric.id} className="mt-4 space-y-2 text-sm">
      <h4 className="font-medium">{metric.name}</h4><dl className="space-y-2">
        {[['计算方法', metric.formula], ['单位', metric.unit], ['缺少数据时', metric.missing_policy],
          ['数据来源', metric.source], ['汇总方式', metric.aggregation],
          ['可查看范围', metric.dimensions.map((dimension) => dimensions[dimension] ?? '其他范围').join('、')]]
          .filter(([, value]) => value).map(([label, value]) => <div key={label}><dt className="text-muted-foreground">{label}</dt><dd className="mt-1 whitespace-pre-wrap break-words">{value}</dd></div>)}
      </dl></section>)}
  </details>;
}

export function BiEvidenceScope({ data }: { data: z.infer<typeof agentResultSchema> }) {
  const { metadata, query } = data;
  const { start, end, refund_basis: basis } = metadata.range;
  const dates = start && end ? `${start} 至 ${end}` : start ? `${start} 起` : end ? `截至 ${end}` : '暂无经营日期';
  const details: string[] = [];
  for (const [dimension, field] of Object.entries(entityFields)) {
    const ids = query[field];
    if (ids.length) details.push(`${DIMENSION_LABELS[dimension as keyof typeof entityFields]}编号：${ids.join('、')}`);
  }
  if (query.category !== undefined) details.push(`商品类目：${query.category || '空白类目'}`);
  if (query.search) details.push(`商品搜索词：${query.search}`);
  if (query.group_condition) {
    const grain = query.condition_grain ? DIMENSION_LABELS[query.condition_grain] : '商品';
    details.push(`${grain}筛选：${PRODUCT_CONDITIONS[query.group_condition]}（${query.condition_start} 至 ${query.condition_end}）`);
  }
  if (query.refund_type) details.push(`退款类型：${CHOICE_LABELS[query.refund_type]}`);
  if (query.refund_search) details.push(`退款搜索词：${query.refund_search}`);
  if (query.refund_reason_id) details.push(`退款原因编号：${query.refund_reason_id}`);
  if (query.report) {
    details.push(`报表：${REPORT_NAMES[query.report.report_type]}`);
    if (query.report.search) details.push(`报表搜索词：${query.report.search}`);
  }
  if (query.hypothetical_unit_cost_cny !== undefined) details.push(`试算单位成本：${query.hypothetical_unit_cost_cny} 元`);
  return <div className="mt-3 space-y-1 text-xs leading-5 text-muted-foreground">
    <p>{dates} · 数据版本 {metadata.version}{metadata.data_cutoff && ` · 数据截至 ${metadata.data_cutoff}`}</p>
    <p>{basis === 'payment' ? '退款按原订单付款日期统计。' : '退款按实际发生日期统计。'}</p>
    <p>{metadata.filters_verified ? '取数时已核对筛选条件。' : '历史记录保留了提问时的查询条件。'}</p>
    {details.length ? <ul aria-label="查询范围" className="list-inside list-disc break-words">
      {details.map((detail) => <li key={detail}>{detail}</li>)}
    </ul> : <p>{metadata.filters_verified ? '所选期间内包含全部经营对象。' : '这份历史记录中没有其他筛选条件。'}</p>}
  </div>;
}

export function BiEvidenceTable({ data, selected = [], onToggle, compare = false }: { data: z.infer<typeof agentResultSchema>;
  selected?: number[]; compare?: boolean; onToggle?: (position: number) => void }) {
  const selectionLabel = compare ? '加入对比' : '选入追问';
  if (data.total === 0) return <p className="mt-3 text-sm text-muted-foreground">此范围没有符合条件的记录。</p>;
  if (data.rows.length === 0) return <p className="mt-3 text-sm text-muted-foreground">此页没有记录，请选择其他页码。</p>;
  return <div className="mt-3 overflow-x-auto"><table className="w-full text-sm"><thead><tr>
    {onToggle && <th className="whitespace-nowrap p-2 text-left">{selectionLabel}</th>}
    <th className="min-w-36 whitespace-nowrap p-2 text-left">对象 / 日期</th>
    {data.query.metrics.map((m) => <th key={m} className="whitespace-nowrap p-2 text-right">{AGENT_METRIC_LABELS[m]}</th>)}
  </tr></thead><tbody>{data.rows.map((r, i) => <tr key={r.key} className="border-t border-border">
    {onToggle && <td className="p-2">{(compare || r.key !== '__unattributed__') && <input type="checkbox" aria-label={`${selectionLabel}：${r.name}`}
      checked={selected.includes((data.page - 1) * 20 + i + 1)} onChange={() => onToggle((data.page - 1) * 20 + i + 1)} />}</td>}
    <td className="min-w-36 p-2">{r.name}
    {r.key === '__unattributed__' && <p className="mt-1 text-xs text-muted-foreground">未归属项，可能包含待映射交易及费用，不属于单个商品或店铺。</p>}
    {displayBiQuality(r.quality).length > 0 && <div className="mt-2 text-xs"><p className="font-medium text-muted-foreground">待核算原因</p>
      <ul className="mt-2 space-y-1">{displayBiQuality(r.quality).map(({ key, label, count }) => <li key={key}>{label}：{count} 项</li>)}</ul>
      <p className="mt-2 text-muted-foreground">同一条记录可能有多项缺失，请分别查看，不能把这些条数相加。</p>
    </div>}</td>
    {data.query.metrics.map((m) => <td key={m} className="whitespace-nowrap p-2 text-right tabular-nums">{decimalLabel(r.metrics[m], ['contribution_margin', 'refund_ratio', 'coverage_ratio'].includes(m))}</td>)}
  </tr>)}</tbody></table></div>;
}
