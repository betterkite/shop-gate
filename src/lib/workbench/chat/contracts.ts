import { z } from 'zod';
import { attachmentSelection, type ChatAttachment } from './file-contracts';
import { identifier, limits, versionNumber } from '@/lib/workbench/agents/contracts';

export type Scope = { workspaceId: string; actorId: string };
export type TurnStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export const openTurn = (s: TurnStatus) => s === 'queued' || s === 'running';
export const statusLabels: Record<TurnStatus, string> = {
  queued: '已排队',
  running: '回答中',
  completed: '已回答',
  failed: '失败',
  cancelled: '已取消',
};
export interface ChatSummary {
  id: string;
  title: string;
  agentId: string;
  agentName: string;
  version: number;
  turnCount: number;
  goal?: string;
  acceptance?: string;
  intentRevision?: number;
  sharedId?: string | null;
}
export interface Turn {
  attachments?: ChatAttachment[];
  id: string;
  seq: number;
  question: string;
  answer: string | null;
  status: TurnStatus;
  error: string | null;
  createdAt: Date;
  finishedAt: Date | null;
}
export interface ChatPage {
  chat: ChatSummary;
  turns: Turn[];
  hasOlder: boolean;
  continuations?: {id: string; question: string; attachments?: ChatAttachment[]}[];
}
export interface FlowChoice {
  id: string;
  name: string;
  version: number;
}
export const selections = { question: '仅问题', reply: '仅回复', both: '问题与回复' } as const;
export type Selection = keyof typeof selections;

const ask = {
  attachments: attachmentSelection.optional(),
  request_id: z.uuid(),
  question: z
    .string()
    .max(limits.instruction)
    .refine((s) => s.trim().length > 0 && !s.includes('\0') && s.isWellFormed()),
};
export const mutation = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('start'), agent_id: identifier, version: versionNumber, ...ask }),
  z.strictObject({ action: z.literal('ask'), chat_id: z.uuid(), after_turn: versionNumber, ...ask }),
  z.strictObject({ action: z.literal('cancel'), chat_id: z.uuid(), turn_id: z.uuid() }),
  z.strictObject({
    action: z.literal('convert'),
    chat_id: z.uuid(),
    turn_id: z.uuid(),
    selection: z.enum(['question', 'reply', 'both']),
    flow_id: identifier,
    version: versionNumber,
  }),
]);
export type ChatAction = z.infer<typeof mutation>;
export type Ask = Extract<ChatAction, { action: 'start' | 'ask' }>;
export type Convert = Extract<ChatAction, { action: 'convert' }>;
export function chosenText(turn: Pick<Turn, 'question' | 'answer'>, selection: Selection) {
  if (selection === 'question') return turn.question;
  if (selection === 'reply') return turn.answer ?? '';
  return '问题\n' + turn.question + '\n\n回复\n' + (turn.answer ?? '');
}
