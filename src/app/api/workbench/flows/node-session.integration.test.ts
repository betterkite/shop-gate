import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import type { PiAgentModelEvent, PiAgentModelRequest } from '@/lib/agent/types';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { createAgent, publishAgent } from '@/lib/workbench/agents/registry';
import { saveFlow, publishFlow, enqueueFlow, rerunFlow, getFlowOutcome } from '@/lib/workbench/flows/store';
import { cancelRun, claimNext } from '@/lib/workbench/flows/execution';
import { recordAttemptInput } from '@/lib/workbench/flows/attempt-writes';
import { tickFlows } from '@/lib/workbench/flows/runtime';
import type { getNodeSession } from '@/lib/workbench/flows/node-session';
import type { FlowNode } from '@/lib/workbench/flows/types';
import { getPlan } from '@/lib/workbench/images/plans';
import FlowsPage from '@/app/workbench/flows/page';
import { GET as inspect } from './runs/[runId]/route';

type Session = Awaited<ReturnType<typeof getNodeSession>>;
let db: PrismaClient;
let browserActor = 'owner';
vi.mock('@/lib/db/client', () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, key) {
        const value = Reflect.get(db, key);
        return typeof value === 'function' ? value.bind(db) : value;
      },
    },
  ),
}));
vi.mock('@/lib/auth/access', () => ({
  getAuthSession: async (headers: Headers) => {
    const id = headers.get('x-test-actor');
    return id ? { user: { id, role: 'member' }, session: { id: 'session-' + id, userId: id } } : null;
  },
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-test-actor': browserActor }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
// Replace only the model transport; real worker, tools, agent ledger and permission checks run.
vi.mock('@/lib/workbench/agents/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/workbench/agents/runtime')>();
  return {
    ...actual,
    executeAgentRelease: actual.createAgentExecutor(() => ({ name: 'local', complete: localModel })),
  };
});

async function* localModel(request: PiAgentModelRequest): AsyncGenerator<PiAgentModelEvent> {
  yield { type: 'response_start', responseId: randomUUID(), model: request.model };
  const image = request.tools?.some((tool) => tool.name === 'prepare_product_image');
  const called = request.messages.some((message) => message.role === 'tool');
  if (image && !called) {
    yield {
      type: 'tool_call_delta',
      index: 0,
      id: 'image-call',
      nameDelta: 'prepare_product_image',
      argumentsDelta: JSON.stringify({
        kind: 'generate',
        referenceIds: [],
        purpose: 'listing',
        instructions: '工具参数仅此处可见',
      }),
    };
  } else {
    yield { type: 'text_delta', delta: image ? '商品图方案已生成' : '库存已核对' };
  }
  yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 } };
  yield { type: 'finish', reason: image && !called ? 'tool_calls' : 'stop' };
}

const owner = { workspaceId: 'team', actorId: 'owner' };
function read(runId: string, nodeId: string, actor = 'owner', ws = 'team') {
  const url = new URL('http://localhost/api/workbench/flows/runs/' + runId);
  url.search = new URLSearchParams({ workspace_id: ws, node_id: nodeId }).toString();
  return inspect(new Request(url, { headers: { 'x-test-actor': actor } }), {
    params: Promise.resolve({ runId }),
  });
}
async function session(runId: string, nodeId: string, actor = 'owner'): Promise<Session> {
  const response = await read(runId, nodeId, actor);
  expect(response.status).toBe(200);
  return response.json();
}
async function drain() {
  for (let i = 0; i < 32; i++) if (!(await tickFlows())) return;
  throw new Error('Flow worker did not drain');
}

