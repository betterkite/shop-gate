import { environmentChat } from '../environments/instances';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { QuotaError } from '@/lib/quota/service';
import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { AgentStudioError, limits } from '@/lib/workbench/agents/contracts';
import { executeAgentRelease } from '@/lib/workbench/agents/runtime';
import { appendEvent, chatDatabaseError, executionRound } from './events/store';
import type { Scope } from './contracts';
import { privateTurnContext } from './memory/context';

interface Claim extends Scope {
  id: string;
  token: string;
  chatId: string;
  inbound: boolean;
  hasDocuments: boolean;
  hasVision: boolean;
  agentId: string;
  version: number;
  question: string;
  context: string;
  attempts: number;
}
const maxAttempts = 3;
async function claim(): Promise<Claim | undefined> {
  const token = randomUUID();
  // The row lock and the new claim are one statement. An expired worker cannot publish under the replacement fence.
  const [row] = await prisma.$queryRaw<Claim[]>`WITH candidate AS (
    SELECT id FROM workbench_chat_turns WHERE status IN ('queued','running') AND available_at <= clock_timestamp()
    ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE workbench_chat_turns t SET claim_id=${token},attempts=attempts+1,status='running',
      available_at=clock_timestamp()+interval '135 seconds'
    FROM candidate WHERE t.id=candidate.id RETURNING t.*
  )
  SELECT t.id,t.chat_id AS "chatId",t.claim_id AS token,t.workspace_id AS "workspaceId",t.actor_id AS "actorId",
    c.agent_id AS "agentId",c.version,t.question,t.context,t.attempts,
    t.attachments @> '[{"kind":"file"}]'::jsonb AS "hasDocuments",
    t.attachments @> '[{"kind":"reference","readPixels":true}]'::jsonb AS "hasVision",
    EXISTS (SELECT 1 FROM workbench_inbound_messages m JOIN workbench_inbound_routes r
      ON (r.channel_id,r.id)=(m.channel_id,m.route_id) WHERE m.id=t.request_id AND r.workspace_id=t.workspace_id
      AND r.actor_id=t.actor_id) AS inbound
  FROM claimed t JOIN workbench_chats c ON (c.workspace_id,c.actor_id,c.id)=(t.workspace_id,t.actor_id,t.chat_id)`;
  return row;
}
const fence = (c: Claim) => Prisma.sql`id=${c.id} AND workspace_id=${c.workspaceId} AND actor_id=${c.actorId}
  AND claim_id=${c.token} AND status='running' AND available_at>clock_timestamp()`;
async function stillOwned(c: Claim) {
  const [row] = await prisma.$queryRaw<
    { active: boolean }[]
  >`SELECT EXISTS(SELECT 1 FROM workbench_chat_turns WHERE ${fence(c)}) AS active`;
  return row.active;
}

type Outcome =
  | { status: 'completed'; answer: string }
  | { status: 'failed'; error: string }
  | { status: 'retry'; delay: number };
async function record(c: Claim, outcome: Outcome, round = 0) {
  if (outcome.status === 'completed') {
    const paused = await prisma.$executeRaw`UPDATE workbench_chat_turns SET claim_id=NULL,available_at='infinity'::timestamptz
      WHERE ${fence(c)} AND EXISTS (SELECT FROM workbench_chat_events WHERE turn_id=${c.id} AND round=${round} AND kind='clarification')`;
    if (paused) return;
    const payload = JSON.stringify({ type: 'outcome', sha256: createHash('sha256').update(outcome.answer).digest('hex') });
    await prisma.$executeRaw`WITH finished AS (UPDATE workbench_chat_turns SET claim_id=NULL,status='completed',answer=${outcome.answer},
      finished_at=clock_timestamp() WHERE ${fence(c)} RETURNING id)
      INSERT INTO workbench_chat_events(turn_id,round,payload) SELECT id,${round},${payload}::jsonb FROM finished`;
    return;
  }
  if (outcome.status === 'retry') {
    await prisma.$executeRaw`UPDATE workbench_chat_turns SET claim_id=NULL,
      available_at=clock_timestamp()+${outcome.delay} * interval '1 second' WHERE ${fence(c)}`;
    return;
  }
  await prisma.$executeRaw`UPDATE workbench_chat_turns SET claim_id=NULL,status=${outcome.status},
    answer=NULL,error=${outcome.error},
    finished_at=clock_timestamp() WHERE ${fence(c)}`;
}

