import { randomUUID, createHash } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../../scripts/checks/isolated-postgres.mjs';
import { GET, POST } from './route';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { OpenAICompatibleProvider } from '@/lib/agent/providers/openai-compatible';
import { createAgent, publishAgent, updateAgent } from '@/lib/workbench/agents/registry';
import { createAgentExecutor, type ExecutionInput } from '@/lib/workbench/agents/runtime';
import { createChatTick } from '@/lib/workbench/chat/runtime';
import { cancelTurn, getChat, submitTurn } from '@/lib/workbench/chat/store';
import { getLibraryDetail } from '@/lib/workbench/library/runtime';
import type { SkillPin } from '@/lib/workbench/library/skill-loading/contracts';
import type { EventPage } from '@/lib/workbench/chat/events/contracts';

let db: PrismaClient;
vi.mock('@/lib/db/client', () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, key) {
        const method = Reflect.get(db, key);
        return typeof method === 'function' ? method.bind(db) : method;
      },
    },
  ),
}));
vi.mock('@/lib/auth/access', () => ({
  getAuthSession: async (headers: Headers) => {
    const userId = headers.get('fixture-user');
    return userId && { user: { id: userId, role: 'member' }, session: { id: 'session-' + userId, userId } };
  },
}));

const scope = { workspaceId: 'private-fixture', actorId: 'operator' };
const card = {
  question: '选择统计站点',
  fields: [{ label: '站点', options: ['UK', 'DE'] }, { label: '统计范围' }],
};
type Place = { chatId: string; turnId: string };
function request(
  p: Place,
  q: Record<string, string> = {},
  body?: object,
  headers: Record<string, string> = {},
) {
  const query = new URLSearchParams({
    workspace_id: scope.workspaceId,
    chat_id: p.chatId,
    turn_id: p.turnId,
    ...q,
  });
  return new Request('http://localhost/api/workbench/chat/events?' + query, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'fixture-user': scope.actorId, ...headers },
    body: body && JSON.stringify(body),
  });
}
const page = async (p: Place, cursor = '0'): Promise<EventPage> => (await GET(request(p, { cursor }))).json();
async function start(skills: SkillPin[] = [], productImages = false) {
  const definition = {
    name: '对话助手',
    purpose: '核对',
    prompt: '有疑问时请澄清',
    model: PI_AGENT_DEFAULT_MODEL,
    capabilities: ['request_clarification' as const, ...(productImages ? ['prepare_product_image' as const] : [])],
    skills,
    maxTurns: 2,
  };
  const a = await createAgent(scope, definition);
  await publishAgent(scope, a.id, 1);
  const place = await submitTurn(scope, {
    action: 'start',
    request_id: randomUUID(),
    agent_id: a.id,
    version: 1,
    question: '查询订单',
  });
  await updateAgent(scope.workspaceId, a.id, 1, { ...definition, prompt: '版本二', capabilities: [], skills: [] });
  await publishAgent(scope, a.id, 2);
  return place;
}

