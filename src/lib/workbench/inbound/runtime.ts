import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { submitTurn } from '@/lib/workbench/chat/store';
import { decrypt } from '@/lib/crypto';
import { createTransactionalQuotaService, QuotaError } from '@/lib/quota/service';
import { checkRouteActor } from './configuration';
import type { Provider } from './contracts';
import { applicationToken, assertNativeTarget, sendNativeReply, type NativeTarget } from './native-reply';

interface Job extends NativeTarget {
  id: string;
  token: string;
  workspaceId: string;
  actorId: string;
  chatId: string | null;
  replyConfigured: boolean;
  active: boolean;
  status: 'received' | 'waiting';
  question: string | null;
  turnStatus: string | null;
  answer: string | null;
  failures: number;
}

// The request ID survives every lease. Chat submission and channel delivery each have their own
// unique, durable operation key, including when a process dies between an effect and its acknowledgement.
async function claim(): Promise<Job | undefined> {
  const token = randomUUID();
  const [job] = await prisma.$queryRaw<Job[]>`WITH candidate AS (
    SELECT m.seq FROM workbench_inbound_messages m
    JOIN workbench_inbound_routes r ON r.id=m.route_id JOIN workbench_inbound_channels c ON c.id=m.channel_id
    LEFT JOIN workbench_chat_turns t ON t.id=m.turn_id
    WHERE m.status IN ('received','waiting') AND (m.available_at<=clock_timestamp()
      OR (m.claim_id IS NULL AND (m.stop_requested OR r.state<>'active' OR NOT c.enabled)))
    AND (m.stop_requested OR r.state<>'active' OR NOT c.enabled OR
      (m.status='waiting' AND (t.id IS NULL OR t.status IN ('completed','failed','cancelled'))) OR
      (m.status='received' AND NOT EXISTS (
        SELECT 1 FROM workbench_inbound_messages earlier JOIN workbench_inbound_routes er ON er.id=earlier.route_id
        WHERE earlier.status='received' AND earlier.seq<m.seq AND er.workspace_id=r.workspace_id
        AND er.actor_id=r.actor_id AND er.chat_id=r.chat_id)))
    ORDER BY m.available_at,m.seq LIMIT 1 FOR UPDATE OF m SKIP LOCKED
  ), claimed AS (
    UPDATE workbench_inbound_messages m SET claim_id=${token},available_at=clock_timestamp()+interval '90 seconds'
    FROM candidate WHERE candidate.seq=m.seq RETURNING m.*
  )
  SELECT m.id,m.claim_id AS token,r.workspace_id AS "workspaceId",r.actor_id AS "actorId",r.chat_id AS "chatId",
    c.id AS "channelId",c.revision,c.tenant_id AS "tenantId",c.app_id AS "appId",(c.sealed_reply_secret IS NOT NULL) AS "replyConfigured",
    r.sender_id AS "senderId",r.room_id AS "roomId",m.message_id AS "messageId",c.provider,(c.enabled AND r.state='active' AND NOT m.stop_requested) AS active,m.status,
    m.question,m.failures,t.status AS "turnStatus",t.answer
    FROM claimed m JOIN workbench_inbound_routes r ON r.id=m.route_id JOIN workbench_inbound_channels c ON c.id=m.channel_id
    LEFT JOIN workbench_chat_turns t ON t.id=m.turn_id`;
  return job;
}

const fence = (j: Job) => Prisma.sql`id=${j.id} AND claim_id=${j.token} AND status=${j.status}`;
async function terminal(j: Job, state: 'failed' | 'stopped' | 'sent' | 'unknown', detail: string | null) {
  await prisma.$executeRaw`UPDATE workbench_inbound_messages SET status=${state},detail=${detail},question=NULL,claim_id=NULL
    WHERE ${fence(j)}`;
}

async function delay(j: Job, seconds: number, failure = false) {
  await prisma.$executeRaw`UPDATE workbench_inbound_messages SET available_at=clock_timestamp()+${seconds}*interval '1 second',
    claim_id=NULL,failures=failures+${failure ? 1 : 0} WHERE ${fence(j)}`;
}

