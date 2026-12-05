import { z } from 'zod';
import type { BiAgentSubmission } from './contracts';

// Per-tab recovery stores opaque routing information, never the user's question or data.
const pointer = z.object({ conversation: z.string().uuid(), key: z.string().uuid(), newConversation: z.boolean(),
  version: z.number().int().nonnegative(), digest: z.string().regex(/^[a-f0-9]{64}$/) });
export type PendingBiSubmission = z.infer<typeof pointer>;

export function pendingKey(workspace: string, dataset: string) {
  return 'shopgate.bi.pending.' + JSON.stringify([workspace, dataset]);
}

export function readPending(key: string) {
  try { return pointer.parse(JSON.parse(window.sessionStorage.getItem(key) ?? 'null')); }
  catch { return null; }
}

export function forgetPending(key: string, idempotencyKey: string) {
  try {
    if (readPending(key)?.key === idempotencyKey) window.sessionStorage.removeItem(key);
  } catch { /* The in-memory retry remains available when browser storage is disabled. */ }
}

export async function rememberBiSubmission(input: BiAgentSubmission, currentConversation?: string) {
  const key = pendingKey(input.workspace_id ?? '', input.dataset_id);
  try {
    const identity = [input.dataset_version, input.model, input.instruction, input.page_scope, input.selection ?? null];
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(identity)));
    const digest = Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
    const saved = readPending(key);
    if (saved?.digest === digest && (currentConversation ? saved.conversation === currentConversation : saved.newConversation)) {
      return { ...input, conversation_id: saved.conversation, idempotency_key: saved.key, expected_conversation_version: saved.version };
    }
    const record: PendingBiSubmission = { conversation: input.conversation_id, key: input.idempotency_key,
      version: input.expected_conversation_version, newConversation: !currentConversation, digest };
    window.sessionStorage.setItem(key, JSON.stringify(record));
  } catch { /* Storage can be unavailable in private browsing. */ }
  return input;
}
