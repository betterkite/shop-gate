import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { decrypt } from '@/lib/crypto';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { checkRouteActor } from './configuration';
import { keys, type NativeMessage, type Provider } from './contracts';
import { feishuCallback, wecomCallback } from './protocol';

interface Registration {
  id: string;
  workspaceId: string;
  provider: Provider;
  tenantId: string;
  appId: string;
  sealedKeys: string;
  revision: number;
}

async function admit(channel: Registration, message: NativeMessage) {
  const { id, workspaceId, revision } = channel;
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([message.senderId, message.roomId, message.messageId, message.text]))
    .digest('hex');
  const [member] = await prisma.$queryRaw<
    { id: string; actorId: string }[]
  >`SELECT id,actor_id AS "actorId" FROM workbench_inbound_routes
    WHERE channel_id=${id} AND sender_id=${message.senderId} AND room_id=${message.roomId} AND state='active'`;
  if (!member) throw new WorkbenchProblem(403, '未授权的渠道来源。');
  await checkRouteActor({ workspaceId, actorId: member.actorId });
  await prisma.$transaction(async (tx) => {
    const [route] = await tx.$queryRaw<{ id: string; actorId: string; chatId: string; ready: boolean }[]>`
      SELECT r.id,r.actor_id AS "actorId",r.chat_id AS "chatId",(c.sealed_reply_secret IS NOT NULL) AS ready
      FROM workbench_chats ch JOIN workbench_inbound_routes r ON (ch.workspace_id,ch.actor_id,ch.id)=(r.workspace_id,r.actor_id,r.chat_id)
      JOIN workbench_inbound_channels c ON c.id=r.channel_id WHERE c.id=${id} AND c.workspace_id=${workspaceId}
      AND c.enabled AND c.revision=${revision} AND r.sender_id=${message.senderId} AND r.room_id=${message.roomId}
      AND r.id=${member.id} AND r.state='active' FOR UPDATE OF ch FOR SHARE OF c,r`;
    if (!route) throw new WorkbenchProblem(403, '未授权的渠道来源。');
    // Record the native message and every event alias in the same transaction. A failed
    // destination check or an event alias collision rolls back a newly inserted message.
    const inserted = await tx.$executeRaw`INSERT INTO workbench_inbound_messages
      (id,channel_id,route_id,message_id,fingerprint,question) VALUES
      (${randomUUID()},${id},${route.id},${message.messageId},${fingerprint},${message.text})
      ON CONFLICT (channel_id,message_id) DO NOTHING`;
    if (inserted) {
      if (!route.ready) throw new WorkbenchProblem(409, '原生回信未就绪，请空间所有者配置应用 Secret。');
      // The member has resumed this conversation, even when its next turn is still waiting in the inbox.
      await tx.$executeRaw`UPDATE workbench_chats SET updated_at=clock_timestamp()
        WHERE workspace_id=${workspaceId} AND actor_id=${route.actorId} AND id=${route.chatId}`;
    } else {
      const [old] = await tx.$queryRaw<
        { fingerprint: string }[]
      >`SELECT fingerprint FROM workbench_inbound_messages
        WHERE channel_id=${id} AND message_id=${message.messageId}`;
      if (old?.fingerprint !== fingerprint) throw new WorkbenchProblem(409, '渠道消息编号与已有记录冲突。');
    }
    const linked =
      await tx.$executeRaw`INSERT INTO workbench_inbound_event_ids(channel_id,event_id,message_id)
      VALUES (${id},${message.eventId},${message.messageId}) ON CONFLICT (channel_id,event_id) DO NOTHING`;
    if (!linked) {
      const [event] = await tx.$queryRaw<
        { message_id: string }[]
      >`SELECT message_id FROM workbench_inbound_event_ids
        WHERE channel_id=${id} AND event_id=${message.eventId}`;
      if (event?.message_id !== message.messageId)
        throw new WorkbenchProblem(409, '渠道事件编号与已有消息冲突。');
    }
  });
}

const privateHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
// Preserve the exact UTF-8 body, including a BOM, for Feishu's signature over the wire bytes.
async function callbackBody(req: Request) {
  const reader = req.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 65536) throw new WorkbenchProblem(413, '回调正文过长。');
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, length));
  } catch (error) {
    if (error instanceof WorkbenchProblem) throw error;
    throw new WorkbenchProblem(422, '回调正文编码无效。');
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function receiveInboundCallback(req: Request, id: string) {
  if (!z.uuid().safeParse(id).success) throw new WorkbenchProblem(404, '渠道不存在。');
  const [channel] = await prisma.$queryRaw<Registration[]>`SELECT id,workspace_id AS "workspaceId",provider,
    tenant_id AS "tenantId",app_id AS "appId",sealed_keys AS "sealedKeys",revision
    FROM workbench_inbound_channels WHERE id=${id} AND enabled`;
  if (!channel) throw new WorkbenchProblem(404, '渠道不存在。');
  if (req.method !== 'POST' && (channel.provider !== 'wxwork' || req.method !== 'GET'))
    throw new WorkbenchProblem(405, '不支持此回调方法。');
  const raw = req.method === 'POST' ? await callbackBody(req) : '';
  const source = { ...channel, keys: keys.parse(JSON.parse(decrypt(channel.sealedKeys))) };
  const result =
    channel.provider === 'feishu'
      ? feishuCallback(source, req.headers, raw)
      : wecomCallback(source, new URL(req.url).searchParams, req.method === 'GET' ? null : raw);

  if (result.kind === 'challenge') {
    const changed =
      await prisma.$executeRaw`UPDATE workbench_inbound_channels SET verified_at=clock_timestamp()
      WHERE id=${id} AND enabled AND revision=${channel.revision}`;
    if (!changed) throw new WorkbenchProblem(409, '渠道配置已变更。');
    return channel.provider === 'feishu'
      ? Response.json({ challenge: result.value }, { headers: privateHeaders })
      : new Response(result.value, {
          headers: { ...privateHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
        });
  }
  if (result.kind === 'message') await admit(channel, result.message);
  return channel.provider === 'feishu'
    ? Response.json({ code: 0 }, { headers: privateHeaders })
    : new Response(null, { headers: privateHeaders });
}
