import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { resolveAgentRelease } from '@/lib/workbench/agents/registry';
import { enqueueFlow } from '@/lib/workbench/flows/runtime';
import { descriptors, resolveChatFiles } from './files';
import { sameSelection, toRef, type ChatAttachment } from './file-contracts';
import { conversationContext, historyPairs } from './context';
import {
  chosenText,
  openTurn,
  type Ask,
  type ChatPage,
  type ChatSummary,
  type Convert,
  type Scope,
  type Turn,
  type FlowChoice,
} from './contracts';

type Tx = Prisma.TransactionClient;
const summary = Prisma.sql`id,title,agent_id AS "agentId",agent_name AS "agentName",version,turn_count AS "turnCount",goal,acceptance,intent_revision AS "intentRevision",shared_id AS "sharedId"`;
const turnColumns = Prisma.sql`id,seq,question,answer,status,error,attachments,created_at AS "createdAt",finished_at AS "finishedAt"`;
export const pageSize = 20;
const missing = () => new WorkbenchProblem(404, '找不到这段对话或消息。');
const scopeOf = (s: Scope) => Prisma.sql`workspace_id=${s.workspaceId} AND actor_id=${s.actorId}`;
const turnsOf = (s: Scope, chatId: string) => Prisma.sql`${scopeOf(s)} AND chat_id=${chatId}`;