async function authorized(j: Job) {
  await checkRouteActor(j);
  const [live] = await prisma.$queryRaw<
    { active: boolean }[]
  >`SELECT c.enabled AND r.state='active' AND NOT m.stop_requested AS active
    FROM workbench_inbound_messages m JOIN workbench_inbound_routes r ON r.id=m.route_id
    JOIN workbench_inbound_channels c ON c.id=m.channel_id WHERE m.id=${j.id} AND m.claim_id=${j.token}
    AND m.available_at>clock_timestamp() AND m.status=${j.status}`;
  return live?.active;
}

async function ask(j: Job) {
  if (!j.chatId) return terminal(j, 'stopped', '已绑定的对话已移除。');
  if (!j.question) throw new WorkbenchProblem(422, '缺少入站问题。');
  const [chat] = await prisma.$queryRaw<{ count: number; existing: string | null; busy: boolean }[]>`
    SELECT c.turn_count AS count,previous.id AS existing,EXISTS(
      SELECT 1 FROM workbench_chat_turns pending WHERE (pending.workspace_id,pending.actor_id,pending.chat_id)=(c.workspace_id,c.actor_id,c.id)
      AND pending.status IN ('queued','running')) AS busy
    FROM workbench_chats c LEFT JOIN workbench_chat_turns previous ON
    (previous.workspace_id,previous.actor_id,previous.chat_id,previous.request_id)=(c.workspace_id,c.actor_id,c.id,${j.id})
    WHERE c.workspace_id=${j.workspaceId} AND c.actor_id=${j.actorId} AND c.id=${j.chatId}`;
  if (!chat) throw new WorkbenchProblem(404, '已绑定的对话不存在。');
  let turnId = chat.existing;
  if (!turnId) {
    if (chat.busy) return delay(j, 2);

    try {
      ({ turnId } = await submitTurn(j, {
        action: 'ask',
        chat_id: j.chatId,
        request_id: j.id,
        after_turn: chat.count,
        question: j.question,
      }));
    } catch (error) {
      // A browser or another inbound route may have appended to this chat between the snapshot and submission.
      if (error instanceof WorkbenchProblem && error.status === 409) return delay(j, 2);
      throw error;
    }
  }
  await prisma.$transaction(async (tx) => {
    const [attached] = await tx.$queryRaw<
      { stopped: boolean }[]
    >`UPDATE workbench_inbound_messages SET turn_id=${turnId},
      status='waiting',question=NULL,claim_id=NULL,failures=0,available_at=clock_timestamp() WHERE ${fence(j)}
      RETURNING stop_requested AS stopped`;
    if (attached?.stopped)
      await tx.$executeRaw`UPDATE workbench_chat_turns SET status='cancelled',claim_id=NULL,finished_at=clock_timestamp()
      WHERE id=${turnId} AND request_id=${j.id} AND status IN ('queued','running')`;
  });
}

export function fitReply(answer: string, provider: Provider) {
  const limit = provider === 'wxwork' ? 2048 : 8192;
  if (Buffer.byteLength(answer) <= limit) return answer;
  const suffix = '…（完整回复见工作台对话）';
  let remaining = limit - Buffer.byteLength(suffix);
  let text = '';
  for (const ch of answer) {
    remaining -= Buffer.byteLength(ch);
    if (remaining < 0) break;
    text += ch;
  }
  return text + suffix;
}

// A worker can lose its acknowledgement and then find the route revoked. Report an already
// recorded delivery truthfully without invoking an adapter or requiring a fresh grant.
async function recordedReply(j: Job): Promise<boolean> {
  const [op] = await prisma.$queryRaw<
    { status: string; stale: boolean }[]
  >`SELECT status,created_at<clock_timestamp()-interval '1 minute' AS stale
    FROM workbench_inbound_replies WHERE message_id=${j.id}`;
  if (!op) return false;
  if (op.status === 'sent') await terminal(j, 'sent', null);
  else if (op.status === 'failed')
    await terminal(j, 'failed', '平台拒绝原会话回信，请检查应用权限和成员可见范围。');
  else if (op.status === 'pending' && !op.stale) await delay(j, 5);
  else {
    if (op.status === 'pending') {
      const expired = await prisma.$executeRaw`UPDATE workbench_inbound_replies SET status='unknown'
        WHERE message_id=${j.id} AND status='pending' AND created_at<clock_timestamp()-interval '1 minute'`;
      if (!expired) return recordedReply(j);
    }
    await terminal(j, 'unknown', '原会话发送回执不确定，请在原应用核对。');
  }
  return true;
}

