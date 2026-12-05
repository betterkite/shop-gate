import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import type { PiAgentModelProvider } from '@/lib/agent/types';
import { createAgent, publishAgent } from '@/lib/workbench/agents/registry';
import { createAgentExecutor } from '@/lib/workbench/agents/runtime';
import { createChatTick } from '@/lib/workbench/chat/runtime';
import { getChat, submitTurn } from '@/lib/workbench/chat/store';
import { nativeReplyFixtures, fixtureSecret } from '@/lib/workbench/inbound/__fixtures__/native-replies';
import { tickInbound } from '@/lib/workbench/inbound/runtime';
import {
  encryptedEvent,
  encryptedWecom,
  feishu,
  feishuEvent,
  wxText,
  wxwork,
} from '@/lib/workbench/inbound/__fixtures__/callbacks';
import type { ChannelDashboard, Command, Provider, Source } from '@/lib/workbench/inbound/contracts';
import { GET, POST } from './route';
import { GET as challenge, POST as callback } from './callback/[id]/route';

const fixture = vi.hoisted(() => {
  // The existing serial acceptance runner already enables the connections suite.
  const enabled =
    process.env.SHOPGATE_INBOUND_TEST_POSTGRES === '1' ||
    process.env.SHOPGATE_CONNECTIONS_TEST_POSTGRES === '1';
  if (enabled) vi.stubEnv('ENCRYPTION_KEY', '5f'.repeat(32));
  return { enabled };
});
let db: PrismaClient;
vi.mock('@/lib/db/client', () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, key) {
        const member = Reflect.get(db, key);
        return typeof member === 'function' ? member.bind(db) : member;
      },
    },
  ),
}));
vi.mock('@/lib/auth/access', () => ({
  getAuthSession: async (headers: Headers) => {
    const id = headers.get('fixture-member');
    return id
      ? {
          user: { id, role: id === 'outsider' ? 'admin' : 'member' },
          session: { id: 'session-' + id, userId: id },
        }
      : null;
  },
}));

const team = 'inbound-project';
const actorId = 'member';
const scope = { actorId, workspaceId: team };
const api = 'http://localhost/api/workbench/inbound';
const cfg = (actor: string, data: Command, workspace = team, extra: Record<string, string> = {}) =>
  POST(
    new Request(api + '?workspace_id=' + encodeURIComponent(workspace), {
      method: 'POST',
      headers: { 'fixture-member': actor, 'content-type': 'application/json', ...extra },
      body: JSON.stringify(data),
    }),
  );
async function save(actor: string, data: Command) {
  const res = await cfg(actor, data);
  expect(await res.json()).toMatchObject({ success: true });
}
async function view(actor = 'owner', page = ''): Promise<ChannelDashboard> {
  const response = await GET(
    new Request(api + '?workspace_id=' + team + page, { headers: { 'fixture-member': actor } }),
  );
  return (await response.json()).data;
}
const register = (source: Source): Command => ({
  action: 'register',
  provider: source.provider,
  tenantId: source.tenantId,
  appId: source.appId,
  ...source.keys,
  appSecret: fixtureSecret,
});
async function throughProxy(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const response = await proxy(req);
  if (response.headers.get('x-middleware-next') !== '1') return response;
  return req.method === 'GET' ? challenge(req, ctx) : callback(req, ctx);
}
async function native(
  channelId: string,
  provider: Provider,
  opts: { sender?: string; room?: string; text?: string; messageId?: string; eventId?: string } = {},
) {
  const ctx = { params: Promise.resolve({ id: channelId }) };
  // Caller-controlled destination and workspace in the query must never determine either scope or reply address.
  const url = new URL(api + '/callback/' + channelId);
  url.searchParams.set('workspace_id', 'another-workspace');
  url.searchParams.set('reply_url', 'https://unregistered.invalid');
  if (provider === 'wxwork') {
    const payload = wxText()
      .replace('native-member', opts.sender ?? 'native-member')
      .replace('18446744073709551610', opts.messageId ?? '18446744073709551610')
      .replace('渠道提问', opts.text ?? '渠道提问');
    const { raw, query } = encryptedWecom(payload);
    for (const [k, v] of query) url.searchParams.append(k, v);
    return throughProxy(new NextRequest(url, { method: 'POST', body: raw }), ctx);
  }
  const event = feishuEvent();
  Object.assign(event.header, { event_id: opts.eventId ?? event.header.event_id });
  Object.assign(event.event.message, {
    message_id: opts.messageId ?? event.event.message.message_id,
    chat_id: opts.room ?? event.event.message.chat_id,
    content: JSON.stringify({ text: opts.text ?? '渠道提问', reply_url: 'https://unregistered.invalid' }),
  });
  if (opts.sender) event.event.sender.sender_id.open_id = opts.sender;
  const { headers, raw } = encryptedEvent(event);
  return throughProxy(new NextRequest(url, { method: 'POST', body: raw, headers }), ctx);
}