async function findChat(tx: Tx, s: Scope, id: string, lock = false) {
  const [chat] = await tx.$queryRaw<ChatSummary[]>`SELECT ${summary} FROM workbench_chats
    WHERE ${scopeOf(s)} AND id=${id} ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
  if (!chat) throw missing();
  return chat;
}

export async function listChats(s: Scope, offset: number) {
  const rows = await prisma.$queryRaw<ChatSummary[]>`SELECT ${summary} FROM workbench_chats
    WHERE ${scopeOf(s)} ORDER BY updated_at DESC,id LIMIT ${pageSize + 1} OFFSET ${offset}`;
  return { rows: rows.slice(0, pageSize), hasMore: rows.length > pageSize };
}

export function getChat(s: Scope, chatId: string, before?: number): Promise<ChatPage> {
  return prisma.$transaction(
    async (tx) => {
      const chat = await findChat(tx, s, chatId);
      const rows = await tx.$queryRaw<Turn[]>`SELECT ${turnColumns} FROM workbench_chat_turns
      WHERE ${turnsOf(s, chatId)} ${before ? Prisma.sql`AND seq < ${before}` : Prisma.empty}
      ORDER BY seq DESC LIMIT ${pageSize + 1}`;
      const continuations = await tx.$queryRaw<{id: string; question: string; attachments: ChatAttachment[]}[]>`SELECT id,question,attachments FROM workbench_chat_continuations
        WHERE ${turnsOf(s, chatId)} AND status='pending' ORDER BY queued_at,id LIMIT 20`;
      return { chat, turns: rows.slice(0, pageSize).reverse(), hasOlder: rows.length > pageSize, continuations };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}

export async function submitTurn(s: Scope, data: Ask) {
  const first = data.action === 'start';
  const chatId = first ? data.request_id : data.chat_id;
  const release = first ? await resolveAgentRelease(s.workspaceId, data.agent_id, data.version) : undefined;
  return prisma.$transaction(tx => acceptTurn(tx, s, data, chatId, release));
}

async function acceptTurn(tx: Tx, s: Scope, data: Ask, chatId: string, release?: Awaited<ReturnType<typeof resolveAgentRelease>>) {
    const first = data.action === 'start';
    if (release) {
      // There is no chat row to lock before the first insert. Serialize
      // starts for this chat before PostgreSQL checks its unique indexes.
      const key = JSON.stringify(['workbench-chat:start', s.workspaceId, s.actorId, chatId]);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      const title = [...data.question.trim().replace(/\s+/g, ' ')].slice(0, 64).join('');
      await tx.$executeRaw`INSERT INTO workbench_chats(workspace_id,actor_id,id,agent_id,version,agent_name,title)
        VALUES (${s.workspaceId},${s.actorId},${chatId},${release.agentId},${release.version},${release.definition.name},${title})
        ON CONFLICT (workspace_id,actor_id,id) DO NOTHING`;
    }
    const chat = await findChat(tx, s, chatId, true);
    const seq = first ? 1 : data.after_turn + 1;
    const [retry] = await tx.$queryRaw<
      Pick<Turn, 'id' | 'seq' | 'question' | 'attachments'>[]
    >`SELECT id,seq,question,attachments FROM workbench_chat_turns
      WHERE ${turnsOf(s, chatId)} AND request_id=${data.request_id}`;
    if (retry) {
      if (
        retry.seq !== seq ||
        retry.question !== data.question ||
        !sameSelection(retry.attachments ?? [], data.attachments) ||
        (first && (chat.agentId !== data.agent_id || chat.version !== data.version))
      ) {
        throw new WorkbenchProblem(409, '此请求编号已用于另一条提问。');
      }
      return { chatId, turnId: retry.id };
    }
    if (seq !== chat.turnCount + 1) throw new WorkbenchProblem(409, '对话已更新，请刷新后再提问。');
    const [last] = await tx.$queryRaw<
      Pick<Turn, 'status'>[]
    >`SELECT status FROM workbench_chat_turns WHERE ${turnsOf(s, chatId)} AND seq=${chat.turnCount}`;
    if (last && openTurn(last.status)) throw new WorkbenchProblem(409, '上一轮仍在执行，请等待回复或取消。');
    const history = await tx.$queryRaw<
      { question: string; answer: string }[]
    >`SELECT question,answer FROM workbench_chat_turns
      WHERE ${turnsOf(s, chatId)} AND status='completed' ORDER BY seq DESC LIMIT ${historyPairs}`;
    const materials = await resolveChatFiles(tx, s, data.attachments);
    const turnId = randomUUID();
    await tx.$executeRaw`INSERT INTO workbench_chat_turns(id,workspace_id,actor_id,chat_id,seq,request_id,question,context,attachments)
      VALUES (${turnId},${s.workspaceId},${s.actorId},${chatId},${seq},${data.request_id},${data.question},${conversationContext(history, chat, materials)},${JSON.stringify(descriptors(materials))}::jsonb)`;
    await tx.$executeRaw`UPDATE workbench_chats SET turn_count=${seq},updated_at=clock_timestamp() WHERE ${scopeOf(s)} AND id=${chatId}`;
    return { chatId, turnId };
}

async function findTurn(tx: Tx, s: Scope, chatId: string, turnId: string, lock = false) {
  const [turn] = await tx.$queryRaw<Turn[]>`SELECT ${turnColumns} FROM workbench_chat_turns
    WHERE ${turnsOf(s, chatId)} AND id=${turnId} ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
  if (!turn) throw missing();
  return turn;
}
export function cancelTurn(s: Scope, chatId: string, turnId: string) {
  return prisma.$transaction(async (tx) => {
    const turn = await findTurn(tx, s, chatId, turnId, true);
    if (turn.status === 'cancelled') return { turnId };
    if (!openTurn(turn.status)) throw new WorkbenchProblem(409, '这条消息已结束。');
    await tx.$executeRaw`UPDATE workbench_chat_turns SET status='cancelled',claim_id=NULL,finished_at=clock_timestamp()
      WHERE ${turnsOf(s, chatId)} AND id=${turnId}`;
    return { turnId };
  });
}

export async function listFlowChoices(workspaceId: string, offset: number) {
  const rows = await prisma.$queryRaw<
    FlowChoice[]
  >`SELECT flow_id AS id,version,name FROM workbench_flow_versions
    WHERE workspace_id=${workspaceId} ORDER BY name,flow_id,version DESC LIMIT ${pageSize + 1} OFFSET ${offset}`;
  return { rows: rows.slice(0, pageSize), hasMore: rows.length > pageSize };
}

