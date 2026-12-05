import { z } from 'zod';
import type { PublicModelSnapshot } from '@/lib/workbench/model-connections/contracts';
import type { LoadedSkill } from '@/lib/workbench/library/skill-loading/contracts';
import type { AgentStage } from '@/lib/workbench/agents/contracts';

const plain = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((v) => v.isWellFormed() && !v.includes('\0'));
export const maxRounds = 2;
export const eventCursor = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})$/)
  .refine((v) => v.length < 19 || v <= '9223372036854775807');
export const cardSchema = z.strictObject({
  question: plain(220),
  fields: z
    .array(
      z.strictObject({
        label: plain(80),
        options: z
          .array(plain(80))
          .min(2)
          .max(6)
          .refine((values) => new Set(values).size === values.length)
          .optional(),
      }),
    )
    .min(1)
    .max(3),
});
export type Card = z.infer<typeof cardSchema>;
export const decision = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('reply'),
    cardId: eventCursor.refine((v) => v !== '0'),
    values: z.array(plain(400)).min(1).max(3),
  }),
  z.strictObject({ action: z.literal('redo'), reason: plain(800), requestId: z.uuid() }),
]);
export type Decision = z.infer<typeof decision>;
export type Source = {
  title: string;
  reference: string;
  href?: string;
  excerpt?: string;
  sha256?: string;
  digestOf?: 'content' | 'excerpt';
};
const count = z.number().int().nonnegative();
// The event store and browser receive only these counters, even if PI extends its event.
export const compactionCounts = z.object({
  originalInputTokens: count,
  preparedInputTokens: count,
  inputBudgetTokens: count,
  removedReasoningMessages: count,
  summarizedToolResults: count,
  droppedGroups: count,
});
export type ChatEvent =
  | { type: 'skills_loaded'; skills: LoadedSkill[] }
  | ({ type: 'context_compacted'; stage: AgentStage; turn: number } & z.infer<typeof compactionCounts>)
  | {
      type: 'model';
      stage: AgentStage;
      turn: number;
      model: string;
      attempt: number;
      connection?: PublicModelSnapshot;
      imageInput?: 'thumbnails' | 'text_route' | 'cost_limit';
    }
  | { type: 'text' | 'thought'; stage: AgentStage; turn: number; text: string }
  | { type: 'outcome'; sha256: string }
  | { type: 'tool'; name: string; success: boolean; sources: Source[] }
  | { type: 'clarification'; card: Card }
  | { type: 'reply'; cardId: string; values: string[] }
  | { type: 'redo'; originalId: string; originalSeq: number; reason: string }
  | {
      type: 'usage';
      stage: AgentStage;
      turn: number;
      model: string;
      tokens: number;
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
      reportedModel?: string;
    };
export type Entry = { id: string; round: number; payload: ChatEvent; at: string };
export type EventPage = {
  entries: Entry[];
  more: boolean;
  status: string;
  waiting: boolean;
  agentId: string;
  version: number;
};
export type ChatExecution = {
  /** Worker-issued lease for this turn's explicitly selected original files. */
  attachmentClaim?: string;
  /** Issued only for a turn with an explicit thumbnail grant. */
  visionClaim?: string;
  emit: (event: ChatEvent) => Promise<void>;
  round: number;
  answers: { card: Card; values: string[] }[];
  redo?: { reason: string; originalAnswer: string };
};