function onError(error: unknown, attempts: number): Outcome {
  const databaseError = chatDatabaseError(error);
  if (databaseError) return { status:'failed', error:databaseError.message };
  if (
    error instanceof WorkbenchProblem ||
    error instanceof QuotaError ||
    (error instanceof AgentStudioError && error.status !== 409)
  ) {
    return {
      status: 'failed',
      error: error instanceof QuotaError ? '当前用量策略未允许此次提问。' : error.message,
    };
  }
  // An acknowledgement can be lost after the provider result was durably staged.
  // The published-agent executor checks the same operation ID and frozen input hash on every replay.
  if (attempts < maxAttempts) return { status: 'retry', delay: error instanceof AgentStudioError ? 125 : 5 };
  return { status: 'failed', error: '无法确认这次执行的结果。可以重新提问。' };
}

async function runOne(execute: typeof executeAgentRelease) {
  const c = await claim();
  if (!c) return 0;
  if (c.attempts > maxAttempts) {
    await record(c, { status: 'failed', error: '执行多次中断，请重新提问。' });
    return 1;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 75000);
  let checking = false;
  const watcher = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      if (!(await stillOwned(c))) controller.abort();
    } catch {
      controller.abort();
    } finally {
      checking = false;
    }
  }, 1000);
  let round = 0;
  const dispatch = async () => {
    await recheckWorkbenchActor(c.workspaceId, c.actorId, 'run');
    if (!(await stillOwned(c))) throw new WorkbenchProblem(409, '执行已中止。');
    controller.signal.throwIfAborted();
    // A channel turn can be claimed before its inbound message records the turn id. Its request id is already stable.
    const snapshot = c.inbound ? undefined : await executionRound(c);
    round = snapshot?.round ?? 0;
    const context = await privateTurnContext(c);
    controller.signal.throwIfAborted();
    const { text } = await environmentChat.run({workspaceId:c.workspaceId,actorId:c.actorId,chatId:c.chatId},() => execute({
      workspaceId: c.workspaceId,
      actorId: c.actorId,
      agentId: c.agentId,
      version: c.version,
      instruction: c.question,
      context,
      chatTurnId: c.id,
      operationId: 'chat:' + c.id + (round ? ':clarify:' + round : ''),
      ...(snapshot && { chat: { ...snapshot,
        ...(c.hasDocuments && { attachmentClaim:c.token }), ...(c.hasVision && { visionClaim:c.token }),
        emit: event => appendEvent(c, round, event) } }),
      signal: controller.signal,
    }));
    if (!text?.trim() || !text.isWellFormed() || text.includes('\0') || text.length > limits.output)
      throw new WorkbenchProblem(502, '智能体返回了无效回复。');
    return text;
  };
  let outcome: Outcome;
  try {
    const aborted = new Promise<never>((_, reject) =>
      controller.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
    );
    outcome = { status: 'completed', answer: await Promise.race([dispatch(), aborted]) };
  } catch (error) {
    outcome = onError(error, c.attempts);
  } finally {
    clearInterval(watcher);
    clearTimeout(timeout);
  }
  await record(c, outcome, round);
  return 1;
}

export function createChatTick(execute: typeof executeAgentRelease) {
  return async (): Promise<number> => {
    const [a, b] = await Promise.all([runOne(execute), runOne(execute)]);
    return a + b;
  };
}
export const tickChat: () => Promise<number> = createChatTick(executeAgentRelease);