describe.runIf(process.env.SHOPGATE_FLOWS_TEST_POSTGRES === '1')(
  'flow node sessions on product migrations',
  () => {
    let fixture: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    let flowId: string;
    let imageAgentId: string;
    beforeAll(async () => {
      vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
      vi.stubEnv('SHOPGATE_IMAGE_BINDINGS', JSON.stringify({ team: 'FLOWTEST' }));
      for (const [name, value] of Object.entries({
        SERVICE: 'gateway-v1',
        MODEL: 'offline-plan',
        ESTIMATE_CENTS: '4',
        MAX_CENTS: '6',
        WORKSPACE_MONTH_CENTS: '100',
        USER_MONTH_CENTS: '100',
      })) {
        vi.stubEnv('SHOPGATE_IMAGE_FLOWTEST_' + name, value);
      }
      fixture = await openWorkbenchDatabase('product');
      db = new PrismaClient({ datasourceUrl: fixture.url });
      const profile = await db.permissionProfile.create({
        data: {
          key: 'node-reader',
          name: '流程验收',
          grants: {
            create: [
              'workbench.read',
              'workbench.edit',
              'workbench.run',
              'project.read',
              'project.update',
              'agent.run',
            ].map((permissionKey) => ({ permissionKey })),
          },
        },
      });
      for (const id of ['owner', 'viewer']) {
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
          id: 'team',
          name: '节点验收',
          ownerId: 'owner',
          memberships: { create: [{ userId: 'viewer', role: 'viewer' }] },
        },
      });
      const nodes: FlowNode[] = [];
      for (const [id, name] of [
        ['image', '商品图'],
        ['stock', '库存'],
      ]) {
        const agent = await createAgent(owner, {
          name,
          purpose: name,
          prompt: '核对材料',
          model: PI_AGENT_DEFAULT_MODEL,
          maxTurns: 2,
          capabilities: id === 'image' ? ['prepare_product_image'] : [],
        });
        const release = await publishAgent(owner, agent.id, agent.revision);
        if (id === 'image') imageAgentId = agent.id;
        nodes.push({
          kind: 'agent',
          id,
          name,
          role: name,
          agentId: agent.id,
          version: release.version,
          instruction: '核对' + name,
          dependsOn: [],
        });
        if (id === 'stock')
          nodes.push({
            ...nodes[nodes.length - 1],
            id: 'check',
            name: '复核',
            dependsOn: ['image', 'stock'],
          });
      }
      nodes.push({ kind: 'artifact', id: 'result', name: '汇总', dependsOn: ['check'] });
      const draft = await saveFlow('team', { name: '多助手复核', nodes });
      flowId = draft.id;
      await publishFlow(owner, flowId, draft.revision);
    }, 90000);
    afterAll(async () => {
      vi.unstubAllEnvs();
      try {
        await db?.$disconnect();
      } finally {
        await fixture?.close();
      }
    });

    function launch() {
      return enqueueFlow({ ...owner, flowId, version: 1, input: '本次订单', idempotencyKey: randomUUID() });
    }

    it('reopens the scoped attempt, exact upstream inputs, tool receipt and privately owned image plan', async () => {
      const { id } = await launch();
      await drain();
      expect(await getFlowOutcome('team', id)).toEqual({ status: 'completed', output: '库存已核对' });
      const image = await session(id, 'image');
      expect(image.node).toMatchObject({ agentId: imageAgentId, version: 1, id: 'image' });
      expect(image.attempts).toHaveLength(1);
      const [attempt] = image.attempts;
      expect(attempt).toMatchObject({
        attempt: 1,
        status: 'completed',
        instruction: '角色：商品图\n核对商品图',
        context: '本次订单',
        output: '商品图方案已生成',
      });
      expect(attempt.events.map((e) => e.kind)).toEqual(['model', 'tool_started', 'tool_completed', 'model']);
      const receipt = attempt.events[2];
      expect(receipt).toMatchObject({
        turn: 1,
        name: 'prepare_product_image',
        toolOperation: attempt.events[1].toolOperation,
      });
      expect(receipt.toolOperation).toMatch(/^op_[\da-f]{64}$/);
      expect(receipt.imagePlanId).toBeTruthy();
      expect(await getPlan(owner, receipt.imagePlanId!)).toMatchObject({
        state: 'quoted',
        instructions: '工具参数仅此处可见',
      });
      expect(JSON.stringify(image)).not.toContain('工具参数仅此处可见');
      expect((await session(id, 'stock')).attempts[0].events.map((e) => e.kind)).toEqual(['model']);
      expect((await session(id, 'check')).attempts[0].context).toBe(
        '任务输入\n本次订单\n\n上游结果\n商品图\n商品图方案已生成\n\n库存\n库存已核对',
      );
      const viewer = await session(id, 'image', 'viewer');
      expect(viewer.attempts[0].events[2].imagePlanId).toBeNull();
      expect(JSON.stringify(viewer)).not.toContain(receipt.imagePlanId!);
      expect((await read(id, 'image', 'owner', 'account:owner')).status).toBe(404);
      expect((await read(id, 'result')).status).toBe(404);
      expect((await read(id, 'image', '')).status).toBe(401);
      const page = (query: Record<string, string>) =>
        FlowsPage({ searchParams: Promise.resolve({ workspace_id: 'team', run_id: id, ...query }) }).then(
          renderToStaticMarkup,
        );
      const board = renderToStaticMarkup(
        await FlowsPage({ searchParams: Promise.resolve({ workspace_id: 'team', view: 'runs' }) }),
      );
      expect(board).toContain('run_id=' + id + '&amp;node_id=image');
      expect(await page({})).toContain('node_id=image');
      expect(await page({ node_id: 'image' })).toContain('查看本次工具生成的商品图方案');
      browserActor = 'viewer';
      try {
        expect(await page({ node_id: 'image' })).not.toContain('plan_id=');
        await db.projectMembership.delete({
          where: { projectId_userId: { projectId: 'team', userId: 'viewer' } },
        });
        expect([403, 404]).toContain((await read(id, 'image', 'viewer')).status);
        expect(await page({ node_id: 'image' })).not.toContain('商品图方案已生成');
      } finally {
        browserActor = 'owner';
        await db.projectMembership.upsert({
          where: { projectId_userId: { projectId: 'team', userId: 'viewer' } },
          create: { projectId: 'team', userId: 'viewer', role: 'viewer' },
          update: { role: 'viewer' },
        });
      }
      const key = randomUUID();
      const again = await rerunFlow(owner, id, key);
      expect(await rerunFlow(owner, id, key)).toEqual(again);
      await drain();
      const newer = await session(again.id, 'image');
      expect(newer.rerunOf).toBe(id);
      expect(newer.attempts[0].events[2].imagePlanId).not.toBe(receipt.imagePlanId);
      expect(await session(id, 'image')).toEqual(image);
    }, 30000);

    it('fences delayed writes and identifies historical nodes without fabricating a dispatch', async () => {
      const { id } = await launch();
      const claim = await claimNext({ workspaceId: 'team', id });
      if (!claim || claim === 'expired') throw new Error('Expected a live agent claim');
      await cancelRun(owner, id);
      await expect(recordAttemptInput(claim, 1, '迟到指令', '迟到材料')).rejects.toThrow('执行权已失效');
      expect((await session(id, claim.node.id)).attempts).toMatchObject([
        {
          status: 'cancelled',
          dispatchedAt: null,
          instruction: null,
          context: null,
          output: null,
          events: [],
        },
      ]);
      // A pre-migration run has progress and an immutable release but no matching attempt row.
      const legacy = await launch();
      await db.$executeRaw`UPDATE workbench_flow_runs SET status='completed',
      progress=(SELECT jsonb_agg(p || jsonb_build_object('status','completed','output','历史输出'))
        FROM jsonb_array_elements(progress) p) WHERE workspace_id='team' AND id=${legacy.id}`;
      expect((await session(legacy.id, 'image')).attempts).toEqual([]);
      const html = renderToStaticMarkup(
        await FlowsPage({
          searchParams: Promise.resolve({ workspace_id: 'team', run_id: legacy.id, node_id: 'image' }),
        }),
      );
      expect(html).toContain('历史记录');
      expect(html).toContain('历史输出');
    });
  },
);