describe.runIf(process.env.SHOPGATE_CHAT_TEST_POSTGRES === '1')(
  'private cursor, clarification, replay and redo',
  () => {
    let fixture: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    beforeAll(async () => {
      vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
      fixture = await openWorkbenchDatabase('product');
      db = new PrismaClient({ datasourceUrl: fixture.url });
      const profile = await db.permissionProfile.create({
        data: {
          key: 'events-fixture',
          name: 'fixture',
          grants: {
            create: ['workbench.read', 'workbench.run', 'project.read', 'agent.run'].map((permissionKey) => ({
              permissionKey,
            })),
          },
        },
      });
      for (const id of [scope.actorId, 'other']) {
        await db.authUser.create({
          data: { id, email: id + '@example.invalid', name: id, permissionProfileId: profile.id },
        });
        await db.authSession.create({
          data: {
            id: 'session-' + id,
            userId: id,
            token: randomUUID(),
            expiresAt: new Date(Date.now() + 3600000),
          },
        });
      }
      await db.project.create({
        data: {
          id: scope.workspaceId,
          name: 'fixture',
          ownerId: 'other',
          memberships: { create: { userId: scope.actorId, role: 'editor' } },
        },
      });
    }, 60000);
    afterAll(async () => {
      await db?.$disconnect();
      await fixture?.close();
      vi.unstubAllEnvs();
    });

    it('resumes the same frozen release, deduplicates replies, verifies the final bytes and forks redo once', async () => {
      const published = await getLibraryDetail(scope.workspaceId, 'skill-commerce-metrics', false, 1002000);
      const pin = { id: published.id, version: published.version, digest: published.packageSha256! };
      const image = await getLibraryDetail(scope.workspaceId, 'skill-commerce-product-images', false, 1000000);
      const receipt = { type: 'skills_loaded', skills: [
        { ...pin, skillId: 'commerce-metrics', versionLabel: published.versionLabel },
        { id: image.id, skillId: 'commerce-product-images', version: image.version, versionLabel: image.versionLabel, digest: image.packageSha256 },
      ] };
      const p = await start([pin], true);
      const requests: {
        messages: { role: string; content: string }[];
        tools?: { function: { name: string } }[];
      }[] = [];
      const transport: typeof fetch = async (_url, init) => {
        const req = JSON.parse(String(init?.body));
        requests.push(req);
        const clarify = requests.length === 1;
        const deltas = clarify
          ? [
              {
                tool_calls: [
                  {
                    id: 'fixture-card',
                    index: 0,
                    function: { name: 'request_clarification', arguments: JSON.stringify(card) },
                  },
                ],
              },
            ]
          : [{ content: '共计' }, { content: requests.length === 2 ? '两单' : '两单（含日期）' }];
        const frames = deltas.map((delta, i) => ({
          id: 'reply',
          model: req.model,
          choices: [
            {
              index: 0,
              delta,
              finish_reason: i + 1 === deltas.length ? (clarify ? 'tool_calls' : 'stop') : null,
            },
          ],
          ...(i + 1 === deltas.length && {
            usage: {
              prompt_tokens: 15,
              completion_tokens: 8,
              total_tokens: 23,
              prompt_tokens_details: { cached_tokens: 3 },
            },
          }),
        }));
        return new Response(
          frames.map((x) => 'data: ' + JSON.stringify(x) + '\n\n').join('') + 'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        );
      };
      const tick = createChatTick(
        createAgentExecutor(
          () => new OpenAICompatibleProvider({ apiKey: 'fixture-only', maxRetries: 0, fetchImpl: transport }),
        ),
      );
      await tick();
      const waiting = await page(p);
      expect(waiting).toMatchObject({ waiting: true, status: 'running', version: 1 });
      expect(waiting.entries.filter((e) => e.payload.type === 'skills_loaded').map((e) => e.payload)).toEqual([receipt]);
      expect(requests[0].messages.some((m) => m.content.includes('已选择的技能说明') && m.content.includes(pin.digest))).toBe(true);
      expect(requests[0].messages.some((m) => m.content.includes('Skill commerce-product-images') && m.content.includes(image.packageSha256!))).toBe(true);
      expect(requests[0].tools?.map((tool) => tool.function.name)).toContain('prepare_product_image');
      expect(await tick()).toBe(0);
      const prompt = waiting.entries.find((e) => e.payload.type === 'clarification')!;
      expect(prompt.payload).toEqual({ type: 'clarification', card });
      expect(requests[0].tools?.map((t) => t.function.name)).toContain('request_clarification');
      expect((await GET(request(p, {}, undefined, { 'fixture-user': 'other' }))).status).toBe(404);
      const reply = { action: 'reply', cardId: prompt.id, values: ['UK', '本周'] };
      expect((await POST(request(p, {}, { ...reply, values: ['FR', '本周'] }))).status).toBe(422);
      const replies = await Promise.all([POST(request(p, {}, reply)), POST(request(p, {}, reply))]);
      expect(replies.map((r) => r.status)).toEqual([200, 200]);
      expect((await POST(request(p, {}, { ...reply, values: ['DE', '本周'] }))).status).toBe(409);
      await tick();
      expect(JSON.stringify(requests[1].messages.filter((m) => m.role === 'user'))).toContain('本周');
      expect(JSON.stringify(requests[1].messages.filter((m) => m.role === 'system'))).not.toMatch(
        /本周|版本二/,
      );
      const final = await page(p, prompt.id);
      expect(final).toMatchObject({ waiting: false, status: 'completed', version: 1 });
      expect(final.entries.filter((e) => e.payload.type === 'reply')).toHaveLength(1);
      expect(final.entries.filter((e) => e.payload.type === 'skills_loaded').map((e) => [e.round, e.payload])).toEqual([[1, receipt]]);
      expect(
        final.entries
          .filter((e) => e.payload.type === 'text')
          .map((e) => (e.payload.type === 'text' ? e.payload.text : ''))
          .join(''),
      ).toBe('共计两单');
      expect(final.entries.at(-1)?.payload).toEqual({
        type: 'outcome',
        sha256: createHash('sha256').update('共计两单').digest('hex'),
      });
      const stream = await GET(
        request(p, { cursor: '0', stream: '1' }, undefined, { 'last-event-id': prompt.id }),
      );
      const frames = await stream.text();
      expect(frames).toContain('event: state');
      expect(frames).not.toContain('id: ' + prompt.id + '\n');
      expect(frames).toContain('id: ' + final.entries.at(-1)!.id + '\n');
      const redo = { action: 'redo', requestId: randomUUID(), reason: '补充日期' };
      const [a, b] = await Promise.all([POST(request(p, {}, redo)), POST(request(p, {}, redo))]);
      const created = await a.json();
      expect(a.status).toBe(200);
      expect(await b.json()).toEqual(created);
      expect(created.turnId).not.toBe(p.turnId);
      expect((await POST(request(p, {}, { ...redo, requestId: randomUUID() }))).status).toBe(409);
      await tick();
      const replay = await page({ chatId: p.chatId, turnId: created.turnId });
      expect(replay.entries.filter((e) => e.payload.type === 'skills_loaded').map((e) => e.payload)).toEqual([receipt]);
      expect(JSON.stringify(requests[2].messages)).toContain('补充日期');
      expect(JSON.stringify(requests[2].messages)).toContain('本周');
      const history = await getChat(scope, p.chatId);
      expect(history.chat.version).toBe(1);
      expect(history.turns.map((t) => t.answer)).toEqual(['共计两单', '共计两单（含日期）']);
    }, 30000);

    it('records a missing product event table as a database failure before model dispatch', async () => {
      const p = await start();
      const execute = vi.fn(async () => ({ text: 'unexpected' }));
      await db.$executeRaw`ALTER TABLE workbench_chat_events RENAME TO fixture_hidden_events`;
      try {
        await createChatTick(execute)();
        const turn = (await getChat(scope, p.chatId)).turns[0];
        expect(turn.status).toBe('failed');
        expect(turn.error).toContain('42P01');
        expect(execute).not.toHaveBeenCalled();
      } finally {
        await db.$executeRaw`ALTER TABLE fixture_hidden_events RENAME TO workbench_chat_events`;
      }
    });

    it('cancels a running turn, rejects late deltas and resumes archives from an exclusive bigint cursor', async () => {
      const p = await start();
      let run!: ExecutionInput;
      let release!: () => void;
      let ready!: () => void;
      const started = new Promise<void>((r) => {
        ready = r;
      });
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const tick = createChatTick(async (input) => {
        run = input;
        for (let i = 0; i < 66; i++)
          await input.chat!.emit({ type: 'text', stage: 'execution', turn: 1, text: String(i) });
        ready();
        await gate;
        return { text: '晚到结果' };
      });
      const running = tick();
      try {
        await started;
        const first = await page(p);
        expect(first.more).toBe(true);
        expect(first.entries).toHaveLength(64);
        const second = await page(p, first.entries.at(-1)!.id);
        expect(second.entries).toHaveLength(2);
        expect(second.more).toBe(false);
        const live = await GET(request(p, { stream: '1' }));
        const reader = live.body!.getReader();
        const firstFrame = new TextDecoder().decode((await reader.read()).value);
        const ids = Array.from(firstFrame.matchAll(/^id: (\d+)$/gm), (pair) => pair[1]);
        await reader.cancel();
        expect(ids).toEqual(first.entries.map((e) => e.id));
        const resumed = await GET(
          request(p, { stream: '1', cursor: '0' }, undefined, { 'last-event-id': ids.at(-1)! }),
        );
        const reopened = resumed.body!.getReader();
        const nextFrame = new TextDecoder().decode((await reopened.read()).value);
        await reopened.cancel();
        expect(Array.from(nextFrame.matchAll(/^id: (\d+)$/gm), (pair) => pair[1])).toEqual(
          second.entries.map((e) => e.id),
        );
        expect((await GET(request(p, { cursor: '9223372036854775808' }))).status).toBe(422);
        await cancelTurn(scope, p.chatId, p.turnId);
        await expect(
          run.chat!.emit({ type: 'text', stage: 'execution', turn: 1, text: '过期' }),
        ).rejects.toMatchObject({ status: 409 });
      } finally {
        release();
        await running;
      }
      expect(await page(p)).toMatchObject({ status: 'cancelled' });
      expect((await getChat(scope, p.chatId)).turns[0].answer).toBeNull();
    }, 30000);
  },
);
