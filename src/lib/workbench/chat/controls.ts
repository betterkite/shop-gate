import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem, recheckWorkbenchActor } from '../access';
import type { Scope } from './contracts';
import { attachmentSelection, sameSelection, type ChatAttachment } from './file-contracts';
import { resolveChatFiles, descriptors } from './files';
import { pageSize } from './store';
import { currentMember } from './memory/store';

const briefText = z
  .string()
  .trim()
  .max(600)
  .refine((s) => s.isWellFormed() && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s));
export const control = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('intent'),
    goal: briefText,
    acceptance: briefText,
    revision: z.number().int().nonnegative(),
  }),
  z.strictObject({ action: z.literal('share'), enable: z.boolean() }),
  z.strictObject({
    action: z.literal('queue'),
    attachments: attachmentSelection.optional(),
    requestId: z.uuid(),
    question: z
      .string()
      .trim()
      .min(1)
      .max(4000)
      .refine((s) => s.isWellFormed() && !s.includes('\0')),
  }),
  z.strictObject({ action: z.literal('withdraw'), id: z.uuid() }),
]);

export function changeChat(scope: Scope, chatId: string, command: z.infer<typeof control>) {
  const { workspaceId, actorId } = scope;
  return prisma.$transaction(async (tx) => {
    const [chat] = await tx.$queryRaw<
      { shared_id: string | null; intent_revision: number }[]
    >`SELECT shared_id,intent_revision
      FROM workbench_chats WHERE workspace_id=${workspaceId} AND actor_id=${actorId} AND id=${chatId} FOR UPDATE`;
    if (!chat) throw new WorkbenchProblem(404, '找不到这段对话。');
    if (command.action === 'intent') {
      if (chat.intent_revision !== command.revision)
        throw new WorkbenchProblem(409, '目标已更新，请刷新后再保存。');
      await tx.$executeRaw`UPDATE workbench_chats SET goal=${command.goal},acceptance=${command.acceptance},intent_revision=intent_revision+1
        WHERE workspace_id=${workspaceId} AND actor_id=${actorId} AND id=${chatId}`;
      return { revision: command.revision + 1 };
    }
    if (command.action === 'share') {
      if (workspaceId.startsWith('account:')) throw new WorkbenchProblem(422, '请在团队空间共享对话。');
      const sharedId = command.enable ? (chat.shared_id ?? randomUUID()) : null;
      await tx.$executeRaw`UPDATE workbench_chats SET shared_id=${sharedId}
        WHERE workspace_id=${workspaceId} AND actor_id=${actorId} AND id=${chatId}`;
      return { sharedId };
    }
    if (command.action === 'withdraw') {
      const changed =
        await tx.$executeRaw`UPDATE workbench_chat_continuations SET status='withdrawn' WHERE id=${command.id}
        AND workspace_id=${workspaceId} AND actor_id=${actorId} AND chat_id=${chatId} AND status='pending'`;
      if (!changed) throw new WorkbenchProblem(409, '此提问已离开等候队列，请刷新查看。');
      return { withdrawn: true };
    }
    const [old] = await tx.$queryRaw<
      { id: string; question: string; attachments: ChatAttachment[] }[]
    >`SELECT id,question,attachments FROM workbench_chat_continuations
      WHERE workspace_id=${workspaceId} AND actor_id=${actorId} AND chat_id=${chatId} AND request_id=${command.requestId}`;
    if (old) {
      if (old.question !== command.question || !sameSelection(old.attachments, command.attachments))
        throw new WorkbenchProblem(409, '此请求编号已用于其他提问。');
      return { id: old.id };
    }
    const [count] = await tx.$queryRaw<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM workbench_chat_continuations
      WHERE workspace_id=${workspaceId} AND actor_id=${actorId} AND chat_id=${chatId} AND status='pending'`;
    if (count.n >= 20) throw new WorkbenchProblem(409, '最多可排队 20 条提问，请等待处理。');
    const materials = await resolveChatFiles(tx, scope, command.attachments);
    const id = randomUUID();
    await tx.$executeRaw`INSERT INTO workbench_chat_continuations(id,workspace_id,actor_id,chat_id,request_id,question,attachments)
      VALUES (${id},${workspaceId},${actorId},${chatId},${command.requestId},${command.question},${JSON.stringify(descriptors(materials))}::jsonb)`;
    return { id };
  });
}

// A shared link grants access only while both participants remain workspace members.
// Read only public turns; pending instructions, internal errors and configuration stay private.
export async function readShared(scope: Scope, id: string, before?: number) {
  if (scope.workspaceId.startsWith('account:')) throw new WorkbenchProblem(404, '共享对话不存在。');
  const [owner] = await prisma.$queryRaw<{ actor_id: string }[]>`SELECT actor_id FROM workbench_chats
    WHERE workspace_id=${scope.workspaceId} AND shared_id=${id} AND ${currentMember(scope)}`;
  const missing = () => new WorkbenchProblem(404, '共享已结束或链接无效。');
  if (!owner) throw missing();
  await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'read');
  const source = { workspaceId: scope.workspaceId, actorId: owner.actor_id };
  await recheckWorkbenchActor(source.workspaceId, source.actorId, 'read');
  type SharedRow = {
    title: string;
    agent: string;
    seq: number | null;
    question: string | null;
    answer: string | null;
  };
  // Re-read the grant and its public metadata together. Revocation between the two reads
  // must also hide the title, including for a chat which has no completed answers yet.
  const rows = await prisma.$queryRaw<
    SharedRow[]
  >`SELECT c.title,c.agent_name AS agent,t.seq,t.question,t.answer
    FROM workbench_chats c LEFT JOIN LATERAL (
      SELECT seq,question,answer FROM workbench_chat_turns
      WHERE (workspace_id,actor_id,chat_id)=(c.workspace_id,c.actor_id,c.id) AND status='completed'
        AND seq<${before ?? 2147483647} ORDER BY seq DESC LIMIT ${pageSize + 1}
    ) t ON true WHERE c.workspace_id=${scope.workspaceId} AND c.shared_id=${id} AND c.actor_id=${source.actorId}
      AND ${currentMember(scope)} AND ${currentMember(source)}
    ORDER BY t.seq DESC`;
  if (!rows.length) throw missing();
  const turns = rows
    .slice(0, pageSize)
    .flatMap((r) => (r.seq === null ? [] : [{ seq: r.seq, question: r.question!, answer: r.answer! }]))
    .reverse();
  return { title: rows[0].title, agent: rows[0].agent, turns, more: rows.length > pageSize };
}
