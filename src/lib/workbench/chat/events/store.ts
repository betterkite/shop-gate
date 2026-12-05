import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '@/lib/workbench/access';
import type { Scope } from '../contracts';
import {
  cardSchema,
  maxRounds,
  type Card,
  type ChatEvent,
  type Decision,
  type Entry,
  type EventPage,
} from './contracts';

type Tx = Prisma.TransactionClient;
type Place = Scope & { chatId: string; id: string };
const missing = () => new WorkbenchProblem(404, '找不到这段私有对话的轮次。');
const conflict = (message: string) => new WorkbenchProblem(409, message);
const owner = (p: Place) =>
  Prisma.sql`workspace_id=${p.workspaceId} AND actor_id=${p.actorId} AND chat_id=${p.chatId} AND id=${p.id}`;

export function chatDatabaseError(error: unknown) {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return;
  const code = error.code === 'P2010' ? String(error.meta?.code ?? error.code) : error.code;
  if (/^(42[A-Z0-9]{3}|P202[12])$/.test(code)) {
    return new WorkbenchProblem(503, '对话数据库查询失败（' + code + '），请核对当前迁移与查询。');
  }
}

export async function appendEvent(p: Place & { token: string }, round: number, event: ChatEvent) {
  const count = await prisma.$executeRaw`INSERT INTO workbench_chat_events(turn_id,round,payload)
    SELECT live.id,${round},${JSON.stringify(event)}::jsonb FROM (SELECT id FROM workbench_chat_turns
      WHERE ${owner(p)} AND status='running' AND claim_id=${p.token} AND available_at>clock_timestamp() FOR UPDATE) live`.catch(
    (error) => {
      throw chatDatabaseError(error) ?? error;
    },
  );
  if (count !== 1) throw conflict('本轮执行权已失效。');
}

async function answersFor(tx: Tx, p: Place) {
  // Follow original turn identities, including a redo of a redo. Strictly decreasing sequence prevents cycles.
  return tx.$queryRaw<{ id: string; card: Card; values: string[] }[]>`WITH RECURSIVE lineage(id,seq) AS (
    SELECT id,seq FROM workbench_chat_turns WHERE ${owner(p)}
    UNION ALL SELECT t.id,t.seq FROM lineage l JOIN workbench_chat_events e ON e.turn_id=l.id AND e.kind='redo'
    JOIN workbench_chat_turns t ON t.id=(e.payload->>'originalId') AND t.seq<l.seq
    WHERE t.workspace_id=${p.workspaceId} AND t.actor_id=${p.actorId} AND t.chat_id=${p.chatId}
  ) SELECT l.id,q.payload->'card' AS card,a.payload->'values' AS values
    FROM lineage l JOIN workbench_chat_events q ON q.turn_id=l.id AND q.kind='clarification'
    JOIN workbench_chat_events a ON a.turn_id=q.turn_id AND a.round=q.round AND a.kind='reply'
    ORDER BY l.seq,q.round`;
}

