import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { PrismaPersonalMemoryControlRepository } from '@/lib/platform/memory/control';
import { assertPersonalizationKey } from '@/lib/platform/memory/policy';
import { WorkbenchProblem, type WorkbenchAccess } from '@/lib/workbench/access';
import type { Scope } from '../contracts';
import type { MemoryCommand, MemoryRow, MemoryView } from './contracts';

type Tx = Prisma.TransactionClient;
const absent = () => new WorkbenchProblem(404, '找不到这条私人对话或记忆。');
const stale = () => new WorkbenchProblem(409, '记忆已更新。请刷新后重试。');
const owner = (s: Scope) => Prisma.sql`workspace_id=${s.workspaceId} AND actor_id=${s.actorId}`;

// Administration of a platform does not make an actor a member of a team's
// private chat-memory scope. The account workspace has exactly one member.
export const currentMember = (s: Scope) =>
  s.workspaceId === 'account:' + s.actorId
    ? Prisma.sql`TRUE`
    : Prisma.sql`EXISTS (SELECT 1 FROM projects project WHERE project.id=${s.workspaceId} AND
    (project.owner_id=${s.actorId} OR EXISTS (SELECT 1 FROM project_memberships membership
      WHERE membership.project_id=project.id AND membership.user_id=${s.actorId} AND membership.role IN ('viewer','editor','owner'))))`;
