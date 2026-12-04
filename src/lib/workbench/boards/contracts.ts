import { z } from 'zod';
import { agentResultSchema } from '@/lib/bi/agent/browser';
import { biAgentIdentifier } from '@/lib/bi/agent/contracts';
import { biAgentAnswerSchema } from '@/lib/bi/agent/result-contracts';
import { ledgerRowSchema, ledgerTableSchema, overviewUrl } from '@/lib/bi/overview-contracts';

const id = z.string().uuid();
const title = z.string().trim().min(1).max(100).refine(value => !/[\u0000-\u001f\u007f]/u.test(value) && value.isWellFormed());
const visibility = z.enum(['private', 'workspace']);
const width = z.enum(['half', 'full']);
const source = {
  run_id: id, result_id: id, dataset_id: biAgentIdentifier, dataset_version: z.number().int().positive(),
};
const namedBoard = z.object({ id, title, visibility }).strict();
const boardId = { board_id: id };
const cardId = { ...boardId, card_id: id };
export const boardMutation = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), board: namedBoard }).strict(),
  z.object({ action: z.literal('save'), ...boardId, new_board: namedBoard.optional(), title, ...source }).strict(),
  z.object({ action: z.literal('rename'), ...boardId, title }).strict(),
  z.object({ action: z.literal('style'), ...cardId, title, width }).strict(),
  z.object({ action: z.literal('move'), ...cardId, adjacent_id: id, direction: z.enum(['up', 'down']) }).strict(),
]);
export type BoardMutation = z.infer<typeof boardMutation>;
export const boardSchema = z.object({ id, title, visibility });
export const cardSchema = z.object({ id, title, width, ...source, total: z.number().int().nonnegative(),
  query: agentResultSchema.shape.query, metadata: agentResultSchema.shape.metadata.extend({
    summary: ledgerTableSchema.shape.summary.pick({ metrics: true }).optional(),
  }) });
export const directorySchema = z.object({ workspace_id: biAgentIdentifier, boards: z.array(boardSchema), can_edit: z.boolean() });
export const boardDetailSchema = z.object({ workspace_id: biAgentIdentifier, board: boardSchema, cards: z.array(cardSchema) });
export const cardDetailSchema = z.object({
  workspace_id: biAgentIdentifier, ...boardId, card: cardSchema, answer: biAgentAnswerSchema, instruction: z.string(),
  conversation_id: id, question_page: z.number().int().positive(),
  page: z.number().int().positive(), total: z.number().int().nonnegative(), page_size: z.union([z.literal(20), z.literal(100)]),
  rows: z.array(ledgerRowSchema).max(100),
});
export const savedSchema = z.object({ workspace_id: biAgentIdentifier, board_id: id, card_id: id.optional() });
export type Board = z.infer<typeof boardSchema>;
export type Card = z.infer<typeof cardSchema>;
export type CardDetail = z.infer<typeof cardDetailSchema>;
export const dimensionNames: Record<Card['query']['dimension'], string> = {
  overall: '全局汇总', day: '按日', week: '按周', channel: '销售平台', store: '店铺', product: '商品', sku: '标准规格',
  listing: '平台商品', order: '订单', line: '订单明细', refund_event: '退款记录', refund_reason: '退款原因',
  refund_type: '退款类型', current_report: '经营报表', cost_scenario: '成本试算',
};
export function boardsHref(workspaceId: string, boardId?: string, cardId?: string) {
  const p = new URLSearchParams({ workspace_id: workspaceId });
  if (boardId) p.set('board_id', boardId);
  if (cardId) p.set('card_id', cardId);
  return '/workbench/boards?' + p;
}
export function evidenceHref(value: CardDetail) {
  return overviewUrl('/bi/assistant', { workspaceId: value.workspace_id, datasetId: value.card.dataset_id,
    conversationId: value.conversation_id, questionPage: value.question_page,
    assistantViews: [{ kind: 'evidence', run: value.card.run_id, result: value.card.result_id, open: true, page: 1 }] });
}
