import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '@/app/api/workbench/chat/route';
import { OpenAICompatibleProvider } from '@/lib/agent/providers/openai-compatible';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { createAgent, publishAgent, updateAgent } from '@/lib/workbench/agents/registry';
import { createAgentExecutor } from '@/lib/workbench/agents/runtime';
import { getRun, publishFlow, saveFlow } from '@/lib/workbench/flows/store';
import { createChatTick } from '@/lib/workbench/chat/runtime';
import { recheckWorkbenchActor } from '@/lib/workbench/access';
import { changeChat, readShared } from '@/lib/workbench/chat/controls';
import { tickContinuations, getChat } from '@/lib/workbench/chat/store';
import type { ChatAction } from '@/lib/workbench/chat/contracts';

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
// Replace cookie decoding only. Session validity, role, membership, capability, quota and operation ledgers use PostgreSQL.
vi.mock('@/lib/auth/access', () => ({
  getAuthSession: async (headers: Headers) => {
    const actor = headers.get('fixture-user');
    return actor
      ? { user: { id: actor, role: 'member' }, session: { id: 'session-' + actor, userId: actor } }
      : null;
  },
}));

const team = { workspaceId: 'team-chat', actorId: 'mei' };
const params = (actor: string, ws: string, data?: object, query: Record<string, string> = {}) =>
  new Request('http://localhost/api/workbench/chat?' + new URLSearchParams({ workspace_id: ws, ...query }), {
    method: data ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'fixture-user': actor },
    body: data ? JSON.stringify(data) : undefined,
  });
const post = (data: ChatAction, actor = 'mei', ws = team.workspaceId) => POST(params(actor, ws, data));
const read = (query: Record<string, string>, actor = 'mei', ws = team.workspaceId) =>
  GET(params(actor, ws, undefined, query));
async function asked(data: ChatAction, ws = team.workspaceId) {
  const res = await post(data, 'mei', ws);
  if (res.status !== 200) throw new Error(JSON.stringify(await res.json()));
  return (await res.json()) as { chatId: string; turnId: string };
}
const definition = {
  name: '经营助手',
  purpose: '材料核对',
  prompt: '初版指令',
  model: PI_AGENT_DEFAULT_MODEL,
  maxTurns: 1,
  capabilities: [],
};
async function released(ws = team.workspaceId) {
  const scope = { ...team, workspaceId: ws };
  const agent = await createAgent(scope, definition);
  await publishAgent(scope, agent.id, agent.revision);
  return agent.id;
}
const start = (agent_id: string, question = '本周库存？'): ChatAction => ({
  action: 'start',
  request_id: randomUUID(),
  agent_id,
  version: 1,
  question,
});