export function executionRound(p: Place) {
  return prisma.$transaction(async (tx) => {
    const [turn] = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM workbench_chat_turns WHERE ${owner(p)}`;
    if (!turn) throw missing();
    const answered = await answersFor(tx, p);
    const [redo] = await tx.$queryRaw<{ reason: string; originalAnswer: string; originalId: string }[]>`
      SELECT e.payload->>'reason' AS reason, COALESCE(t.answer,'') AS "originalAnswer",t.id AS "originalId"
      FROM workbench_chat_events e JOIN workbench_chat_turns t ON t.id=(e.payload->>'originalId')
      WHERE e.turn_id=${p.id} AND e.kind='redo' AND t.workspace_id=${p.workspaceId} AND t.actor_id=${p.actorId} AND t.chat_id=${p.chatId}`;
    return {
      round: answered.filter((item) => item.id === p.id).length,
      answers: answered.map(({ card, values }) => ({ card, values })),
      ...(redo && { redo: { reason: redo.reason, originalAnswer: redo.originalAnswer } }),
    };
  });
}

export function readEvents(p: Place, cursor: string): Promise<EventPage> {
  return prisma.$transaction(
    async (tx) => {
      const [turn] = await tx.$queryRaw<
        { status: string; waiting: boolean; agentId: string; version: number }[]
      >`
      SELECT t.status,(t.status='running' AND t.claim_id IS NULL AND t.available_at='infinity'::timestamptz) AS waiting,
        c.agent_id AS "agentId", c.version FROM workbench_chat_turns t JOIN workbench_chats c
        ON (c.workspace_id,c.actor_id,c.id)=(t.workspace_id,t.actor_id,t.chat_id)
      WHERE t.workspace_id=${p.workspaceId} AND t.actor_id=${p.actorId} AND t.chat_id=${p.chatId} AND t.id=${p.id}`;
      if (!turn) throw missing();
      const rows = await tx.$queryRaw<
        (Omit<Entry, 'at'> & { at: Date })[]
      >`SELECT id::text AS id, round,payload,created_at AS at
      FROM workbench_chat_events WHERE turn_id=${p.id} AND id>${BigInt(cursor)} ORDER BY workbench_chat_events.id LIMIT 65`;
      return {
        ...turn,
        more: rows.length > 64,
        entries: rows.slice(0, 64).map((row) => ({ ...row, at: row.at.toISOString() })),
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}

export async function decideTurn(p: Place, decision: Decision) {
  return prisma.$transaction(async (tx) => {
    const [chat] = await tx.$queryRaw<{ turn_count: number }[]>`SELECT turn_count FROM workbench_chats
      WHERE workspace_id=${p.workspaceId} AND actor_id=${p.actorId} AND id=${p.chatId} FOR UPDATE`;
    if (!chat) throw missing();
    const [turn] = await tx.$queryRaw<{ status: string; seq: number; waiting: boolean }[]>`SELECT status,seq,
      (claim_id IS NULL AND available_at='infinity'::timestamptz) AS waiting FROM workbench_chat_turns WHERE ${owner(p)} FOR UPDATE`;
    if (!turn) throw missing();
    if (decision.action === 'reply') {
      const [entry] = await tx.$queryRaw<{ round: number; card: Card; prior: string[] | null }[]>`
        SELECT q.round,q.payload->'card' AS card,a.payload->'values' AS prior FROM workbench_chat_events q
        LEFT JOIN workbench_chat_events a ON a.turn_id=q.turn_id AND a.round=q.round AND a.kind='reply'
        WHERE q.turn_id=${p.id} AND q.kind='clarification' AND q.id=${BigInt(decision.cardId)}`;
      if (!entry) throw missing();
      if (entry.prior) {
        if (JSON.stringify(entry.prior) !== JSON.stringify(decision.values))
          throw conflict('此澄清卡已提交其他答案。');
        return { turnId: p.id };
      }
      if (turn.status !== 'running' || !turn.waiting || entry.round >= maxRounds)
        throw conflict('当前轮次没有待填写的澄清卡。');
      const fields = cardSchema.parse(entry.card).fields;
      if (
        fields.length !== decision.values.length ||
        fields.some((f, i) => f.options && !f.options.includes(decision.values[i]))
      ) {
        throw new WorkbenchProblem(422, '请依次填写每个字段并选择有效选项。');
      }
      const payload: ChatEvent = { type: 'reply', cardId: decision.cardId, values: decision.values };
      await tx.$executeRaw`INSERT INTO workbench_chat_events(turn_id,round,payload) VALUES(${p.id},${entry.round},${JSON.stringify(payload)}::jsonb)`;
      await tx.$executeRaw`UPDATE workbench_chat_turns SET status='queued',attempts=0,available_at=clock_timestamp() WHERE ${owner(p)}`;
      return { turnId: p.id };
    }
    const [prior] = await tx.$queryRaw<
      { id: string; payload: ChatEvent | null }[]
    >`SELECT t.id,e.payload FROM workbench_chat_turns t
      LEFT JOIN workbench_chat_events e ON e.turn_id=t.id AND e.kind='redo'
      WHERE t.workspace_id=${p.workspaceId} AND t.actor_id=${p.actorId} AND t.chat_id=${p.chatId} AND t.request_id=${decision.requestId}`;
    if (prior) {
      if (
        prior.payload?.type !== 'redo' ||
        prior.payload.originalId !== p.id ||
        prior.payload.reason !== decision.reason
      )
        throw conflict('操作编号已用于其他请求。');
      return { turnId: prior.id };
    }
    if (['queued', 'running'].includes(turn.status)) throw conflict('请先结束本轮，再退回重做。');
    const [busy] = await tx.$queryRaw<{ active: boolean }[]>`SELECT EXISTS(SELECT FROM workbench_chat_turns
      WHERE workspace_id=${p.workspaceId} AND actor_id=${p.actorId} AND chat_id=${p.chatId} AND status IN ('queued','running'))
      OR EXISTS(SELECT FROM workbench_chat_continuations WHERE workspace_id=${p.workspaceId} AND actor_id=${p.actorId}
      AND chat_id=${p.chatId} AND status='pending') AS active`;
    if (busy.active) throw conflict('当前对话仍有运行或排队提问。');
    const id = randomUUID(),
      seq = chat.turn_count + 1;
    await tx.$executeRaw`INSERT INTO workbench_chat_turns(id,workspace_id,actor_id,chat_id,seq,request_id,question,context,attachments)
      SELECT ${id},workspace_id,actor_id,chat_id,${seq},${decision.requestId},question,context,
        coalesce((SELECT jsonb_agg(ref - 'readPixels' ORDER BY ord) FROM jsonb_array_elements(attachments) WITH ORDINALITY AS picked(ref,ord)), '[]'::jsonb)
      FROM workbench_chat_turns WHERE ${owner(p)}`;
    const payload: ChatEvent = {
      type: 'redo',
      originalId: p.id,
      originalSeq: turn.seq,
      reason: decision.reason,
    };
    await tx.$executeRaw`INSERT INTO workbench_chat_events(turn_id,round,payload) VALUES(${id},0,${JSON.stringify(payload)}::jsonb)`;
    await tx.$executeRaw`UPDATE workbench_chats SET turn_count=${seq},updated_at=clock_timestamp()
      WHERE workspace_id=${p.workspaceId} AND actor_id=${p.actorId} AND id=${p.chatId}`;
    return { turnId: id };
  });
}
