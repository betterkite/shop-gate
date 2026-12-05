import { z } from 'zod';

const field = (length: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(length)
    .refine((v) => v.isWellFormed() && !v.includes('\0'));
const briefField = (length: number) =>
  field(length).refine(
    (v) => !/\/(?:api\/)?workbench\/(?:chat|shared-chat)(?:[/?#\s]|$)/iu.test(v),
    '请用摘录交接对话内容。',
  );
export const pinKey = z.strictObject({
  kind: z.enum(['library', 'project']),
  id: z.string().regex(/^[a-zA-Z0-9_.:-]{1,191}$/),
  version: z.number().int().positive().max(2147483647),
});
export type PinKey = z.infer<typeof pinKey>;
export type Pinned = PinKey & { title: string; digest: string };
export type Evidence = { seq: number; question: string; answer: string };
export const command = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('send'),
    id: z.uuid(),
    chatId: z.uuid(),
    recipientId: field(191),
    goal: briefField(350),
    nextStep: briefField(500),
    acceptance: briefField(350),
    days: z.union([z.literal(1), z.literal(3), z.literal(7)]),
    evidenceHash: z.string().regex(/^[a-f0-9]{64}$/),
    pins: z
      .array(pinKey)
      .max(3)
      .refine((items) => new Set(items.map((p) => JSON.stringify(p))).size === items.length),
  }),
  z.strictObject({ action: z.literal('accept'), id: z.uuid() }),
  z.strictObject({ action: z.literal('revoke'), id: z.uuid() }),
]);
export type Send = Extract<z.infer<typeof command>, { action: 'send' }>;
export type Brief = {
  goal: string;
  nextStep: string;
  acceptance: string;
  evidence: Evidence[];
  pins: Pinned[];
};
export type Handoff = {
  id: string;
  direction: 'sent' | 'received';
  status: 'pending' | 'expired' | 'revoked' | 'accepted';
  expiresAt: string;
  sender: string;
  recipient: string;
  destinationChatId: string | null;
  brief?: Brief;
};
export type Choices = {
  members: { id: string; name: string }[];
  pins: PinKeyWithTitle[];
  evidence: Evidence[];
  evidenceHash: string;
  goal: string;
  acceptance: string;
};
export type PinKeyWithTitle = PinKey & { title: string };
export function chatHandoffHref(workspaceId: string, id: string) {
  return '/workbench/chat/handoffs?' + new URLSearchParams({ workspace_id: workspaceId, id });
}
export function pinHref(workspaceId: string, pin: PinKey) {
  return pin.kind === 'project'
    ? '/workbench/projects?' +
        new URLSearchParams({ workspace_id: workspaceId, project_id: workspaceId, revision: pin.id })
    : '/workbench/library?' +
        new URLSearchParams({ workspace_id: workspaceId, id: pin.id, version: String(pin.version) });
}
