import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../../scripts/checks/isolated-postgres.mjs';
import { PrismaPersonalMemoryControlRepository } from '@/lib/platform/memory/control';
import type { PiAgentModelProvider } from '@/lib/agent/types';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import type { Ask } from '@/lib/workbench/chat/contracts';
import type { MemoryView } from '@/lib/workbench/chat/memory/contracts';

let db: PrismaClient;
vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return db;
  },
}));
vi.mock('@/lib/auth/access', () => ({
  getAuthSession: async (h: Headers) => {
    const session = await db.authSession.findUnique({
      where: { id: 's-' + h.get('actor') },
      include: { user: true },
    });
    return session ? { session, user: session.user } : null;
  },
}));
const me = 'memory-owner',
  other = 'memory-editor',
  workspace = 'team-memory',
  second = 'second-memory';
const chat = randomUUID(),
  anotherChat = randomUUID(),
  otherAgent = randomUUID(),
  otherActor = randomUUID(),
  otherSpace = randomUUID();
const note = randomUUID();
let sourceTurn: string;
let route: typeof import('./route');
let chatRoute: typeof import('@/app/api/workbench/chat/route');
let createChatTick: typeof import('@/lib/workbench/chat/runtime').createChatTick;
let createAgentExecutor: typeof import('@/lib/workbench/agents/runtime').createAgentExecutor;
let changeChat: typeof import('@/lib/workbench/chat/controls').changeChat;
function call(actor: string, ws: string, chatId: string, body?: object) {
  const request = new Request(
    'http://localhost/api/workbench/chat/memory?' +
      new URLSearchParams({ workspace_id: ws, chat_id: chatId }),
    {
      headers: { actor, 'content-type': 'application/json' },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    },
  );
  return body ? route.POST(request) : route.GET(request);
}
async function view(id: string, actor = me, ws = workspace) {
  const res = await call(actor, ws, id);
  expect(res.status).toBe(200);
  return (await res.json()) as MemoryView;
}
const save = (id: string, body: object) => call(me, workspace, id, body);
async function runTurn(ws: string, actor: string, data: Ask) {
  const response = await chatRoute.POST(
    new Request('http://localhost/api/workbench/chat?' + new URLSearchParams({ workspace_id: ws }), {
      method: 'POST',
      headers: { actor, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    }),
  );
  expect(response.status).toBe(200);
  const { chatId, turnId } = (await response.json()) as { chatId: string; turnId: string };
  expect(chatId).toBe(data.action === 'start' ? data.request_id : data.chat_id);
  // The queue column has millisecond precision. Wait for the database clock to make
  // the row eligible, without moving its timestamp or assigning a synthetic lease.
  const deadline = performance.now() + 1500;
  let ready = false;
  do {
    const [row] = await db.$queryRaw<{ ready: boolean }[]>`SELECT status='queued' AND claim_id IS NULL
      AND available_at<=clock_timestamp() AS ready FROM workbench_chat_turns WHERE id=${turnId}`;
    ready = row?.ready === true;
    if (ready) break;
    await delay(10);
  } while (performance.now() < deadline);
  expect(ready, 'Chat turn did not become eligible for the worker in 1500 ms').toBe(true);

  const material: string[] = [];
  const provider: PiAgentModelProvider = {
    name: 'memory-fixture',
    async *complete(request) {
      for (const message of request.messages) {
        if (message.role === 'user') material.push(JSON.parse(message.content).本次材料);
      }
      yield {
        type: 'response_start',
        responseId: 'memory-local',
        model: request.model,
      };
      yield { type: 'text_delta', delta: '完成' };
      yield {
        type: 'usage',
        usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 },
      };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  const tick = createChatTick(createAgentExecutor(() => provider));
  expect(await tick()).toBe(1);
  const [outcome] = await db.$queryRaw<
    {
      status: string;
      attempts: number;
      released: boolean;
      error: string | null;
    }[]
  >`
    SELECT status, attempts, claim_id IS NULL AS released, error FROM workbench_chat_turns WHERE id=${turnId}`;
  expect(outcome).toEqual({
    status: 'completed',
    attempts: 1,
    released: true,
    error: null,
  });
  expect(material).toHaveLength(1);
  return { turnId, context: JSON.parse(material[0]) };
}
function followUp(chatId: string, afterTurn: number, actor = me, ws = workspace) {
  return runTurn(ws, actor, {
    action: 'ask',
    chat_id: chatId,
    after_turn: afterTurn,
    request_id: randomUUID(),
    question: '现在如何汇报？',
  });
}

describe.runIf(
  process.env.SHOPGATE_CHAT_MEMORY_TEST_POSTGRES === '1' || process.env.SHOPGATE_CHAT_TEST_POSTGRES === '1',
)('private agent memory using scoped chat routes and worker', () => {
  let fixture: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
  beforeAll(async () => {
    fixture = await openWorkbenchDatabase('product');
    db = new PrismaClient({ datasourceUrl: fixture.url });
    vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
    route = await import('./route');
    chatRoute = await import('@/app/api/workbench/chat/route');
    ({ createChatTick } = await import('@/lib/workbench/chat/runtime'));
    ({ createAgentExecutor } = await import('@/lib/workbench/agents/runtime'));
    ({ changeChat } = await import('@/lib/workbench/chat/controls'));
    const { publishAgent } = await import('@/lib/workbench/agents/registry');
    const profile = await db.permissionProfile.create({
      data: {
        key: 'memory-fixture',
        name: '记忆检查',
        grants: {
          create: ['workbench.read', 'workbench.run', 'agent.run', 'project.read'].map((permissionKey) => ({
            permissionKey,
            effect: 'allow',
          })),
        },
      },
    });
    for (const id of [me, other]) {
      await db.authUser.create({
        data: {
          id,
          name: id,
          email: id + '@example.invalid',
          permissionProfileId: profile.id,
          role: 'member',
        },
      });
      await db.authSession.create({
        data: {
          id: 's-' + id,
          userId: id,
          token: randomUUID(),
          expiresAt: new Date(Date.now() + 3600000),
        },
      });
    }
    for (const id of [workspace, second])
      await db.project.create({
        data: {
          id,
          name: id,
          ownerId: me,
          memberships: { create: { userId: other, role: 'editor' } },
        },
      });
    // The same workspace-local agent identifier is deliberately present in both projects.
    for (const [ws, agent] of [
      [workspace, 'A'],
      [workspace, 'B'],
      [second, 'A'],
    ]) {
      const definition = {
        name: '示例助手 ' + agent,
        purpose: '材料核对',
        prompt: '使用给定材料回答',
        model: PI_AGENT_DEFAULT_MODEL,
        maxTurns: 1,
        capabilities: [],
      };
      await db.$executeRaw`INSERT INTO workbench_agents(workspace_id,id,created_by,draft)
        VALUES (${ws},${agent},${me},${JSON.stringify(definition)}::jsonb)`;
      await publishAgent({ workspaceId: ws, actorId: me }, agent, 1);
    }
    for (const [id, ws, actor, agent] of [
      [chat, workspace, me, 'A'],
      [anotherChat, workspace, me, 'A'],
      [otherAgent, workspace, me, 'B'],
      [otherActor, workspace, other, 'A'],
      [otherSpace, second, me, 'A'],
    ]) {
      const first = await runTurn(ws, actor, {
        action: 'start',
        request_id: id,
        agent_id: agent,
        version: 1,
        question: id === chat ? '以后请先写结论' : '准备工作记录',
      });
      if (id === chat) sourceTurn = first.turnId;
    }
  }, 120000);
  afterAll(async () => {
    await db?.$disconnect();
    await fixture?.close();
    vi.unstubAllEnvs();
  });
  it('requires consent, links the authored message, isolates all dimensions, edits and hard deletes', async () => {
    const controls = new PrismaPersonalMemoryControlRepository(db);
    const command = {
      action: 'remember',
      id: note,
      key: 'output.answer_style',
      value: '先写结论',
      turn: sourceTurn,
    };
    expect((await save(chat, command)).status).toBe(409);
    await controls.set(me, true);
    await controls.set(other, true);
    expect((await save(chat, command)).status).toBe(200);
    expect((await save(chat, command)).status).toBe(200);
    const result = await view(anotherChat);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      id: note,
      sourceChat: chat,
      sourceTurn,
      seq: 1,
      value: '先写结论',
    });
    expect((await view(otherAgent)).rows).toEqual([]);
    expect((await view(otherSpace, me, second)).rows).toEqual([]);
    expect((await view(otherActor, other)).rows).toEqual([]);
    expect((await call(other, workspace, chat)).status).toBe(404);
    expect(
      (
        await save(otherAgent, {
          action: 'edit',
          id: note,
          key: 'output.answer_style',
          value: '不应成功',
          revision: 1,
        })
      ).status,
    ).toBe(404);
    expect((await save(otherAgent, { ...command, id: randomUUID() })).status).toBe(404);
    expect(await followUp(anotherChat, 1)).not.toHaveProperty('context.personalPreferences');
    expect((await save(anotherChat, { action: 'toggle', enabled: true })).status).toBe(200);
    expect((await followUp(anotherChat, 2)).context.personalPreferences).toEqual([
      { key: 'output.answer_style', value: '先写结论' },
    ]);
    expect((await save(otherAgent, { action: 'toggle', enabled: true })).status).toBe(200);
    expect(await followUp(otherAgent, 1)).not.toHaveProperty('context.personalPreferences');
    expect(
      (
        await call(other, workspace, otherActor, {
          action: 'toggle',
          enabled: true,
        })
      ).status,
    ).toBe(200);
    expect(await followUp(otherActor, 1, other)).not.toHaveProperty('context.personalPreferences');
    expect((await call(me, second, otherSpace, { action: 'toggle', enabled: true })).status).toBe(200);
    expect(await followUp(otherSpace, 1, me, second)).not.toHaveProperty('context.personalPreferences');
    expect(
      (
        await save(anotherChat, {
          action: 'edit',
          id: note,
          key: 'output.answer_style',
          value: '先写数据日期',
          revision: 1,
        })
      ).status,
    ).toBe(200);
    expect((await save(chat, { action: 'delete', id: note, revision: 1 })).status).toBe(409);
    expect((await followUp(anotherChat, 3)).context.personalPreferences).toEqual([
      { key: 'output.answer_style', value: '先写数据日期' },
    ]);
    await changeChat({ workspaceId: workspace, actorId: me }, anotherChat, {
      action: 'share',
      enable: true,
    });
    expect(await followUp(anotherChat, 4)).not.toHaveProperty('context.personalPreferences');
    await changeChat({ workspaceId: workspace, actorId: me }, anotherChat, {
      action: 'share',
      enable: false,
    });
    await controls.set(me, false);
    expect(await followUp(anotherChat, 5)).not.toHaveProperty('context.personalPreferences');
    expect((await save(chat, { action: 'delete', id: note, revision: 2 })).status).toBe(200);
    expect((await view(chat)).rows).toEqual([]);
    await controls.set(me, true);
    expect((await save(chat, command)).status).toBe(409);
    expect((await save(chat, { action: 'delete', id: note, revision: 2 })).status).toBe(200);
    expect(await followUp(anotherChat, 6)).not.toHaveProperty('context.personalPreferences');
  }, 30000);
  it('rechecks team membership, rejects injected identities and rejects foreign-origin writes', async () => {
    await db.projectMembership.deleteMany({
      where: { projectId: workspace, userId: other },
    });
    try {
      expect((await call(other, workspace, otherActor)).status).toBe(404);
    } finally {
      await db.projectMembership.create({
        data: { projectId: workspace, userId: other, role: 'editor' },
      });
    }
    expect((await save(chat, { action: 'toggle', enabled: true, agent_id: 'B' })).status).toBe(422);
    const req = new Request(
      'http://localhost/api/workbench/chat/memory?' +
        new URLSearchParams({ workspace_id: workspace, chat_id: chat }),
      {
        method: 'POST',
        headers: {
          actor: me,
          origin: 'https://elsewhere.invalid',
          'content-type': 'application/json',
        },
        body: '{}',
      },
    );
    expect((await route.POST(req)).status).toBe(403);
  });
});
