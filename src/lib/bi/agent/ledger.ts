import { hashPiAgentProvenance } from '@/lib/services/pi-agent-provenance';
import { reportSettings } from '../report-config';
import { metricCatalogSchema } from './metric-contracts';
import { signBiServiceClaims } from '../job-signatures';
import { recheckBiAgentSession, type BiAgentAuthority } from './authorization';
import { BiAgentProblem, biAgentFiltersSchema, biAgentPageScopeSchema, type BiAgentPageScope } from './contracts';

const ledgerFilters = biAgentFiltersSchema.extend({ refund_search: biAgentFiltersSchema.shape.refund_search.default('') });

// The cost service returns four decimal places. Keep all comparisons exact.
function normalizedUnitCost(value: string) {
  const [whole, fraction = ''] = value.split('.');
  return whole + '.' + fraction.padEnd(4, '0');
}

/** Server-only, fixed-purpose ledger calls; no model-provided URL or identity. */
export async function readBiAgentLedger(authority: BiAgentAuthority, datasetId: string,
  version: number, query: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  const current = await recheckBiAgentSession(authority.sessionId, authority.workspaceId, 'run');
  if (current.actorId !== authority.actorId) throw new Error('BI identity changed.');
  const base = new URL(process.env.SHOPGATE_COMMERCE_API_URL ?? '');
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password
      || base.search || base.hash || base.pathname !== '/') throw new Error('BI service is not configured.');
  const issuedAt = Math.floor(Date.now() / 1000);
  const token = signBiServiceClaims({ aud: 'shopgate-bi-v1', workspace_id: authority.workspaceId,
    dataset_id: datasetId, actor_id: authority.actorId, version, capabilities: ['ledger.read'],
    iat: issuedAt, exp: issuedAt + 120 });
  const simulation = query.dimension === 'cost_scenario';
  const { hypothetical_unit_cost_cny: unitCost, report, ...ledgerQuery } = query;
  const sku = Array.isArray(query.sku_ids) && query.sku_ids.length === 1 ? query.sku_ids[0] : undefined;
  const isReport = query.dimension === 'current_report' && report && typeof report === 'object';
  const response = await fetch(new URL(isReport ? '/api/v1/bi/reports/evidence' : simulation ? '/api/v1/bi/costs/simulate' : '/api/v1/bi/query', base), {
    method: 'POST', cache: 'no-store', redirect: 'error',
    signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(isReport ? { ...report as object, page:query.page,
      query:{...ledgerQuery, dimension:'overall', sort:'key'} } : simulation ? {query:{...ledgerQuery,dimension:'sku'}, sku_id:sku, unit_cost:unitCost} : ledgerQuery),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 409) throw new BiAgentProblem('BI_AGENT_CONFLICT', 409, '数据版本已变化，请刷新后重新提问。');
    throw new Error('BI query is unavailable or denied.');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('BI query returned no data.');
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > 2 * 1024 * 1024) { await reader.cancel(); throw new Error('BI result exceeds limit.'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  signal?.throwIfAborted();
  const result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
  const data = result?.data;
  if (result?.success !== true || !data || data.workspace_id !== authority.workspaceId
      || data.dataset_id !== datasetId || data.version !== version || data.accounting_revision !== version) {
    throw new Error('BI query returned a different scope or version.');
  }
  const applied = ledgerFilters.strict().safeParse(data.applied_filters);
  const expected = ledgerFilters.parse(query);
  if (!applied.success || hashPiAgentProvenance(applied.data) !== hashPiAgentProvenance(expected)
      || data.range?.refund_basis !== (query.refund_basis ?? 'payment')
      || (query.start !== undefined && data.range.start !== query.start)
      || (query.end !== undefined && data.range.end !== query.end)) {
    throw new BiAgentProblem('BI_AGENT_CONFLICT', 409, '这次取回的数据与所选筛选条件或日期不一致，请刷新后重新提问。');
  }
  if (isReport) {
    const settings = reportSettings.parse(report);
    if (data.report_type !== settings.report_type || data.report_search !== settings.search) {
      throw new BiAgentProblem('BI_AGENT_CONFLICT', 409, '这次取回的报表与所选报表或搜索词不一致，请重新提问。');
    }
  }
  const after = await recheckBiAgentSession(authority.sessionId, authority.workspaceId, 'run');
  if (after.actorId !== authority.actorId) throw new Error('BI identity changed.');
  signal?.throwIfAborted();
  if (simulation) {
    if (data.sku_id !== sku || typeof unitCost !== 'string' || typeof data.unit_cost_cny !== 'string'
        || data.unit_cost_cny !== normalizedUnitCost(unitCost) || !data.before || !data.after || !Array.isArray(query.metrics)) throw new Error('成本试算范围不一致。');
    const wanted = query.metrics as string[];
    const measures = (values: Record<string, unknown>) => Object.fromEntries(Object.entries(values).filter(([k]) => wanted.includes(k)));
    return { workspace_id: data.workspace_id, dataset_id: data.dataset_id, version: data.version,
      accounting_revision: data.accounting_revision, algorithm_version: data.algorithm_version, data_cutoff: data.data_cutoff,
      filters_verified: true, range: data.range, summary:{metrics:measures(data.before),quality:{}}, total:2, page:1, page_size:100,
      notes:['合计列展示原账本；试算行是假设成本下的结果。比较行不能相加。'],
      rows:[{key:'original',name:'原账本',metrics:measures(data.before),quality:{}},
        {key:'scenario',name:'试算（每'+data.unit+' '+data.unit_cost_cny+' 元）',metrics:measures(data.after),quality:{}}] };
  }
  return { ...data, filters_verified: true };
}

/** Resolve relative/default dates once, using the same authorized ledger as BI. */
export async function resolveBiAgentPage(authority: BiAgentAuthority, datasetId: string,
  version: number, page: BiAgentPageScope): Promise<BiAgentPageScope> {
  const { module, report, ...query } = page;
  const data = await readBiAgentLedger(authority, datasetId, version,
    { ...query, dimension: 'overall', page: 1, page_size: 20 });
  const range = data.range as { start?: unknown; end?: unknown; refund_basis?: unknown } | undefined;
  if (!range || range.refund_basis !== page.refund_basis) throw new Error('BI range is missing.');
  return biAgentPageScopeSchema.parse({ ...query, module, ...(report && {report}),
    start: range.start === null ? undefined : range.start,
    end: range.end === null ? undefined : range.end });
}

/** The same public dictionary used by BI, with directory-only service scope. */
export async function readBiAgentMetricCatalog(authority: BiAgentAuthority, signal: AbortSignal) {
  signal.throwIfAborted();
  const current = await recheckBiAgentSession(authority.sessionId, authority.workspaceId, 'run');
  if (current.actorId !== authority.actorId) throw new Error('BI identity changed.');
  const base = new URL(process.env.SHOPGATE_COMMERCE_API_URL ?? '');
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password
      || base.search || base.hash || base.pathname !== '/') throw new Error('BI service is not configured.');
  const iat = Math.floor(Date.now() / 1000);
  const token = signBiServiceClaims({ aud: 'shopgate-bi-directory-v1', workspace_id: authority.workspaceId,
    actor_id: authority.actorId, capabilities: ['datasets.read'], iat, exp: iat + 120 });
  const response = await fetch(new URL('/api/v1/bi/catalog', base), { method: 'GET', cache: 'no-store', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) { await response.body?.cancel(); throw new Error('Metric dictionary unavailable.'); }
  const reader = response.body?.getReader(); if (!reader) throw new Error('Missing metric dictionary.');
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read(); if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 256 * 1024) { await reader.cancel(); throw new Error('Metric dictionary too large.'); }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  if (data?.success !== true) throw new Error('Metric dictionary unavailable.');
  const rows = metricCatalogSchema.parse(data.data?.metrics);
  const after = await recheckBiAgentSession(authority.sessionId, authority.workspaceId, 'run');
  if (after.actorId !== authority.actorId) throw new Error('BI identity changed.');
  signal.throwIfAborted(); return rows;
}
