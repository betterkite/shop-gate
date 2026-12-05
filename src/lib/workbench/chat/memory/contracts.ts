import { z } from 'zod';
import { PERSONAL_MEMORY_PREFERENCE_KEYS } from '@/lib/platform/memory/candidate-types';
import { workspaceId } from '@/lib/workbench/projects/contracts';

export const keys = [...PERSONAL_MEMORY_PREFERENCE_KEYS, 'research.context'] as const;
export const labels: Record<(typeof keys)[number], string> = {
  'output.answer_style': '回答结构',
  'output.detail_level': '详略偏好',
  'output.visual_style': '展示方式',
  'analysis.risk_style': '风险表达',
  'analysis.default_period': '分析周期',
  'analysis.evidence_style': '证据偏好',
  'research.context': '工作背景',
};
const text = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((v) => v.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v));
export const params = z.strictObject({ workspace_id: workspaceId, chat_id: z.uuid() });
export const edit = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('toggle'), enabled: z.boolean() }),
  z.strictObject({
    action: z.literal('remember'),
    id: z.uuid(),
    key: z.enum(keys),
    value: text,
    turn: z.uuid().nullable(),
  }),
  z.strictObject({
    action: z.literal('edit'),
    id: z.uuid(),
    revision: z.number().int().positive(),
    key: z.enum(keys),
    value: text,
  }),
  z.strictObject({ action: z.literal('delete'), id: z.uuid(), revision: z.number().int().positive() }),
]);
export type MemoryCommand = z.infer<typeof edit>;
export type MemoryKey = (typeof keys)[number];
export interface MemoryRow {
  id: string;
  key: MemoryKey;
  value: string;
  revision: number;
  sourceChat: string;
  sourceTurn: string | null;
  seq: number | null;
  updatedAt: Date | string;
}
export interface MemoryView {
  name: string;
  accountEnabled: boolean;
  chatEnabled: boolean;
  shared: boolean;
  rows: MemoryRow[];
  sources: { id: string; seq: number; question: string }[];
}