describe.runIf(fixture.enabled)(
  'native inbound text, membership, delivery and durable accounting on isolated PostgreSQL',
  () => {
    let database: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    let agentId: string;
    beforeAll(async () => {
      vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
      database = await openWorkbenchDatabase('product');
      db = new PrismaClient({ datasourceUrl: database.url });
      const profile = await db.permissionProfile.create({
        data: {
          key: 'inbound-test',
          name: '渠道成员',
          grants: {
            create: [
              'workbench.read',
              'workbench.run',
              'workbench.edit',
              'workbench.deliver',
              'project.read',
              'project.update',
              'agent.run',
            ].map((permissionKey) => ({ permissionKey })),
          },
        },
      });
      for (const id of ['owner', actorId, 'outsider']) {
        await db.authUser.create({
          data: {
            id,
            name: id,
            email: id + '@fixture.invalid',
            permissionProfileId: profile.id,
            role: id === 'outsider' ? 'admin' : 'member',
          },
        });
        await db.authSession.create({
          data: {
            userId: id,
            id: 'session-' + id,
            token: randomUUID(),
            expiresAt: new Date(Date.now() + 3_600_000),
          },
        });
      }
      await db.project.create({
        data: {
          id: team,
          name: '入站验收',
          ownerId: 'owner',
          memberships: { create: { userId: actorId, role: 'editor' } },
        },
      });
      const agent = await createAgent(scope, {
        name: '渠道助手',
        purpose: '本地验收',
        prompt: '回答问题',
        model: PI_AGENT_DEFAULT_MODEL,
        maxTurns: 1,
        capabilities: [],
      });
      await publishAgent(scope, agent.id, agent.revision);
      agentId = agent.id;
    }, 60000);

    beforeEach(async () => {
      // Each suite owns a separate database created by openWorkbenchDatabase.
      await db.$executeRaw`TRUNCATE workbench_inbound_replies,workbench_chat_memory_settings,workbench_chat_memories,workbench_inbound_event_ids,workbench_inbound_messages,workbench_inbound_routes,workbench_inbound_channels,workbench_chat_continuations,workbench_chat_turns,workbench_chats CASCADE`;
      vi.stubGlobal(
        'fetch',
        vi.fn(() => {
          throw new Error('Unexpected transport call in isolated test');
        }),
      );
    });
    afterEach(() => vi.unstubAllGlobals());
    afterAll(async () => {
      try {
        await db?.$disconnect();
      } finally {
        await database?.close();
        vi.unstubAllEnvs();
      }
    });

    async function setup(provider: Provider, activate = true) {
      const source = provider === 'wxwork' ? wxwork : feishu;
      await save('owner', register(source));
      const channel = (await view()).channels.find((c) => c.provider === provider)!;
      const senderId = provider === 'wxwork' ? 'native-member' : 'ou_fixture';
      const roomId = provider === 'wxwork' ? senderId : 'oc_fixture';
      const invite = {
        action: 'invite' as const,
        channelId: channel.id,
        actorId,
        senderId,
        roomId,
      };
      await save('owner', invite);
      const routeId = (await view()).routes.find((r) => r.channelId === channel.id)!.id;
      const { chatId } = await submitTurn(scope, {
        action: 'start',
        request_id: randomUUID(),
        agent_id: agentId,
        version: 1,
        question: '此前的对话',
      });
      await createChatTick(async () => ({ text: '已有上下文' }))();
      expect((await getChat(scope, chatId)).turns[0]).toMatchObject({
        status: 'completed',
        answer: '已有上下文',
      });
      if (activate) await save(actorId, { action: 'activate', routeId, chatId });
      return { channelId: channel.id, chatId, routeId, invite };
    }

    it('requires a signed-in owner for setup and the mapped member to consent to their own existing conversation', async () => {
      expect((await cfg('', register(feishu))).status).toBe(401);
      expect((await cfg(actorId, register(feishu))).status).toBe(403);
      expect((await cfg('owner', register(feishu), team, { 'sec-fetch-site': 'cross-site' })).status).toBe(
        403,
      );
      const { channelId, routeId, chatId, invite } = await setup('feishu', false);
      expect((await cfg('owner', { ...invite, actorId: 'outsider', senderId: 'ou_other' })).status).toBe(403);
      // Legacy clients cannot substitute a separate webhook, even when they know a binding ID.
      expect((await cfg('owner', { ...invite, connectionId: randomUUID() } as Command)).status).toBe(422);
      expect((await cfg('owner', { action: 'activate', chatId, routeId })).status).toBe(404);
      const other = await submitTurn(
        { workspaceId: team, actorId: 'owner' },
        { action: 'start', request_id: randomUUID(), agent_id: agentId, version: 1, question: '私有对话' },
      );
      expect((await cfg(actorId, { action: 'activate', chatId: other.chatId, routeId })).status).toBe(404);
      expect((await native(channelId, 'feishu')).status).toBe(403);
      await save(actorId, { action: 'activate', chatId, routeId });
      expect((await native(channelId, 'feishu', { sender: 'ou_unknown' })).status).toBe(403);
      expect((await native(channelId, 'feishu', { room: 'oc_other' })).status).toBe(403);
      expect((await view()).recent).toHaveLength(0);
      expect((await view()).routes[0].chatId).toBeNull();
      expect((await cfg('owner', register(feishu), 'account:owner')).status).toBe(409);
      expect(JSON.stringify(await view())).not.toContain(feishu.keys.token);
      const [row] = await db.$queryRaw<
        { sealed_keys: string }[]
      >`SELECT sealed_keys FROM workbench_inbound_channels WHERE id=${channelId}`;
      expect(row.sealed_keys).toMatch(/^v2:/);
      expect(row.sealed_keys).not.toContain(feishu.keys.encryptKey);
      expect(JSON.stringify(await view())).not.toContain(fixtureSecret);
      const [secret] = await db.$queryRaw<
        { sealed: string }[]
      >`SELECT sealed_reply_secret AS sealed FROM workbench_inbound_channels WHERE id=${channelId}`;
      expect(secret.sealed).toMatch(/^v2:/);
      expect(secret.sealed).not.toContain(fixtureSecret);
    });

    it.each(['feishu', 'wxwork'] as const)(
      'queues one native %s message and bills one model run and one fixed-destination reply under replay',
      async (provider) => {
        const { channelId, chatId } = await setup(provider);
        const ctx = { params: Promise.resolve({ id: channelId }) };
        if (provider === 'wxwork') {
          const { query, encrypted } = encryptedWecom('12345678');
          query.set('echostr', encrypted);
          const res = await throughProxy(new NextRequest(api + '/callback/' + channelId + '?' + query), ctx);
          expect(await res.text()).toBe('12345678');
        } else {
          const { raw } = encryptedEvent({
            type: 'url_verification',
            token: feishu.keys.token,
            challenge: 'probe',
          });
          const res = await throughProxy(
            new NextRequest(api + '/callback/' + channelId, { method: 'POST', body: raw }),
            ctx,
          );
          expect(await res.json()).toEqual({ challenge: 'probe' });
        }
        expect((await view()).channels[0].verifiedAt).toBeTruthy();
        const acks = await Promise.all([native(channelId, provider), native(channelId, provider)]);
        expect(acks.map((x) => x.status)).toEqual([200, 200]);
        expect((await native(channelId, provider, { eventId: 'new-envelope' })).status).toBe(200);
        expect((await native(channelId, provider, { text: '编号冲突' })).status).toBe(409);
        if (provider === 'feishu')
          expect(
            (await native(channelId, provider, { eventId: 'new-envelope', messageId: 'different-message' }))
              .status,
          ).toBe(409);
        const [message] = (await view()).recent;
        expect((await view()).recent).toHaveLength(1);
        if (provider === 'wxwork') {
          // Simulate a process that committed submitTurn and died before recording its turn ID.
          await submitTurn(scope, {
            action: 'ask',
            chat_id: chatId,
            after_turn: 1,
            request_id: message.id,
            question: '渠道提问',
          });
        }
        await Promise.all([tickInbound(), tickInbound()]);
        const chat = await getChat(scope, chatId);
        expect(chat.turns).toHaveLength(2);
        const turn = chat.turns[1];
        expect(turn.question).toBe('渠道提问');
        const modelInputs: string[] = [];
        const model: PiAgentModelProvider = {
          name: 'in-process',
          async *complete(req) {
            modelInputs.push(JSON.stringify(req.messages));
            yield { type: 'text_delta', delta: '渠道回答' };
            yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 } };
            yield { type: 'finish', reason: 'stop' };
          },
        };
        await createChatTick(createAgentExecutor(() => model))();
        expect(modelInputs).toHaveLength(1);
        expect(modelInputs[0]).toContain('已有上下文');
        const fixture = nativeReplyFixtures[provider];
        const transport = vi.fn<typeof fetch>(async (url) => {
          if (String(url) === fixture.tokenUrl) return Response.json(fixture.tokenResponse);
          if (String(url) === fixture.sendUrl) return Response.json(fixture.sendResponse);
          throw new Error('Unexpected transport destination');
        });
        vi.stubGlobal('fetch', transport);
        await Promise.all([tickInbound(), tickInbound()]);
        expect((await view()).recent[0].status).toBe('sent');
        expect(transport).toHaveBeenCalledTimes(2);
        const [[tokenUrl, auth], [sendUrl, send]] = transport.mock.calls;
        expect(String(tokenUrl)).toBe(fixture.tokenUrl);
        expect(String(sendUrl)).toBe(fixture.sendUrl);
        expect(auth?.redirect).toBe('error');
        expect(send?.redirect).toBe('error');
        if (provider === 'feishu') {
          expect(auth?.method).toBe('POST');
          expect(JSON.parse(String(auth?.body))).toEqual(nativeReplyFixtures.feishu.tokenRequest);
          expect(new Headers(send?.headers).get('authorization')).toBe('Bearer fixture-feishu-access');
        } else {
          expect(auth?.method).toBe('GET');
          expect(auth?.body).toBeUndefined();
        }
        expect(send?.method).toBe('POST');
        expect(JSON.parse(String(send?.body))).toEqual(
          provider === 'feishu'
            ? { msg_type: 'text', content: JSON.stringify({ text: '渠道回答' }), uuid: message.id }
            : { touser: 'native-member', agentid: 1000042, msgtype: 'text', text: { content: '渠道回答' } },
        );
        const [journal] = await db.$queryRaw<
          { receipt: string }[]
        >`SELECT receipt FROM workbench_inbound_replies WHERE message_id=${message.id}`;
        expect(journal.receipt).toBe(provider === 'feishu' ? 'om_fixture_answer' : 'fixture_wx_reply');
        expect((await view()).recent[0].receipt).toBe(journal.receipt);
        // Recover a lost local acknowledgement after a provider receipt has already been saved.
        await db.$executeRaw`UPDATE workbench_inbound_messages SET status='waiting',available_at=now() WHERE id=${message.id}`;
        expect(await tickInbound()).toBe(1);
        expect((await view()).recent[0].status).toBe('sent');
        expect(transport).toHaveBeenCalledTimes(2);
        expect((await native(channelId, provider)).status).toBe(200);
        expect(await tickInbound()).toBe(0);
        const [operation] = await db.$queryRaw<
          { id: string }[]
        >`SELECT id FROM workbench_agent_operations WHERE workspace_id=${team} AND operation_id=${'chat:' + turn.id}`;
        expect(
          await db.usageEvent.count({ where: { sourceId: operation.id, metric: 'agent.requests.daily' } }),
        ).toBe(1);
        expect(
          await db.usageEvent.count({
            where: { sourceId: operation.id, metric: 'llm.total_tokens.monthly' },
          }),
        ).toBe(1);
        expect(
          await db.usageEvent.count({
            where: { sourceId: message.id, metric: 'operations.brief_sends.daily' },
          }),
        ).toBe(1);
      },
    );

    it('keeps an uncertain reply and its owner notice durable through callbacks and acknowledgement, without resending', async () => {
      const { channelId } = await setup('feishu');
      expect((await native(channelId, 'feishu')).ok).toBe(true);
      await tickInbound();
      await createChatTick(async () => ({ text: '回复' }))();
      const transport = vi.fn<typeof fetch>(async (url) => {
        if (String(url) === nativeReplyFixtures.feishu.tokenUrl)
          return Response.json(nativeReplyFixtures.feishu.tokenResponse);
        throw new Error('simulated lost channel acknowledgement');
      });
      vi.stubGlobal('fetch', transport);
      await tickInbound();
      expect((await native(channelId, 'feishu')).ok).toBe(true);
      expect(await tickInbound()).toBe(0);
      expect(transport).toHaveBeenCalledTimes(2);
      const data = await view();
      expect(data.recent[0].status).toBe('unknown');
      expect(data.notices).toHaveLength(1);
      expect((await view(actorId)).notices).toEqual([]);
      expect((await cfg(actorId, { action: 'acknowledge', messageId: data.recent[0].id })).status).toBe(403);
      await save('owner', { action: 'acknowledge', messageId: data.recent[0].id });
      expect((await view()).notices).toEqual([]);
      expect((await view()).recent[0].status).toBe('unknown');
    });

    it('requires native credentials and stops before admission when a binding loses its application secret', async () => {
      const { channelId, routeId, chatId, invite } = await setup('wxwork', false);
      expect((await cfg('owner', { ...invite, senderId: '@all', roomId: '@all' })).status).toBe(422);
      expect((await cfg('owner', { ...invite, senderId: 'another', roomId: invite.roomId })).status).toBe(
        422,
      );
      expect(
        (await cfg(actorId, { action: 'reply_credentials', channelId, appSecret: 'other' })).status,
      ).toBe(403);
      await save('owner', { action: 'reply_credentials', channelId, appSecret: null });
      expect((await cfg(actorId, { action: 'activate', routeId, chatId })).status).toBe(409);
      const missing = await view();
      expect(missing.channels[0].replyConfigured).toBe(false);
      expect(missing.notices[0].text).toContain('原生回信未就绪');
      await save('owner', { action: 'reply_credentials', channelId, appSecret: fixtureSecret });
      await save(actorId, { action: 'activate', routeId, chatId });
      await save('owner', { action: 'reply_credentials', channelId, appSecret: null });
      expect((await native(channelId, 'wxwork')).status).toBe(409);
      expect((await view()).recent).toEqual([]);
      expect(await tickInbound()).toBe(0);
      expect(fetch).not.toHaveBeenCalled();
    });

    it('stops a revoked route between token acquisition and the send intent', async () => {
      const { channelId, routeId } = await setup('wxwork');
      await native(channelId, 'wxwork');
      await tickInbound();
      await createChatTick(async () => ({ text: '原会话回答' }))();
      const transport = vi.fn<typeof fetch>(async (url) => {
        expect(String(url)).toBe(nativeReplyFixtures.wxwork.tokenUrl);
        await save(actorId, { action: 'revoke', routeId });
        return Response.json(nativeReplyFixtures.wxwork.tokenResponse);
      });
      vi.stubGlobal('fetch', transport);
      await tickInbound();
      await tickInbound();
      const [message] = (await view()).recent;
      expect(message.status).toBe('stopped');
      expect(transport).toHaveBeenCalledTimes(1);
      const [intent] = await db.$queryRaw<
        { present: boolean }[]
      >`SELECT EXISTS(SELECT FROM workbench_inbound_replies WHERE message_id=${message.id}) AS present`;
      expect(intent.present).toBe(false);
      expect(
        await db.usageEvent.count({
          where: { sourceId: message.id, metric: 'operations.brief_sends.daily' },
        }),
      ).toBe(0);
    });

    it('reconciles a stale, committed send intent without submitting to the application again', async () => {
      const { channelId } = await setup('wxwork');
      await native(channelId, 'wxwork');
      await tickInbound();
      await createChatTick(async () => ({ text: '原会话回答' }))();
      const [message] = (await view()).recent;
      await db.$executeRaw`INSERT INTO workbench_inbound_replies(message_id,status,created_at)
        VALUES (${message.id},'pending',now()-interval '5 minutes')`;
      expect(await tickInbound()).toBe(1);
      expect((await view()).recent[0].status).toBe('unknown');
      await native(channelId, 'wxwork');
      expect(await tickInbound()).toBe(0);
      expect(fetch).not.toHaveBeenCalled();
    });

    it('pages receipts and unresolved owner notices independently across both channels without skipping older items', async () => {
      const fe = await setup('feishu');
      const wx = await setup('wxwork');
      for (const [route, count] of [
        [fe, 52],
        [wx, 1],
      ] as const) {
        await db.$executeRaw`INSERT INTO workbench_inbound_messages(id,channel_id,route_id,message_id,fingerprint,status)
          SELECT gen_random_uuid()::text,${route.channelId},${route.routeId},'page-'||i::text,'fixture','failed'
          FROM generate_series(1,${count}::integer) i`;
      }
      const q = '&channel_id=' + fe.channelId;
      const first = await view('owner', q);
      expect(first.recent).toHaveLength(25);
      expect(first.notices).toHaveLength(25);
      expect(first.nextNotice).toBeTruthy();
      expect(first.nextRecent).toBeTruthy();
      await save('owner', { action: 'acknowledge', messageId: first.notices[0].id });
      const notices = await view('owner', q + '&notice_before=' + first.nextNotice);
      expect(notices.notices).toHaveLength(25);
      expect(notices.recent.map((m) => m.id)).toEqual(first.recent.map((m) => m.id));
      const last = await view('owner', q + '&notice_before=' + notices.nextNotice);
      expect(last.notices).toHaveLength(2);
      expect(last.nextNotice).toBeNull();
      const focused = await view('owner', '&notice_id=' + last.notices[1].id);
      expect(focused.notices[0].id).toBe(last.notices[1].id);
      expect((await view(actorId, '&notice_id=' + last.notices[1].id)).notices).toEqual([]);
      expect(new Set([...first.notices, ...notices.notices, ...last.notices].map((m) => m.id)).size).toBe(52);
      const older = await view(actorId, q + '&recent_before=' + first.nextRecent);
      expect(older.recent).toHaveLength(25);
      expect(older.notices).toHaveLength(0);
      const wxOnly = await view('owner', '&channel_id=' + wx.channelId);
      expect(wxOnly.notices).toHaveLength(1);
      expect(wxOnly.recent[0].routeId).toBe(wx.routeId);
      const invalid = await GET(
        new Request(api + '?workspace_id=' + team + '&notice_before=broken', {
          headers: { 'fixture-member': 'owner' },
        }),
      );
      expect(invalid.status).toBe(400);
    });
    it('allows a bound private chat to expire while retaining its native replay record', async () => {
      const { channelId, chatId } = await setup('feishu');
      expect((await native(channelId, 'feishu')).ok).toBe(true);
      await tickInbound();
      await createChatTick(async () => ({ text: '已完成' }))();
      await db.$executeRaw`DELETE FROM workbench_chats WHERE workspace_id=${team} AND actor_id=${actorId} AND id=${chatId}`;
      expect((await native(channelId, 'feishu')).status).toBe(403);
      await tickInbound();
      const data = await view();
      expect(data.routes).toHaveLength(0);
      expect(data.recent.map((m) => m.status)).toEqual(['stopped']);
    });

    it('stops the mapped queued turn and unsubmitted inbox messages when a channel is disabled and re-enabled', async () => {
      const { channelId, chatId } = await setup('feishu');
      expect((await native(channelId, 'feishu')).ok).toBe(true);
      await tickInbound();
      expect(
        (await native(channelId, 'feishu', { eventId: 'e2', messageId: 'm2', text: '另一条提问' })).ok,
      ).toBe(true);
      await save('owner', { action: 'toggle', channelId, enabled: false });
      await save('owner', { action: 'toggle', channelId, enabled: true });
      await tickInbound();
      await tickInbound();
      expect((await view()).recent.map((r) => r.status)).toEqual(['stopped', 'stopped']);
      const chat = await getChat(scope, chatId);
      expect(chat.turns.map((t) => t.status)).toEqual(['completed', 'cancelled']);
      const execute = vi.fn(async () => ({ text: 'unexpected run' }));
      await createChatTick(execute)();
      expect(execute).not.toHaveBeenCalled();
    });

    it('rechecks membership, destination, revocation and key rotation after the initial setup', async () => {
      const { channelId, chatId, routeId } = await setup('feishu');
      await save('owner', { action: 'reply_credentials', channelId, appSecret: null });
      expect((await native(channelId, 'feishu')).status).toBe(409);
      expect((await view()).notices[0].text).toContain('原生回信未就绪');
      expect((await view()).channels[0].replyConfigured).toBe(false);
      await save('owner', { action: 'reply_credentials', channelId, appSecret: fixtureSecret });
      expect((await native(channelId, 'feishu')).ok).toBe(true);
      await db.projectMembership.delete({
        where: { projectId_userId: { projectId: team, userId: actorId } },
      });
      try {
        expect((await native(channelId, 'feishu')).status).toBe(403);
        await tickInbound();
        expect((await getChat(scope, chatId)).turns).toHaveLength(1);
        expect((await view()).recent[0].status).toBe('failed');
      } finally {
        await db.projectMembership.create({ data: { projectId: team, userId: actorId, role: 'editor' } });
      }
      await save('owner', {
        action: 'rotate',
        channelId,
        token: 'new-fixture-token',
        encryptKey: 'new-fixture-encryption',
      });
      expect((await native(channelId, 'feishu')).status).toBe(403);
      await save('owner', { action: 'rotate', channelId, ...feishu.keys });
      await save(actorId, { action: 'revoke', routeId });
      expect((await native(channelId, 'feishu')).status).toBe(403);
    });
  },
);
