import { randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { agentResultSchema } from '@/lib/bi/agent/browser';
import { BiEvidenceScope, BiEvidenceTable } from './BiAssistantEvidence';

function result(query: Record<string, unknown>, metadata: Record<string, unknown> = {}) {
  return agentResultSchema.parse({ evidence_id: randomUUID(), page: 1, total: 0, page_size: 20, rows: [],
    metadata: { workspace_id: 'account:store', dataset_id: 'shop-demo', version: 2,
      range: { start: '2026-09-01', end: '2026-09-09', refund_basis: 'occurred' }, ...metadata },
    query: { dimension: 'product', metrics: ['net_sales'], ...query } });
}

describe('scope shown with each saved BI answer', () => {
  it('uses the original evidence period and business filters even when no rows matched', () => {
    const data = result({ store_ids: ['A'], product_ids: ['P1', 'P2'], category: '夏装', refund_type: 'return',
      search: '棉', group_condition: 'missing_cost', condition_grain: 'sku', condition_start: '2026-08-01', condition_end: '2026-08-31',
      report: { report_type: 'products', search: '亚麻' } }, { filters_verified: true, data_cutoff: '2026-09-10' });
    const html = renderToStaticMarkup(createElement(BiEvidenceScope, { data }));
    for (const text of ['2026-09-01 至 2026-09-09', '数据版本 2', '数据截至 2026-09-10', '实际发生日期', '店铺编号：A',
      '商品编号：P1、P2', '商品类目：夏装', '商品搜索词：棉', '退货退款', '付款时缺少规格成本',
      '2026-08-01 至 2026-08-31', '商品利润表', '报表搜索词：亚麻']) expect(html).toContain(text);
    expect(renderToStaticMarkup(createElement(BiEvidenceTable, { data }))).toContain('没有符合条件的记录');
  });
  it('distinguishes a verified unfiltered query from an older snapshot without a filter receipt', () => {
    const html = (verified: boolean) => renderToStaticMarkup(createElement(BiEvidenceScope,
      { data: result({}, verified ? { filters_verified: true } : {}) }));
    expect(html(true)).toContain('包含全部经营对象');
    expect(html(false)).toContain('历史记录');
    expect(html(false)).not.toContain('取数时已核对');
  });
});
