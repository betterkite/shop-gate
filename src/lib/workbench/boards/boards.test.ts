import { randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { BiEvidenceTable } from '@/components/bi/BiAssistantEvidence';
import { boardMutation, boardsHref, cardDetailSchema } from './contracts';
import { csvRows, openCard } from './client';

const board = randomUUID(), id = randomUUID(), result = randomUUID(), run = randomUUID();
const value = cardDetailSchema.parse({
  workspace_id: 'account:mine', board_id: board, conversation_id: randomUUID(), question_page: 1,
  card: { id, title: '门店经营', width: 'half', dataset_id: 'sales', dataset_version: 1, result_id: result, run_id: run,
    total: 2, query: { dimension: 'store', metrics: ['net_sales', 'refund_ratio'] },
    metadata: { workspace_id: 'account:mine', dataset_id: 'sales', version: 1, range: { start: null, end: null, refund_basis: 'payment' } } },
  instruction: '对比门店', answer: { kind: 'answer', text: '见依据。', evidence_ids: [result] },
  page: 1, total: 2, page_size: 20,
  rows: [
    { key: 'A', name: '=零销售', metrics: { net_sales: '0.00', refund_ratio: null }, quality: {} },
    { key: '__unattributed__', name: '未归属', metrics: { refund_ratio: '0.0000' }, quality: {} },
  ],
});
afterEach(() => vi.unstubAllGlobals());

it('only accepts source references and explicitly scopes card permalinks', () => {
  const save = { action: 'save', board_id: board, title: '复盘', run_id: run, result_id: result, dataset_id: 'sales', dataset_version: 1 };
  expect(boardMutation.parse(save)).toEqual(save);
  for (const fields of [{ actor_id: 'other' }, { workspace_id: 'other' }, { rows: [] }, { metadata: {} }]) {
    expect(boardMutation.safeParse({ ...save, ...fields }).success).toBe(false);
  }
  expect(Object.fromEntries(new URL(boardsHref('account:mine', board, id), 'http://localhost').searchParams))
    .toEqual({ workspace_id: 'account:mine', board_id: board, card_id: id });
});

it('preserves absent values, actual zeros and unassigned rows in the comparison and safe CSV export', () => {
  const data = { ...value, evidence_id: result, metadata: value.card.metadata, query: value.card.query, page_size: 20 as const };
  const html = renderToStaticMarkup(createElement(BiEvidenceTable, { data, onToggle() {}, compare: true }));
  for (const label of ['0.00', '0.00%', '待核算', '加入对比：未归属']) expect(html).toContain(label);
  expect(csvRows(value)).toEqual(['"A","\'=零销售","0.00","待核算"\r\n', '"__unattributed__","未归属","待核算","0.00%"\r\n']);
});

it('rejects stale or incomplete scoped card responses before rendering or exporting', async () => {
  for (const data of [{ ...value, workspace_id: 'another' }, { ...value, board_id: randomUUID() },
    { ...value, card: { ...value.card, dataset_version: 10 } }, { ...value, answer: { ...value.answer, evidence_ids: [randomUUID()] } },
    { ...value, rows: [] }]) {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, data })));
    await expect(openCard(value.workspace_id, board, id, 1, '')).rejects.toThrow();
  }
});