async function ownedChat(tx: Tx, s: Scope, id: string) {
  const [chat] = await tx.$queryRaw<
    { agent: string; name: string; shared: boolean }[]
  >`SELECT agent_id AS agent,agent_name AS name,
    c.shared_id IS NOT NULL AS shared FROM workbench_chats c WHERE ${owner(s)} AND id=${id} AND ${currentMember(s)}`;
  if (!chat) throw absent();
  return chat;
}
export async function memoryView(scope: WorkbenchAccess, chatId: string): Promise<MemoryView> {
  const control = await new PrismaPersonalMemoryControlRepository().get(scope.actorId);
  return prisma.$transaction(
    async (tx) => {
      const chat = await ownedChat(tx, scope, chatId);
      const rows = await tx.$queryRaw<
        MemoryRow[]
      >`SELECT m.id,m.preference_key AS key,m.value,m.revision,m.source_chat_id AS "sourceChat",
      m.source_turn_id AS "sourceTurn",t.seq,m.updated_at AS "updatedAt" FROM workbench_chat_memories m
      LEFT JOIN workbench_chat_turns t ON (t.id,t.workspace_id,t.actor_id,t.chat_id)=(m.source_turn_id,m.workspace_id,m.actor_id,m.source_chat_id)
      WHERE m.workspace_id=${scope.workspaceId} AND m.actor_id=${scope.actorId} AND m.agent_id=${chat.agent}
      ORDER BY m.updated_at DESC,m.id LIMIT 32`;
      const sources = await tx.$queryRaw<
        MemoryView['sources']
      >`SELECT id,seq,left(question,512) AS question FROM workbench_chat_turns
      WHERE ${owner(scope)} AND chat_id=${chatId} AND status='completed' ORDER BY seq DESC LIMIT 20`;
      const [state] = await tx.$queryRaw<
        { enabled: boolean }[]
      >`SELECT EXISTS(SELECT 1 FROM workbench_chat_memory_settings
      WHERE ${owner(scope)} AND chat_id=${chatId}) AS enabled`;
      return {
        name: chat.name,
        accountEnabled: control.personalizationEnabled,
        chatEnabled: state.enabled,
        shared: chat.shared,
        rows,
        sources,
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}

export async function changeMemory(s: WorkbenchAccess, chatId: string, c: MemoryCommand) {
  return prisma.$transaction(async (tx) => {
    const chat = await ownedChat(tx, s, chatId);
    const scope = Prisma.sql`${owner(s)} AND agent_id=${chat.agent}`;

    // One account lock orders creation and erasure across its conversations.
    // A delayed retry of an erased create must never put the text back.
    if (c.action === 'remember' || c.action === 'delete')
      await tx.$queryRaw`SELECT id FROM auth_users WHERE id=${s.actorId} FOR UPDATE`;
    if (c.action === 'delete') {
      const [deleted] = await tx.$queryRaw<{ revision: number }[]>`DELETE FROM workbench_chat_memories
        WHERE ${scope} AND id=${c.id} AND revision=${c.revision} RETURNING revision`;
      if (!deleted) {
        const [erased] = await tx.$queryRaw<
          { revision: number }[]
        >`SELECT revision FROM workbench_chat_memory_deletions WHERE ${scope} AND id=${c.id}`;
        if (erased?.revision === c.revision) return { deleted: true };
        const [present] = await tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM workbench_chat_memories WHERE ${scope} AND id=${c.id}`;
        if (present) throw stale();
        throw absent();
      }
      await tx.$executeRaw`INSERT INTO workbench_chat_memory_deletions(workspace_id,actor_id,agent_id,id,revision)
        VALUES(${s.workspaceId},${s.actorId},${chat.agent},${c.id},${c.revision})`;
      return { deleted: true };
    }
    if (c.action === 'toggle' && !c.enabled) {
      await tx.$executeRaw`DELETE FROM workbench_chat_memory_settings WHERE ${owner(s)} AND chat_id=${chatId}`;
      return { enabled: false };
    }
    const control = await tx.personalMemoryControl.findUnique({
      where: { subjectId: s.actorId },
      select: { personalizationEnabled: true },
    });
    if (!control?.personalizationEnabled) throw new WorkbenchProblem(409, '请先在账号个人记忆中启用个性化。');
    if (c.action === 'toggle') {
      if (chat.shared) throw new WorkbenchProblem(409, '请先结束此对话的共享，再启用私人记忆。');
      await tx.$executeRaw`INSERT INTO workbench_chat_memory_settings(workspace_id,actor_id,chat_id)
        VALUES (${s.workspaceId},${s.actorId},${chatId}) ON CONFLICT DO NOTHING`;
      return { enabled: true };
    }
    const key = assertPersonalizationKey(c.key);
    if (c.action === 'edit') {
      const [row] = await tx.$queryRaw<
        { revision: number }[]
      >`SELECT revision FROM workbench_chat_memories WHERE ${scope} AND id=${c.id} FOR UPDATE`;
      if (!row) throw absent();
      if (row.revision !== c.revision) throw stale();
      await tx.$executeRaw`UPDATE workbench_chat_memories SET preference_key=${key},value=${c.value},revision=revision+1,
        updated_at=clock_timestamp() WHERE ${scope} AND id=${c.id}`;
      return { id: c.id, revision: c.revision + 1 };
    }
    const [erased] = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM workbench_chat_memory_deletions WHERE ${scope} AND id=${c.id}`;
    if (erased) throw stale();
    if (c.turn) {
      const [turn] = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM workbench_chat_turns WHERE ${owner(s)}
        AND chat_id=${chatId} AND id=${c.turn} AND status='completed'`;
      if (!turn) throw absent();
    }
    const [old] = await tx.$queryRaw<
      {
        key: string;
        value: string;
        chat: string;
        turn: string | null;
        revision: number;
      }[]
    >`SELECT preference_key AS key,value,
      source_chat_id AS chat,source_turn_id AS turn,revision FROM workbench_chat_memories WHERE ${scope} AND id=${c.id}`;
    if (old) {
      if (old.key !== key || old.value !== c.value || old.chat !== chatId || old.turn !== c.turn)
        throw stale();
      return { id: c.id, revision: old.revision };
    }
    const [count] = await tx.$queryRaw<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM workbench_chat_memories WHERE ${scope}`;
    if (count.n >= 32) throw new WorkbenchProblem(409, '此智能体已有 32 条私人记忆。请先整理已有记录。');
    await tx.$executeRaw`INSERT INTO workbench_chat_memories(workspace_id,actor_id,agent_id,id,preference_key,value,source_chat_id,source_turn_id)
      VALUES (${s.workspaceId},${s.actorId},${chat.agent},${c.id},${key},${c.value},${chatId},${c.turn})`;
    return { id: c.id, revision: 1 };
  });
}
