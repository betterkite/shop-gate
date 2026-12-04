import { savedSelectionSchema } from './selection-contracts';
import { z } from 'zod';
import { biAgentFiltersSchema, biAgentIdentifier, biAgentPageScopeSchema, biAgentSubmissionSchema } from './contracts';
import { biAgentAnswerSchema, biAgentQuerySchema, biMetric, biDimension, BI_AGENT_CHART_MAX_ROWS } from './result-contracts';
import { definitionEvidenceSchema } from './metric-contracts';
import { ledgerRowSchema } from '../overview-contracts';

const count = z.number().int().nonnegative();
const pagination = { total: count, page: z.number().int().positive(), page_size: z.literal(20) };
const run = z.object({ id: z.string().uuid(), status: z.string(), version: count, createdAt: z.string(),
  finishedAt: z.string().nullable(), cancelRequestedAt: z.string().nullable(), errorCode: z.string().nullable() });
const question = z.object({ id: z.string().uuid(), idempotencyKey: biAgentIdentifier.optional(), instruction: z.string(), model: z.string(), datasetVersion: count,
  evidenceSelection: savedSelectionSchema.nullish(), pageScope: biAgentPageScopeSchema, createdAt: z.string(), runs: z.array(run) });
export const agentAvailabilitySchema = z.object({ workspace_id: biAgentIdentifier, can_run: z.boolean(),
  worker_available: z.boolean(), models: z.array(z.object({ id: biAgentSubmissionSchema.shape.model, name: z.string() })) });
export const agentConversationsSchema = z.object({ ...pagination, workspace_id: biAgentIdentifier, dataset_id: biAgentIdentifier,
  rows: z.array(z.object({ id: z.string().uuid(), title: z.string(), version: count, createdAt: z.string() })) });
export const agentQuestionsSchema = z.object({ ...pagination, rows: z.array(question), conversation: z.object({
  id: z.string().uuid(), title: z.string(), version: count, scope: z.object({ datasetId: biAgentIdentifier, workspaceId: biAgentIdentifier }) }) });
export const agentAcceptedSchema = z.object({ conversation_id: z.string().uuid(), conversation_version: count,
  replayed: z.boolean(), request: question });
export const BI_READ_LABELS = { metric_dictionary: '查阅指标说明', query_ledger: '查询经营账本', read_result_page: '查看明细分页' };
export const agentAnswerSchema = z.object({ status: z.string(), dataset_id: biAgentIdentifier.optional(),
  method: z.object({ title: z.string(), version: z.string(), guidance: z.string(), uri: z.string() }).nullish(),
  reads: z.array(z.enum(['metric_dictionary', 'query_ledger', 'read_result_page'])).optional(), dataset_version: count.optional(),
  page_scope: biAgentPageScopeSchema.optional(), answer: biAgentAnswerSchema.nullable(),
  definitions: definitionEvidenceSchema.nullable().optional(),
}).refine((value) => value.answer?.definition_source_id
  ? value.definitions?.source_id === value.answer.definition_source_id
    && value.definitions.metrics.length === value.answer.definition_ids.length
    && value.definitions.metrics.every((metric) => (value.answer!.definition_ids as readonly string[]).includes(metric.id))
  : !value.definitions);
export const agentResultSchema = z.object({ ...pagination, evidence_id: z.string().uuid(),
  query: z.object({ ...biAgentFiltersSchema.shape, dimension: biDimension, metrics: z.array(biMetric),
    report: biAgentPageScopeSchema.shape.report, hypothetical_unit_cost_cny: biAgentQuerySchema.shape.hypothetical_unit_cost_cny }),
  metadata: z.object({ workspace_id: biAgentIdentifier, dataset_id: biAgentIdentifier, version: count,
    filters_verified: z.literal(true).optional(), data_cutoff: z.string().nullable().optional(),
    range: z.object({ start: z.string().nullable(), end: z.string().nullable(), refund_basis: z.enum(['payment', 'occurred']) }) }),
  rows: z.array(ledgerRowSchema).max(20) });
export const agentChartSchema = agentResultSchema.omit({ page: true, page_size: true, rows: true }).extend({
  state: z.enum(['complete', 'table_only']), rows: z.array(ledgerRowSchema).max(BI_AGENT_CHART_MAX_ROWS),
}).refine((v) => v.state === 'complete' ? v.rows.length === v.total : v.rows.length === 0);
export const ACTIVE_AGENT_STATUSES = ['pending', 'running', 'waiting', 'reconciling', 'candidate_complete'];
export const AGENT_STATUS_LABELS: Record<string, string> = { pending: '等待处理', running: '正在分析', waiting: '等待继续',
  reconciling: '正在恢复状态', candidate_complete: '正在核验答案', completed: '分析完成', failed: '分析未完成，请重新提问',
  interrupted: '分析已中断，请重新提问', cancelled: '已取消', budget_exceeded: '已达到本次分析预算，请缩小问题范围' };
export const AGENT_METRIC_LABELS: Record<z.infer<typeof biMetric>, string> = {
  sales_amount: '付款成交金额（元）', refund_amount: '退款金额（元）', net_sales: '净销售额（元）', order_count: '付款订单数（笔）',
  average_order_value: '付款客单价（元/笔）', standard_quantity: '标准规格数量', product_cost: '商品成本（元）',
  refund_event_count: '已完成退款笔数', refund_order_count: '发生退款的订单数', refund_cost_recovery: '退款冲回的商品成本（元）',
  expense_amount: '费用（元）', contribution_profit: '经营贡献利润（元）', accounted_contribution: '已核算经营贡献（元）',
  contribution_margin: '经营贡献利润率（%）', refund_ratio: '退款金额占比（%）', accounted_revenue: '已核算收入（元）', coverage_ratio: '核算覆盖比例（%）',
  selling_channels: '发生付款的平台数', selling_stores: '发生付款的店铺数', average_unit_price: '平均单位售价（元/标准单位）',
  platform_expense: '平台费用（元）', packaging_expense: '包装费用（元）', logistics_expense: '物流费用（元）',
  advertising_expense: '广告费用（元）', other_expense: '其他费用（元）', known_unallocated_expenses: '已知未分摊费用（元）',
  weighted_unit_cost: '历史加权单位成本（元/标准单位）', costed_quantity: '有成本依据的标准销量',
};
export class AgentRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}
export async function readAgent<T>(params: Record<string, string>, schema: z.ZodType<T>, options: RequestInit = {}) {
  const response = await fetch(`/api/bi/assistant?${new URLSearchParams(params)}`, { ...options,
    cache: 'no-store', credentials: 'same-origin', headers: { ...(options.body ? {
      'content-type': 'application/json', 'x-shopgate-request': 'same-origin' } : {}), ...options.headers } });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.success !== true) {
    const known = typeof body?.error === 'string' && /^(BI_AGENT_|QUOTA_)/.test(body.error);
    throw new AgentRequestError(known && typeof body.message === 'string' && body.message.length <= 300 ? body.message
      : '经营助手暂不可用，请稍后重试；经营数据页面仍可查看。', response.status, known ? body.error : undefined);
  }
  const parsed = schema.safeParse(body.data);
  if (!parsed.success) throw new Error('分析结果格式不完整，请刷新后重试。');
  return parsed.data;
}
