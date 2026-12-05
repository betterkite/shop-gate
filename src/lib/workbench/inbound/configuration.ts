import { createHmac, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { projectRoleForUser } from '@/lib/auth/authorization';
import { z } from 'zod';
import { wecomDirectUser, wecomAgentId } from './native-address';
import { encrypt } from '@/lib/crypto';
import { prisma } from '@/lib/db/client';
import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import type { Scope } from '@/lib/workbench/chat/contracts';
import type {
  ChannelDashboard,
  ChannelKeys,
  ChannelPage,
  ChannelSummary,
  Command,
  MessageSummary,
  Provider,
  RouteSummary,
} from './contracts';

const missing = () => new WorkbenchProblem(404, '当前空间找不到该渠道或绑定。');

async function memberRole({ workspaceId, actorId }: Scope) {
  if (workspaceId.startsWith('account:')) return workspaceId === 'account:' + actorId ? 'owner' : null;
  return projectRoleForUser(actorId, workspaceId);
}

export async function checkRouteActor(scope: Scope) {
  // Even a platform administrator must be an explicitly mapped member of this workspace.
  if (!(await memberRole(scope))) throw new WorkbenchProblem(403, '渠道成员已离开工作空间。');
  await Promise.all([
    recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'run'),
    recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'deliver'),
  ]);
}

async function requireManager(scope: Scope) {
  if ((await memberRole(scope)) !== 'owner') throw new WorkbenchProblem(403, '请由空间所有者管理渠道。');
  await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'edit');
}

function masterKey() {
  const master = process.env.ENCRYPTION_KEY;
  if (!master || !/^[0-9a-f]{64}$/i.test(master)) {
    throw new WorkbenchProblem(503, '请先由运维配置服务端 ENCRYPTION_KEY，再保存应用密钥。');
  }
  return master;
}

function sealReplySecret(secret: string) {
  masterKey();
  return encrypt(secret);
}

function seal(provider: Provider, values: ChannelKeys) {
  const { token, encryptKey } = values;
  if (
    provider === 'wxwork' &&
    (!/^[a-zA-Z0-9]{1,32}$/.test(token) ||
      !/^[A-Za-z0-9+/]{43}$/.test(encryptKey) ||
      Buffer.from(encryptKey + '=', 'base64').toString('base64') !== encryptKey + '=')
  ) {
    throw new WorkbenchProblem(422, '请核对企业微信 Token 与 43 位 EncodingAESKey。');
  }
  const master = masterKey();
  const plain = JSON.stringify({ token, encryptKey });
  // The platforms do not sign the callback URL. One verified native source must not be
  // attachable in a second workspace using the same signing and decryption material.
  return {
    sealed: encrypt(plain),
    tag: createHmac('sha256', Buffer.from(master, 'hex')).update(plain).digest('hex'),
  };
}

async function lockedChannel(tx: Prisma.TransactionClient, workspaceId: string, id: string) {
  const [channel] = await tx.$queryRaw<{ provider: Provider; enabled: boolean }[]>`
    SELECT provider,enabled FROM workbench_inbound_channels WHERE workspace_id=${workspaceId} AND id=${id} FOR UPDATE`;
  if (!channel) throw missing();
  return channel;
}

async function stopPending(tx: Prisma.TransactionClient, selector: Prisma.Sql) {
  // Cancel only the turns created by this route. The stable request ID also covers a
  // process that committed submitTurn but has not yet saved the resulting turn ID.
  await tx.$executeRaw`WITH stopped AS (
    UPDATE workbench_inbound_messages m SET stop_requested=true,available_at=CASE WHEN m.claim_id IS NULL THEN clock_timestamp() ELSE m.available_at END FROM workbench_inbound_routes r
    WHERE m.route_id=r.id AND ${selector} AND m.status IN ('received','waiting')
    RETURNING m.id,r.workspace_id,r.actor_id,r.chat_id
  ) UPDATE workbench_chat_turns t SET status='cancelled',claim_id=NULL,finished_at=clock_timestamp()
    FROM stopped s WHERE (t.workspace_id,t.actor_id,t.chat_id,t.request_id)=(s.workspace_id,s.actor_id,s.chat_id,s.id)
    AND t.status IN ('queued','running')`;
}

