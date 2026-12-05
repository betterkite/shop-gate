import { prisma } from '@/lib/db/client';

// Only owner-enabled, inactive and unshared private conversations are eligible. References
// used for financial reconciliation, model usage and published results live independently.
export async function tickChatRetention() {
  return prisma.$transaction(async (tx) => {
    const [candidate] = await tx.$queryRaw<
      { workspace_id: string; actor_id: string; id: string; revision: number }[]
    >`
      SELECT c.workspace_id,c.actor_id,c.id,p.revision FROM workbench_space_policies p
      JOIN workbench_chats c ON p.workspace_id=c.workspace_id
      WHERE p.private_chat_days IS NOT NULL AND c.shared_id IS NULL
      AND c.updated_at < clock_timestamp() - make_interval(days=>p.private_chat_days)
      AND NOT EXISTS (SELECT FROM workbench_chat_turns t WHERE
        (t.workspace_id,t.actor_id,t.chat_id)=(c.workspace_id,c.actor_id,c.id) AND t.status IN ('queued','running'))
      AND NOT EXISTS (SELECT FROM workbench_chat_continuations q WHERE
        (q.workspace_id,q.actor_id,q.chat_id)=(c.workspace_id,c.actor_id,c.id) AND q.status='pending')
      ORDER BY c.updated_at,c.id LIMIT 1 FOR UPDATE OF c,p SKIP LOCKED`;
    if (!candidate) return 0;
    await tx.$executeRaw`INSERT INTO workbench_retention_receipts(workspace_id,chat_id,revision)
      VALUES (${candidate.workspace_id},${candidate.id},${candidate.revision}) ON CONFLICT DO NOTHING`;
    return tx.$executeRaw`DELETE FROM workbench_chats WHERE workspace_id=${candidate.workspace_id}
      AND actor_id=${candidate.actor_id} AND id=${candidate.id}`;
  });
}