export async function convertTurn(s: Scope, data: Convert) {
  const turn = await findTurn(prisma, s, data.chat_id, data.turn_id);
  if (data.selection !== 'question' && turn.status !== 'completed')
    throw new WorkbenchProblem(409, '这条消息还没有可用的回复。');
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([turn.id, data.selection, data.flow_id, data.version]))
    .digest('hex');
  return enqueueFlow({
    ...s,
    flowId: data.flow_id,
    version: data.version,
    input: chosenText(turn, data.selection),
    idempotencyKey: 'chat:' + fingerprint,
  });
}

export async function transcript(s: Scope, chatId: string) {
  // The last turn is the only mutable one. Capture it with the count for a coherent, bounded-memory export.
  const { chat, last } = await prisma.$transaction(
    async (tx) => {
      const chat = await findChat(tx, s, chatId);
      const [last] = await tx.$queryRaw<
        Turn[]
      >`SELECT ${turnColumns} FROM workbench_chat_turns WHERE ${turnsOf(s, chatId)} AND seq=${chat.turnCount}`;
      return { chat, last };
    },
    { isolationLevel: 'RepeatableRead' },
  );
  let after = 0;
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('{"conversation":' + JSON.stringify(chat) + ',"turns":['));
    },
    async pull(controller) {
      const rows = await prisma.$queryRaw<Turn[]>`SELECT ${turnColumns} FROM workbench_chat_turns
        WHERE ${turnsOf(s, chatId)} AND seq>${after} AND seq<${chat.turnCount} ORDER BY seq LIMIT ${pageSize}`;
      if (rows.length < pageSize && last) rows.push(last);
      for (const row of rows) {
        controller.enqueue(encoder.encode((after ? ',\n' : '') + JSON.stringify(row)));
        after = row.seq;
      }
      if (after >= chat.turnCount) {
        controller.enqueue(encoder.encode(']}\n'));
        controller.close();
      }
    },
  });
}

export async function tickContinuations() {
  const { recheckWorkbenchActor } = await import('../access');
  return prisma.$transaction(async tx => {
    const [entry] = await tx.$queryRaw<{id: string; workspaceId: string; actorId: string; chatId: string; question: string; attachments: ChatAttachment[]}[]>`
      SELECT q.id,q.workspace_id AS "workspaceId",q.actor_id AS "actorId",q.chat_id AS "chatId",q.question,q.attachments
      FROM workbench_chat_continuations q JOIN workbench_chats c
        ON (c.workspace_id,c.actor_id,c.id)=(q.workspace_id,q.actor_id,q.chat_id)
      WHERE q.status='pending' AND NOT EXISTS (
        SELECT 1 FROM workbench_chat_turns t WHERE (t.workspace_id,t.actor_id,t.chat_id)=(q.workspace_id,q.actor_id,q.chat_id)
          AND t.status IN ('queued','running')) AND NOT EXISTS (
        SELECT 1 FROM workbench_chat_continuations p WHERE (p.workspace_id,p.actor_id,p.chat_id)=(q.workspace_id,q.actor_id,q.chat_id)
          AND p.status='pending' AND (p.queued_at,p.id)<(q.queued_at,q.id))
      ORDER BY q.queued_at,q.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED`;
    if (!entry) return false;
    const [live] = await tx.$queryRaw<{status:string}[]>`SELECT status FROM workbench_chat_continuations WHERE id=${entry.id} FOR UPDATE`;
    if (live?.status !== 'pending') return false;
    try {
      await recheckWorkbenchActor(entry.workspaceId,entry.actorId,'run');
    } catch (error) {
      if (!(error instanceof WorkbenchProblem) || ![401,403,404].includes(error.status)) throw error;
      await tx.$executeRaw`UPDATE workbench_chat_continuations SET status='withdrawn' WHERE id=${entry.id}`;
      return true;
    }
    const chat = await findChat(tx, entry, entry.chatId, true);
    await acceptTurn(tx, entry, {action:'ask',chat_id:entry.chatId,after_turn:chat.turnCount,
      request_id:entry.id,question:entry.question,attachments:entry.attachments.map(toRef)},entry.chatId);
    await tx.$executeRaw`UPDATE workbench_chat_continuations SET status='submitted' WHERE id=${entry.id}`;
    return true;
  });
}