export async function configure(scope: Scope, data: Command) {
  const { actorId, workspaceId } = scope;
  if (data.action === 'activate') {
    await checkRouteActor(scope);
    return prisma.$transaction(async (tx) => {
      const [route] = await tx.$queryRaw<{ id: string; ready: boolean }[]>`
        SELECT r.id,(c.sealed_reply_secret IS NOT NULL) AS ready FROM workbench_inbound_routes r
        JOIN workbench_inbound_channels c ON c.id=r.channel_id WHERE r.workspace_id=${workspaceId} AND r.actor_id=${actorId}
        AND r.id=${data.routeId} AND r.state='invited' AND c.enabled FOR UPDATE OF r FOR SHARE OF c`;
      if (!route) throw missing();
      if (!route.ready) throw new WorkbenchProblem(409, '原生回信未就绪，请空间所有者配置应用 Secret。');
      const changed =
        await tx.$executeRaw`UPDATE workbench_inbound_routes SET chat_id=${data.chatId},state='active'
        WHERE id=${route.id} AND EXISTS (SELECT 1 FROM workbench_chats WHERE workspace_id=${workspaceId}
          AND actor_id=${actorId} AND id=${data.chatId})`;
      if (!changed) throw new WorkbenchProblem(404, '请选择自己的已有对话。');
    });
  }
  if (data.action === 'revoke') {
    const [route] = await prisma.$queryRaw<
      { actorId: string }[]
    >`SELECT actor_id AS "actorId" FROM workbench_inbound_routes
      WHERE workspace_id=${workspaceId} AND id=${data.routeId}`;
    if (!route) throw missing();
    if (route.actorId !== actorId) await requireManager(scope);
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE workbench_inbound_routes SET state='revoked' WHERE workspace_id=${workspaceId} AND id=${data.routeId}`;
      await stopPending(tx, Prisma.sql`r.id=${data.routeId}`);
    });
  }
  await requireManager(scope);
  if (data.action === 'acknowledge') {
    const changed =
      await prisma.$executeRaw`UPDATE workbench_inbound_messages m SET acknowledged_at=COALESCE(acknowledged_at,clock_timestamp())
      FROM workbench_inbound_channels c WHERE m.channel_id=c.id AND c.workspace_id=${workspaceId}
      AND m.id=${data.messageId} AND m.status IN ('failed','unknown')`;
    if (!changed) throw missing();
    return;
  }
  if (data.action === 'register') {
    if (data.provider === 'wxwork' && !wecomAgentId(data.appId))
      throw new WorkbenchProblem(422, '企业微信 AgentID 必须为有效正整数。');
    const stored = seal(data.provider, data);
    const id = randomUUID();
    const added = await prisma.$executeRaw`INSERT INTO workbench_inbound_channels
      (id,workspace_id,provider,tenant_id,app_id,sealed_keys,source_tag,sealed_reply_secret) VALUES
      (${id},${workspaceId},${data.provider},${data.tenantId},${data.appId},${stored.sealed},${stored.tag},${data.appSecret ? sealReplySecret(data.appSecret) : null})
      ON CONFLICT DO NOTHING`;
    if (!added) throw new WorkbenchProblem(409, '该应用或回调配置已登记，请在原渠道管理。');
    return { id };
  }
  if (data.action === 'invite') await checkRouteActor({ workspaceId, actorId: data.actorId });
  return prisma.$transaction(async (tx) => {
    const channel = await lockedChannel(tx, workspaceId, data.channelId);
    if (data.action === 'rotate') {
      const stored = seal(channel.provider, data);
      try {
        await tx.$executeRaw`UPDATE workbench_inbound_channels SET sealed_keys=${stored.sealed},source_tag=${stored.tag},revision=revision+1,verified_at=NULL
          WHERE id=${data.channelId}`;
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2010' &&
          error.meta?.code === '23505'
        )
          throw new WorkbenchProblem(409, '该回调配置已登记。');
        throw error;
      }
    } else if (data.action === 'reply_credentials') {
      const secret = data.appSecret && sealReplySecret(data.appSecret);
      await tx.$executeRaw`UPDATE workbench_inbound_channels SET sealed_reply_secret=${secret},revision=revision+1 WHERE id=${data.channelId}`;
      if (!secret) await stopPending(tx, Prisma.sql`r.channel_id=${data.channelId}`);
    } else if (data.action === 'toggle') {
      await tx.$executeRaw`UPDATE workbench_inbound_channels SET enabled=${data.enabled},revision=revision+1 WHERE id=${data.channelId}`;
      if (!data.enabled) await stopPending(tx, Prisma.sql`r.channel_id=${data.channelId}`);
    } else {
      if (!channel.enabled) throw new WorkbenchProblem(409, '请先启用渠道。');
      if (channel.provider === 'wxwork' && (data.roomId !== data.senderId || !wecomDirectUser(data.senderId)))
        throw new WorkbenchProblem(422, '企业微信应用单聊的来源会话必须为单个成员 UserID。');
      const added = await tx.$executeRaw`INSERT INTO workbench_inbound_routes
        (id,workspace_id,channel_id,sender_id,room_id,actor_id) VALUES
        (${randomUUID()},${workspaceId},${data.channelId},${data.senderId},${data.roomId},${data.actorId})
        ON CONFLICT (channel_id,room_id,sender_id) WHERE state <> 'revoked' DO NOTHING`;
      if (!added) throw new WorkbenchProblem(409, '该来源成员与会话已绑定，请先撤销原绑定。');
    }
  });
}

async function memberChoices({ workspaceId, actorId }: Scope) {
  const select = { id: true, name: true } as const;
  if (workspaceId === 'account:' + actorId)
    return prisma.authUser.findMany({ where: { id: actorId }, select });
  return prisma.authUser.findMany({
    where: {
      OR: [
        { ownedProjects: { some: { id: workspaceId } } },
        { projectMemberships: { some: { projectId: workspaceId } } },
      ],
    },
    select,
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
}

const cursor = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine((v) => v.length < 19 || v <= '9223372036854775807');
const pageSchema = z.object({
  notice_id: z.uuid().optional(),
  channel_id: z.uuid().optional(),
  recent_before: cursor.optional(),
  notice_before: cursor.optional(),
});
export function channelPage(params: Record<string, unknown>): ChannelPage {
  const parsed = pageSchema.safeParse(params);
  if (!parsed.success) throw new WorkbenchProblem(400, '渠道或翻页位置无效。');
  return parsed.data;
}

function slicePage<T extends { seq: string }>(rows: T[]) {
  return { rows: rows.slice(0, 25), next: rows.length > 25 ? rows[24].seq : null };
}

export async function dashboard(scope: Scope, page: ChannelPage = {}): Promise<ChannelDashboard> {
  const { workspaceId, actorId } = scope;
  const role = await memberRole(scope);
  if (!role) throw new WorkbenchProblem(403, '请在自己的工作空间查看渠道。');
  const manager = role === 'owner';
  const filter = page.channel_id ? Prisma.sql`AND m.channel_id=${page.channel_id}` : Prisma.empty;
  const recentBefore = page.recent_before
    ? Prisma.sql`AND m.seq<${BigInt(page.recent_before)}`
    : Prisma.empty;
  const noticeBefore = page.notice_before
    ? Prisma.sql`AND m.seq<${BigInt(page.notice_before)}`
    : Prisma.empty;
  // Inbox links may point to an item older than the first page. Resolve the UUID inside the owner scope.
  const focus = page.notice_id
    ? Prisma.sql`AND m.seq <= (SELECT n.seq FROM workbench_inbound_messages n
    JOIN workbench_inbound_channels nc ON nc.id=n.channel_id WHERE n.id=${page.notice_id} AND nc.workspace_id=${workspaceId})`
    : Prisma.empty;
  const [channels, routes, messages, chats, members, issues] = await Promise.all([
    prisma.$queryRaw<ChannelSummary[]>`SELECT c.id,c.provider,c.tenant_id AS "tenantId",c.app_id AS "appId",
      c.enabled,c.verified_at AS "verifiedAt",(c.sealed_reply_secret IS NOT NULL) AS "replyConfigured"
      FROM workbench_inbound_channels c WHERE c.workspace_id=${workspaceId} AND (${manager} OR EXISTS
        (SELECT 1 FROM workbench_inbound_routes r WHERE r.channel_id=c.id AND r.actor_id=${actorId} AND r.state<>'revoked'))
      ORDER BY c.provider,c.app_id`,
    prisma.$queryRaw<
      RouteSummary[]
    >`SELECT r.id,r.channel_id AS "channelId",r.sender_id AS "senderId",r.room_id AS "roomId",
      r.actor_id AS "actorId",CASE WHEN r.actor_id=${actorId} THEN r.chat_id END AS "chatId",r.state,
      CASE WHEN c.provider='feishu' THEN '飞书原消息所在会话 '||r.room_id ELSE '企业应用单聊 '||r.sender_id END AS destination
      FROM workbench_inbound_routes r JOIN workbench_inbound_channels c ON c.id=r.channel_id
      WHERE r.workspace_id=${workspaceId} AND (${manager} OR r.actor_id=${actorId}) AND r.state<>'revoked' ORDER BY r.room_id,r.sender_id`,
    prisma.$queryRaw<
      (MessageSummary & { seq: string })[]
    >`SELECT m.seq::text AS seq,m.id,m.message_id AS "nativeMessageId",reply.receipt,m.route_id AS "routeId",m.status,m.detail,m.created_at AS "createdAt"
      FROM workbench_inbound_messages m JOIN workbench_inbound_routes r ON r.id=m.route_id
      LEFT JOIN workbench_inbound_replies reply ON reply.message_id=m.id
      WHERE r.workspace_id=${workspaceId} AND (${manager} OR r.actor_id=${actorId}) ${filter} ${recentBefore} ORDER BY m.seq DESC LIMIT 26`,
    prisma.$queryRaw<{ id: string; title: string }[]>`SELECT id,title FROM workbench_chats
      WHERE workspace_id=${workspaceId} AND actor_id=${actorId} ORDER BY updated_at DESC,id`,
    manager ? memberChoices(scope) : [],
    manager
      ? prisma.$queryRaw<
          { seq: string; id: string; appId: string; nativeMessageId: string; detail: string }[]
        >`SELECT m.seq::text AS seq,m.id,m.message_id AS "nativeMessageId",c.app_id AS "appId",
      COALESCE(m.detail,'请检查处理记录。') AS detail FROM workbench_inbound_messages m
      JOIN workbench_inbound_channels c ON c.id=m.channel_id WHERE c.workspace_id=${workspaceId}
      AND m.status IN ('failed','unknown') AND m.acknowledged_at IS NULL ${filter} ${noticeBefore} ${focus} ORDER BY m.seq DESC LIMIT 26`
      : [],
  ]);
  const recent = slicePage(messages);
  const unresolved = slicePage(issues);
  const notices: ChannelDashboard['notices'] = [];
  if (manager) {
    if (!/^[0-9a-f]{64}$/i.test(process.env.ENCRYPTION_KEY ?? ''))
      notices.push({ id: 'sealing-key', text: '服务端 ENCRYPTION_KEY 尚未就绪，请联系运维。' });
    for (const c of channels) {
      if ((!page.channel_id || page.channel_id === c.id) && c.enabled && !c.replyConfigured)
        notices.push({ id: c.id, text: c.appId + ' 原生回信未就绪，请配置该应用的 Secret。' });
    }
    for (const m of unresolved.rows)
      notices.push({
        id: m.id,
        messageId: m.id,
        text: m.appId + ' · 原消息 ' + m.nativeMessageId + ' · ' + m.detail,
      });
  }
  return {
    workspaceId,
    actorId,
    manager,
    channels,
    routes,
    recent: recent.rows,
    chats,
    members,
    notices,
    page,
    nextNotice: unresolved.next,
    nextRecent: recent.next,
  };
}