async function deliverReply(j: Job, send: typeof sendNativeReply) {
  assertNativeTarget(j);
  const [credentials] = await prisma.$queryRaw<
    { sealed: string }[]
  >`SELECT sealed_reply_secret AS sealed FROM workbench_inbound_channels
    WHERE id=${j.channelId} AND workspace_id=${j.workspaceId} AND revision=${j.revision} AND enabled AND sealed_reply_secret IS NOT NULL`;
  if (!credentials) return delay(j, 1);
  const token = await applicationToken(j, decrypt(credentials.sealed), AbortSignal.timeout(10000));
  await checkRouteActor(j);
  // The unique intent and quota event commit together before contacting the provider.
  // A restarted worker only reconciles an existing intent, even if the provider lost its ACK.
  const claimed = await prisma.$transaction(async (tx) => {
    const [live] = await tx.$queryRaw<{ id: string }[]>`SELECT m.id FROM workbench_inbound_messages m
      JOIN workbench_inbound_routes r ON r.id=m.route_id JOIN workbench_inbound_channels c ON c.id=m.channel_id
      WHERE m.id=${j.id} AND m.claim_id=${j.token} AND m.available_at>clock_timestamp()
      AND m.status='waiting' AND NOT m.stop_requested AND c.revision=${j.revision} AND c.enabled AND c.sealed_reply_secret IS NOT NULL
      AND r.state='active' AND r.connection_id IS NULL AND r.actor_id=${j.actorId} AND r.chat_id=${j.chatId}
      AND r.sender_id=${j.senderId} AND r.room_id=${j.roomId} AND m.message_id=${j.messageId}
      FOR UPDATE OF m FOR SHARE OF r,c`;
    if (!live) return false;
    const inserted = await tx.$executeRaw`INSERT INTO workbench_inbound_replies(message_id,status)
      VALUES (${j.id},'pending') ON CONFLICT (message_id) DO NOTHING`;
    if (!inserted) return false;
    await createTransactionalQuotaService(tx).consume({
      actorUserId: j.actorId,
      projectId: j.workspaceId.startsWith('account:') ? null : j.workspaceId,
      metric: 'operations.brief_sends.daily',
      quantity: 1,
      idempotencyKey: 'inbound-reply:' + j.id,
      sourceId: j.id,
      sourceType: 'workbench_inbound_reply',
      metadata: { workspaceId: j.workspaceId, channelId: j.channelId },
    });
    return true;
  });
  if (!claimed) return delay(j, 1);
  const result = await send(j, token, j.id, fitReply(j.answer!, j.provider), AbortSignal.timeout(20000));
  await prisma.$executeRaw`UPDATE workbench_inbound_replies SET status=${result.status},receipt=${result.receipt}
    WHERE message_id=${j.id} AND status='pending'`;
  await recordedReply(j);
}

async function processNext(send: typeof sendNativeReply) {
  const j = await claim();
  if (!j) return 0;
  try {
    if (j.status === 'waiting' && (await recordedReply(j))) return 1;
    if (!j.active || !(await authorized(j))) await terminal(j, 'stopped', '渠道或成员绑定已停用。');
    else if (!j.replyConfigured) await terminal(j, 'failed', '原生回信未就绪，请配置应用 Secret。');
    else if (j.status === 'received') await ask(j);
    else if (j.turnStatus === 'cancelled') await terminal(j, 'stopped', '对话已取消。');
    else if (j.turnStatus !== 'completed' || !j.answer)
      await terminal(j, 'failed', '智能体回答失败，请检查对话执行记录。');
    else await deliverReply(j, send);
  } catch (error) {
    if (error instanceof QuotaError) await terminal(j, 'failed', '当前用量策略未允许原会话回信。');
    else if (error instanceof WorkbenchProblem) await terminal(j, 'failed', error.message);
    else if (j.failures >= 4)
      await terminal(
        j,
        j.status === 'waiting' ? 'unknown' : 'failed',
        '处理多次中断，请核对对话与连接记录。',
      );
    else await delay(j, Math.min(60, 5 * (j.failures + 1)), true);
  }
  return 1;
}

export function createInboundTick(send: typeof sendNativeReply) {
  return () => processNext(send);
}
export const tickInbound = createInboundTick(sendNativeReply);
