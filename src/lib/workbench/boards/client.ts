import type { z } from 'zod';
import { AGENT_METRIC_LABELS } from '@/lib/bi/agent/browser';
import { decimalLabel } from '@/lib/bi/data-contracts';
import { csvCell } from '@/lib/bi/ranking-export';
import { boardDetailSchema, cardDetailSchema, directorySchema, savedSchema, type BoardMutation, type CardDetail } from './contracts';

async function request<T extends { workspace_id: string }>(workspace: string, params: Record<string, string>,
  schema: z.ZodType<T>, signal?: AbortSignal, body?: BoardMutation) {
  const url = '/api/workbench/boards?' + new URLSearchParams({ workspace_id: workspace, ...params });
  const res = await fetch(url, { cache: 'no-store', credentials: 'same-origin', signal,
    ...(body && { method: 'POST', headers: { 'content-type': 'application/json', 'x-shopgate-request': 'same-origin' },
      body: JSON.stringify(body) }) });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.success) throw new Error(payload?.message ?? '看板暂时无法读取，请稍后重试。');
  const parsed = schema.safeParse(payload.data);
  if (!parsed.success || parsed.data.workspace_id !== workspace) throw new Error('看板数据范围不一致，请刷新。');
  return parsed.data;
}
export const directory = (ws: string, signal?: AbortSignal) => request(ws, {}, directorySchema, signal);
export async function openBoard(ws: string, id: string, signal?: AbortSignal) {
  const value = await request(ws, { board_id: id }, boardDetailSchema, signal);
  if (value.board.id !== id || value.cards.some(c => c.metadata.workspace_id !== ws ||
    c.metadata.dataset_id !== c.dataset_id || c.metadata.version !== c.dataset_version)) throw new Error('看板依据范围不一致。');
  return value;
}
export async function openCard(ws: string, board: string, card: string, page: number, search: string,
  signal?: AbortSignal, pageSize: 20 | 100 = 20) {
  const data = await request(ws, { board_id: board, card_id: card, page: String(page), search, page_size: String(pageSize) },
    cardDetailSchema, signal);
  if (data.board_id !== board || data.card.id !== card || data.card.metadata.workspace_id !== ws ||
    data.card.dataset_id !== data.card.metadata.dataset_id || data.card.dataset_version !== data.card.metadata.version ||
    !data.answer.evidence_ids.includes(data.card.result_id) || data.page !== page || data.page_size !== pageSize ||
    data.rows.length !== Math.min(pageSize, Math.max(0, data.total - (page - 1) * pageSize))) {
    throw new Error('依据范围或分页不一致，请重新打开卡片。');
  }
  return data;
}
export const mutateBoard = (ws: string, command: BoardMutation) => request(ws, {}, savedSchema, undefined, command);

type Metric = keyof typeof AGENT_METRIC_LABELS;
export const isPercentage = (m: Metric) => ['refund_ratio', 'coverage_ratio', 'contribution_margin'].includes(m);
export function csvRows(detail: CardDetail) {
  return detail.rows.map(row => [csvCell(row.key, true), csvCell(row.name, true), ...detail.card.query.metrics.map(metric => {
    const raw = row.metrics[metric];
    if (raw == null) return csvCell('待核算');
    return csvCell(isPercentage(metric) ? decimalLabel(raw, true) : String(raw));
  })].join(',') + '\r\n');
}
export async function exportCard(detail: CardDetail, search: string, signal: AbortSignal) {
  const { card, workspace_id, board_id } = detail;
  const parts = ['\uFEFF' + ['编号', '对象 / 日期', ...card.query.metrics.map(m => AGENT_METRIC_LABELS[m])]
    .map(s => csvCell(s)).join(',') + '\r\n'];
  let written = 0;
  for (let page = 1; page === 1 || written < detail.total; page++) {
    const data = await openCard(workspace_id, board_id, card.id, page, search, signal, 100);
    if (data.card.result_id !== card.result_id || data.card.run_id !== card.run_id ||
      data.card.dataset_version !== card.dataset_version || data.total !== detail.total) throw new Error('导出期间依据已变化。');
    parts.push(...csvRows(data));
    written += data.rows.length;
  }
  signal.throwIfAborted();
  return new Blob(parts, { type: 'text/csv;charset=utf-8' });
}