function adapter(reply: (call: number) => string | Promise<string> = (n) => '答复 ' + n) {
  const requests: { messages: { role: string; content: string }[] }[] = [];
  const fetchImpl: typeof fetch = async (_url, options) => {
    const payload = JSON.parse(String(options?.body));
    requests.push(payload);
    const chunk = {
      id: 'local',
      model: payload.model,
      choices: [{ index: 0, delta: { content: await reply(requests.length) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
    };
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  };
  const execute = createAgentExecutor(
    () => new OpenAICompatibleProvider({ apiKey: 'offline-fixture', fetchImpl, maxRetries: 0 }),
  );
  return { requests, execute, tick: createChatTick(execute) };
}

describe.runIf(process.env.SHOPGATE_CHAT_TEST_POSTGRES === '1')(
  'private chat with a native isolated DB and in-process PI transport',
  () => {
    let fixtureDb: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    beforeAll(async () => {
      vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
      fixtureDb = await openWorkbenchDatabase('product');
      db = new PrismaClient({ datasourceUrl: fixtureDb.url });
      const profile = await db.permissionProfile.create({
        data: {
          key: 'chat-test',
          name: '测试成员',
          grants: {
            create: ['workbench.run', 'workbench.read', 'project.read', 'agent.run'].map((permissionKey) => ({
              permissionKey,
            })),
          },
        },
      });
      for (const id of ['mei', 'lin']) {
        await db.authUser.create({
          data: { id, email: id + '@example.invalid', name: id, permissionProfileId: profile.id },
        });
        await db.authSession.create({
          data: {
            userId: id,
            id: 'session-' + id,
            token: randomUUID(),
            expiresAt: new Date(Date.now() + 3600000),
          },
        });
      }
      await db.project.create({
        data: {
          id: team.workspaceId,
          name: '共享项目',
          ownerId: 'lin',
          memberships: { create: { userId: 'mei', role: 'editor' } },
        },
      });
    }, 60000);
    it('keeps a queued follow-up and its acceptance criteria in the same chat and revokes shared access', async () => {
      const id = await released();
      const { chatId } = await asked(start(id));
      const model = adapter();
      await changeChat(team, chatId, { action: 'intent', goal: '复核库存', acceptance: '列出数据日期', revision: 0 });
      await expect(changeChat(team, chatId, { action: 'intent', goal: '', acceptance: '', revision: 0 })).rejects.toThrow('已更新');
      const job = { action: 'queue' as const, question: '复核库存明细', requestId: randomUUID() };
      expect(await changeChat(team, chatId, job)).toEqual(await changeChat(team, chatId, job));
      expect((await getChat(team, chatId)).continuations).toHaveLength(1);
      await tickContinuations();
      expect((await getChat(team, chatId)).chat.turnCount).toBe(1);
      await model.tick();
      await tickContinuations();
      expect((await getChat(team, chatId)).chat.turnCount).toBe(2);
      expect((await getChat(team, chatId)).continuations).toHaveLength(0);
      await model.tick();
      expect(JSON.stringify(model.requests.at(-1))).toContain('列出数据日期');
      const reader = { ...team, actorId: 'lin' };
      await expect(changeChat(reader, chatId, job)).rejects.toThrow();
      const share = await changeChat(team, chatId, { action: 'share', enable: true });
      const sharedId = 'sharedId' in share ? share.sharedId : null;
      expect(sharedId).toBeTruthy();
      const shared = await readShared(reader, sharedId!);
      expect(shared.turns.map(x => x.question)).toEqual(['本周库存？','复核库存明细']);
      await changeChat(team, chatId, { action: 'share', enable: false });
      await expect(readShared(reader, sharedId!)).rejects.toThrow();
    });

    it('requires live membership for both sides of a shared link even when the actors are platform admins', async () => {
      const workspaceId = randomUUID();
      const source = { workspaceId, actorId: randomUUID() };
      const viewer = { workspaceId, actorId: randomUUID() };
      const owner = { workspaceId, actorId: 'lin' };
      for (const { actorId } of [source, viewer]) {
        await db.authUser.create({ data: { id: actorId, name: actorId, email: actorId + '@example.invalid', role: 'admin' } });
      }
      await db.project.create({ data: { id: workspaceId, name: '成员范围 fixture', ownerId: owner.actorId,
        memberships: { create: { userId: source.actorId, role: 'editor' } } } });
      const chatId = randomUUID();
      await db.workbenchChat.create({ data: { ...source, id: chatId, agentId: 'fixture', version: 1,
        agentName: '共享助手', title: '仅空间内可见' } });
      await db.$executeRaw`INSERT INTO workbench_chat_turns
        (id,workspace_id,actor_id,chat_id,seq,request_id,question,context,status,answer,finished_at)
        VALUES (${randomUUID()},${workspaceId},${source.actorId},${chatId},1,${randomUUID()},'问题','{}','completed','空间内答复',now())`;
      const share = await changeChat(source, chatId, { action: 'share', enable: true });
      if (!('sharedId' in share) || !share.sharedId) throw new Error('Fixture requires a shared link');
      const link = share.sharedId;
      const visible = { title: '仅空间内可见', turns: [{ seq: 1, question: '问题', answer: '空间内答复' }] };
      await expect(readShared(owner, link)).resolves.toMatchObject(visible);
      await expect(recheckWorkbenchActor(workspaceId, viewer.actorId, 'read')).resolves.toBeUndefined();
      await expect(readShared(viewer, link)).rejects.toMatchObject({ status: 404 });
      const membership = await db.projectMembership.create({ data: { projectId: workspaceId, userId: viewer.actorId, role: 'viewer' } });
      await expect(readShared(viewer, link)).resolves.toMatchObject(visible);
      for (const actorId of [viewer.actorId, source.actorId]) {
        await db.authUser.update({ where: { id: actorId }, data: { banned: true } });
        await expect(readShared(viewer, link)).rejects.toMatchObject({ status: 403 });
        await db.authUser.update({ where: { id: actorId }, data: { banned: false } });
      }
      await db.projectMembership.delete({ where: { id: membership.id } });
      await expect(readShared(viewer, link, 2)).rejects.toMatchObject({ status: 404 });

      await db.projectMembership.delete({ where: { projectId_userId: { projectId: workspaceId, userId: source.actorId } } });
      await expect(recheckWorkbenchActor(workspaceId, source.actorId, 'read')).resolves.toBeUndefined();
      await expect(readShared(owner, link)).rejects.toMatchObject({ status: 404 });
      await db.projectMembership.create({ data: { projectId: workspaceId, userId: source.actorId, role: 'editor' } });
      await expect(readShared(owner, link)).resolves.toMatchObject(visible);
      await changeChat(source, chatId, { action: 'share', enable: false });
      await expect(readShared(owner, link, 2)).rejects.toMatchObject({ status: 404 });
    });

    afterAll(async () => {
      await db?.$disconnect();
      await fixtureDb?.close();
      vi.unstubAllEnvs();

    });

    it('deduplicates concurrent submit and workers, pins the release, passes only completed pairs as user material', async () => {
      const agentId = await released();
      const first = start(agentId);
      const [a, b] = await Promise.all([asked(first), asked(first)]);
      expect(a).toEqual(b);
      expect((await post({ ...first, question: '内容变化' } as ChatAction)).status).toBe(409);
      const follow = {
        action: 'ask' as const,
        chat_id: a.chatId,
        request_id: randomUUID(),
        after_turn: 1,
        question: '继续分析',
      };
      expect((await post(follow)).status).toBe(409);
      const edited = await updateAgent(team.workspaceId, agentId, 1, { ...definition, prompt: '第二版指令' });
      await publishAgent(team, agentId, edited.revision);
      const ai = adapter();
      await Promise.all([ai.tick(), ai.tick()]);
      expect(ai.requests).toHaveLength(1);
      expect(ai.requests[0].messages[0].content).toContain('初版指令');
      const [accepted, conflict] = await Promise.all([
        post(follow),
        post({ ...follow, request_id: randomUUID() }),
      ]);
      expect([accepted.status, conflict.status].sort()).toEqual([200, 409]);
      await ai.tick();
      expect(ai.requests).toHaveLength(2);
      const messages = ai.requests[1].messages;
      expect(messages.map((m) => m.role)).toEqual(['system', 'user']);
      const input = JSON.parse(messages[1].content);
      expect(input.指令).toBe('继续分析');
      expect(JSON.parse(input.本次材料).messages).toEqual([
        { role: 'user', content: '本周库存？' },
        { role: 'assistant', content: '答复 1' },
      ]);
      const page = await (await read({ chat_id: a.chatId })).json();
      expect(page.turns.map((t: { answer: string }) => t.answer)).toEqual(['答复 1', '答复 2']);
      expect((await (await read({ chat_id: a.chatId, view: 'export' })).json()).turns).toEqual(page.turns);
    });

    it('isolates list, read, export, cancel, follow-up and conversion even from the shared project owner', async () => {
      const { chatId, turnId } = await asked(start(await released(), '这是一条私人提问'));
      expect((await (await read({}, 'lin')).json()).rows).toHaveLength(0);
      for (const view of ['chat', 'export'])
        expect((await read({ chat_id: chatId, view }, 'lin')).status).toBe(404);
      for (const data of [
        { action: 'cancel', chat_id: chatId, turn_id: turnId },
        { action: 'ask', chat_id: chatId, after_turn: 1, question: '读取他人消息', request_id: randomUUID() },
        {
          action: 'convert',
          chat_id: chatId,
          turn_id: turnId,
          selection: 'question',
          flow_id: 'foo',
          version: 1,
        },
      ] satisfies ChatAction[])
        expect((await post(data, 'lin')).status).toBe(404);
      expect((await read({ chat_id: chatId }, 'mei', 'account:mei')).status).toBe(404);
      expect((await GET(new Request('http://localhost/api/workbench/chat'))).status).toBe(400);
      expect(
        (
          await POST(
            params('mei', team.workspaceId, {
              action: 'cancel',
              chat_id: chatId,
              turn_id: turnId,
              actor_id: 'lin',
            }),
          )
        ).status,
      ).toBe(422);
      await post({ action: 'cancel', chat_id: chatId, turn_id: turnId });
    });

    it('replays a lost result acknowledgement with a stable operation and charges the provider once', async () => {
      const ws = 'account:mei';
      const { chatId, turnId } = await asked(start(await released(ws)), ws);
      const ai = adapter();
      const interrupted = createChatTick(async (input) => {
        await ai.execute(input);
        throw new Error('lost acknowledgement after durable accounting');
      });
      await interrupted();
      await db.$executeRaw`UPDATE workbench_chat_turns SET available_at=clock_timestamp() - interval '1 second' WHERE id=${turnId}`;
      await ai.tick();
      expect(ai.requests).toHaveLength(1);
      expect((await getChat({ ...team, workspaceId: ws }, chatId)).turns[0]).toMatchObject({
        status: 'completed',
        answer: '答复 1',
      });
      const [op] = await db.$queryRaw<
        { id: string }[]
      >`SELECT id FROM workbench_agent_operations WHERE operation_id=${'chat:' + turnId} AND workspace_id=${ws}`;
      expect(
        await db.usageEvent.count({ where: { sourceId: op.id, metric: 'llm.total_tokens.monthly' } }),
      ).toBe(1);
    });

    it('fences a late reply after cancellation and excludes the cancelled question from follow-up context', async () => {
      const { chatId, turnId } = await asked(start(await released(), '已撤回的问题'));
      const entered = Promise.withResolvers<void>(),
        resume = Promise.withResolvers<void>();
      const ai = adapter(async () => {
        entered.resolve();
        await resume.promise;
        return '迟到的回复';
      });
      const executing = ai.tick();
      try {
        await Promise.race([entered.promise, executing]);
        expect((await post({ action: 'cancel', chat_id: chatId, turn_id: turnId })).status).toBe(200);
      } finally {
        resume.resolve();
      }
      await executing;
      const turn = (await getChat(team, chatId)).turns[0];
      expect(turn).toMatchObject({ status: 'cancelled', answer: null });
      await asked({
        action: 'ask',
        chat_id: chatId,
        after_turn: 1,
        request_id: randomUUID(),
        question: '新的问题',
      });
      const next = adapter();
      await next.tick();
      const input = JSON.parse(next.requests[0].messages[1].content);
      expect(JSON.parse(input.本次材料)).toEqual({ messages: [] });
    });

    it('reclaims an expired lease and rejects the old worker completion after recovery', async () => {
      const { chatId, turnId } = await asked(start(await released()));
      const staged = Promise.withResolvers<void>(),
        resume = Promise.withResolvers<void>();
      const ai = adapter(() => '权威结果');
      const stale = createChatTick(async (input) => {
        await ai.execute(input);
        staged.resolve();
        await resume.promise;
        return { text: '过期执行者的迟到回复' };
      })();
      try {
        await Promise.race([staged.promise, stale]);
        await db.$executeRaw`UPDATE workbench_chat_turns SET available_at=now()-interval '1 second' WHERE id=${turnId}`;
        expect(await ai.tick()).toBe(1);
      } finally {
        resume.resolve();
        await stale;
      }
      expect(ai.requests).toHaveLength(1);
      expect((await getChat(team, chatId)).turns[0]).toMatchObject({
        status: 'completed',
        answer: '权威结果',
      });
    });

    it('pages private history and exports a consistent multi-page snapshot while new messages arrive', async () => {
      const { chatId, turnId } = await asked(start(await released()));
      let last = turnId;
      for (let seq = 1; seq <= 21; seq++) {
        expect((await post({ action: 'cancel', chat_id: chatId, turn_id: last })).status).toBe(200);
        last = (
          await asked({
            action: 'ask',
            request_id: randomUUID(),
            chat_id: chatId,
            after_turn: seq,
            question: '材料 ' + (seq + 1),
          })
        ).turnId;
      }
      const newest = await (await read({ chat_id: chatId })).json();
      expect(newest.turns.map((t: { seq: number }) => t.seq)).toEqual(
        Array.from({ length: 20 }, (_, i) => i + 3),
      );
      expect((await (await read({ chat_id: chatId, before: '3' })).json()).turns).toHaveLength(2);
      const exported = await read({ view: 'export', chat_id: chatId });
      expect(exported.headers.get('Content-Disposition')).toContain('attachment');
      expect(exported.headers.get('Cache-Control')).toContain('no-store');
      await post({ action: 'cancel', chat_id: chatId, turn_id: last });
      const next = await asked({
        action: 'ask',
        request_id: randomUUID(),
        chat_id: chatId,
        after_turn: 22,
        question: '导出开始后的消息',
      });
      const snapshot = await exported.json();
      expect(snapshot.turns).toHaveLength(22);
      expect(snapshot.turns.at(-1)).toMatchObject({ seq: 22, status: 'queued' });
      expect(JSON.stringify(snapshot)).not.toContain('导出开始后的消息');
      await post({ action: 'cancel', chat_id: chatId, turn_id: next.turnId });
    });

    it('rechecks revoked workspace membership after enqueue before calling the transport', async () => {
      const { chatId } = await asked(start(await released()));
      await db.projectMembership.delete({
        where: { projectId_userId: { projectId: team.workspaceId, userId: 'mei' } },
      });
      const ai = adapter();
      try {
        await ai.tick();
        expect(ai.requests).toHaveLength(0);
        expect((await read({ chat_id: chatId })).status).toBe(404);
        expect((await getChat(team, chatId)).turns[0].status).toBe('failed');
      } finally {
        await db.projectMembership.create({
          data: { projectId: team.workspaceId, userId: 'mei', role: 'editor' },
        });
      }
    });

    it('copies only the selected text to the explicit published flow version and deduplicates a repeated conversion', async () => {
      const { chatId, turnId } = await asked(start(await released(), '私人问题'));
      await adapter(() => '允许共享的结论').tick();
      const draft = await saveFlow(team.workspaceId, {
        name: '进入流程',
        nodes: [{ id: 'result', name: '成果', kind: 'artifact', dependsOn: [] }],
      });
      await publishFlow(team, draft.id, draft.revision);
      const data = {
        action: 'convert' as const,
        chat_id: chatId,
        turn_id: turnId,
        selection: 'reply' as const,
        flow_id: draft.id,
        version: 1,
      };
      const responses = await Promise.all([post(data), post(data)]);
      const result = await Promise.all(responses.map((r) => r.json()));
      expect(result[0].id).toEqual(expect.any(String));
      expect(result[0].id).toBe(result[1].id);
      expect(await getRun(team.workspaceId, result[0].id)).toMatchObject({
        version: 1,
        actorId: 'mei',
        input: '允许共享的结论',
      });
      expect((await post({ ...data, version: 99 })).status).toBe(404);
    });
  },
);
