import { prisma } from '@/lib/db/client';
import { assertPersonalizationKey } from '@/lib/platform/memory/policy';
import { limits } from '@/lib/workbench/agents/contracts';
import type { Scope } from '../contracts';
import { currentMember } from './store';

type Preference = { key: string; value: string };
export function withPreferences(context: string, preferences: Preference[]) {
  if (!preferences.length) return context;
  const base: unknown = JSON.parse(context);
  if (!base || typeof base !== 'object' || !('messages' in base) || !Array.isArray(base.messages))
    return context;
  const data: Preference[] = [];
  let result = context;
  for (const { key, value } of preferences.slice(0, 6)) {
    if (!value || value.length > 512) continue;
    const candidate = { key: assertPersonalizationKey(key), value };
    const next = JSON.stringify({
      ...base,
      personalPreferences: [...data, candidate],
    });
    if (next.length > limits.context) continue;
    data.push(candidate);
    result = next;
  }
  return result;
}

// Re-evaluate membership and both opt-ins on every dispatch. Only preferences
// already present when this turn was queued may influence it. The user's
// stored conversation context and shared transcript never contain this list.
export async function privateTurnContext(
  c: Scope & { id: string; agentId: string; context: string; token: string; inbound: boolean },
) {
  if (c.inbound) return c.context;
  const rows = await prisma.$queryRaw<Preference[]>`SELECT m.preference_key AS key,m.value
      FROM workbench_chat_turns t JOIN workbench_chats c
        ON (c.workspace_id,c.actor_id,c.id)=(t.workspace_id,t.actor_id,t.chat_id)
      JOIN workbench_chat_memory_settings s ON (s.workspace_id,s.actor_id,s.chat_id)=(t.workspace_id,t.actor_id,t.chat_id)
        AND s.enabled_at<=t.created_at
      JOIN personal_memory_controls p ON p.subject_id=t.actor_id AND p.personalization_enabled=true AND (p.enabled_at AT TIME ZONE 'UTC')<=t.created_at
      JOIN workbench_chat_memories m ON (m.workspace_id,m.actor_id,m.agent_id)=(c.workspace_id,c.actor_id,c.agent_id)
        AND m.updated_at<=t.created_at
      WHERE t.id=${c.id} AND t.workspace_id=${c.workspaceId} AND t.actor_id=${c.actorId} AND c.agent_id=${c.agentId}
        AND t.status='running' AND t.claim_id=${c.token} AND t.available_at>clock_timestamp()
        AND c.shared_id IS NULL AND ${currentMember(c)}
      ORDER BY m.updated_at DESC,m.id LIMIT 6`;
  return withPreferences(c.context, rows);
}
