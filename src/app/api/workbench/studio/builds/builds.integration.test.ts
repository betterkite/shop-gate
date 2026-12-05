import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../../scripts/checks/isolated-postgres.mjs';
import type { BuildCommand, BuildReceipt } from '@/lib/workbench/studio/build-contract';
import type { ModelPin } from '@/lib/workbench/model-connections/contracts';

let db: PrismaClient;
vi.mock('@/lib/db/client', () => ({
  prisma: new Proxy(
    {},
    {
      get(_t, key) {
        const value = Reflect.get(db, key);
        return typeof value === 'function' ? value.bind(db) : value;
      },
    },
  ),
}));
vi.mock('@/lib/auth/access', () => ({
  getAuthSession: async (h: Headers) => {
    const session = await db.authSession.findUnique({
      where: { id: 'session-' + h.get('test-user') },
      include: { user: true },
    });
    return session && { session, user: session.user };
  },
}));

const a = 'build-team-a',
  b = 'build-team-b',
  creator = 'builder-a',
  other = 'builder-b';
const model = 'openai-responses:studio-alias' as const;
const wire = 'studio-alias',
  reported = 'studio-pinned-2026';
let studio: typeof import('../route'), api: typeof import('./route'), pin: ModelPin;
function req(actor: string, ws: string, body?: unknown, query: Record<string, string> = {}) {
  return new Request(
    'http://localhost/api/workbench/studio/builds?' + new URLSearchParams({ workspace_id: ws, ...query }),
    {
      headers: { 'test-user': actor, 'content-type': 'application/json' },
      ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
    },
  );
}
async function ok(p: Promise<Response>, expected = 200) {
  const res = await p,
    value = await res.json();
  expect(res.status, JSON.stringify(value)).toBe(expected);
  return value;
}
async function draft(actor = creator, ws = a) {
  const appId = randomUUID();
  await ok(
    studio.POST(
      req(actor, ws, {
        action: 'create',
        id: appId,
        title: '静态页面',
        source: { kind: 'template', template: 'blank' },
      }),
    ),
  );
  return appId;
}
const command = (appId: string): BuildCommand => ({
  appId,
  requestId: randomUUID(),
  base: 1,
  paths: ['index.html'],
  instruction: '修改入口页面的标题',
  model: pin,
});
async function worker(ws: string, id: string) {
  const { createApplicationGenerationRuntime } = await import('@/lib/generation/generation-runtime');
  const { PiAgentGenerationDispatchSession } =
    await import('@/lib/services/pi-agent-generation-dispatch-session');
  const job = await db.agentGenerationJob.findUniqueOrThrow({
    where: { requestId_projectId: { requestId: id, projectId: ws } },
  });
  const session = await PiAgentGenerationDispatchSession.claimExisting(
    { projectId: ws, requestId: id },
    { heartbeatEnabled: false },
  );
  try {
    await session.run(() => createApplicationGenerationRuntime().execute({ ...job, jobId: job.id }));
  } finally {
    session.dispose();
  }
}
async function history(appId: string, actor = creator, ws = a): Promise<BuildReceipt[]> {
  return (await ok(api.GET(req(actor, ws, undefined, { appId })))).rows;
}

describe.runIf(
  process.env.SHOPGATE_STUDIO_TEST_POSTGRES === '1' ||
    process.env.SHOPGATE_PROJECT_STUDIO_TEST_POSTGRES === '1',
)('project generation dispatch returns scoped, immutable studio versions', () => {
  let cluster: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
  const transport = vi.fn<typeof fetch>();
  const validFiles = JSON.stringify({
    files: [{ path: 'index.html', content: '<html><body>模型产物</body></html>' }],
  });
  function answer(text: string, cached: number | null = 4) {
    return Response.json({
      id: 'response-test',
      status: 'completed',
      model: reported,
      usage: {
        input_tokens: 12,
        output_tokens: 3,
        total_tokens: 15,
        ...(cached !== null && { input_tokens_details: { cached_tokens: cached } }),
      },
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
    });
  }
  beforeAll(async () => {
    vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
    vi.stubEnv('SHOPGATE_LLM_AGENT_ENABLED', 'true');
    vi.stubEnv('SHOPGATE_WORKBENCH_OPENAI_RESPONSES_MODELS', wire);
    vi.stubEnv('PI_AGENT_DISPATCH_MODE', 'worker');
    vi.stubEnv('ENCRYPTION_KEY', '36'.repeat(32));
    vi.stubGlobal('fetch', transport);
    cluster = await openWorkbenchDatabase('product');
    db = new PrismaClient({ datasourceUrl: cluster.url });
    [studio, api] = await Promise.all([import('../route'), import('./route')]);
    const profile = await db.permissionProfile.create({
      data: {
        key: 'build-grants',
        name: '构建',
        grants: {
          create: [
            'workbench.read',
            'workbench.edit',
            'workbench.run',
            'workbench.deliver',
            'project.read',
            'project.update',
            'project.source.read',
            'agent.run',
          ].map((permissionKey) => ({ permissionKey, effect: 'allow' })),
        },
      },
    });
    for (const [user, project] of [
      [creator, a],
      [other, b],
    ]) {
      await db.authUser.create({
        data: {
          id: user,
          name: user,
          email: user + '@example.invalid',
          role: 'member',
          permissionProfileId: profile.id,
        },
      });
      await db.authSession.create({
        data: {
          id: 'session-' + user,
          userId: user,
          token: randomUUID(),
          expiresAt: new Date(Date.now() + 3600000),
        },
      });
      await db.project.create({ data: { id: project, name: project, ownerId: user } });
    }
    const { changeConnection, modelConnections } = await import('@/lib/workbench/model-connections/store');
    const scope = { workspaceId: a, actorId: creator };
    await changeConnection(scope, {
      action: 'save',
      model,
      confirmed: true,
      key: 'studio-fixture-only',
      revision: 0,
    });
    const [choice] = await modelConnections(a, false);
    pin = { id: choice.id, revision: choice.revision, model };
    await changeConnection(scope, { action: 'verify', id: pin.id, revision: pin.revision }, async () =>
      Response.json({ id: wire }),
    );
    transport.mockImplementation(async () => {
      throw new Error('Unexpected provider call');
    });
  }, 120000);
  afterAll(async () => {
    await db?.$disconnect();
    await cluster?.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('replays the same request once, uses the verified transport, and freezes the actual model price', async () => {
    const appId = await draft(),
      build = command(appId);
    const rates = JSON.stringify({ [reported]: { input: 2, output: 4, cached: 1 } });
    await db.$executeRaw`INSERT INTO workbench_space_policies(workspace_id,revision,rates,updated_by)
      VALUES(${a},1,${rates}::jsonb,${creator})`;
    const published = await ok(
      studio.POST(req(creator, a, { action: 'publish', id: appId, version: 1, previous: null })),
    );
    const responses = await Promise.all([
      ok(api.POST(req(creator, a, build)), 202),
      ok(api.POST(req(creator, a, build)), 202),
    ]);
    expect(responses.map((r) => r.replay).sort()).toEqual([false, true]);
    expect((await history(appId))[0]).toMatchObject({
      state: 'pending',
      requestedModel: model,
      reportedModel: null,
    });
    await db.$executeRaw`UPDATE workbench_space_policies SET revision=2,rates='{}'::jsonb WHERE workspace_id=${a}`;
    transport.mockImplementationOnce(async (url, init) => {
      expect(String(url)).toBe('https://api.openai.com/v1/responses');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer studio-fixture-only');
      expect(String(init?.body)).toContain('index.html');
      expect(String(init?.body)).not.toContain('color-scheme');
      expect((await history(appId))[0].state).toBe('running');
      return answer(validFiles);
    });
    await worker(a, build.requestId);
    const [result] = await history(appId);
    expect(result).toMatchObject({
      state: 'completed',
      base: 1,
      resultVersion: 2,
      advancedHead: true,
      workspaceId: a,
      actorId: creator,
      projectId: a,
      requestedModel: model,
      reportedModel: reported,
      model: pin,
      usageFinal: true,
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15, cachedInputTokens: 4 },
      rate: { input: 2, output: 4, cached: 1 },
      estimatedYuan: 0.000032,
    });
    expect(JSON.stringify(result)).not.toContain('studio-fixture-only');
    const output = await ok(studio.GET(req(creator, a, undefined, { id: appId, version: '2' })));
    expect(
      output.selected.bundle.files.find((f: { path: string }) => f.path === 'index.html').content,
    ).toContain('模型产物');
    const shared = await ok(studio.GET(req(creator, a, undefined, { share: published.share })));
    expect(shared.version).toBe(1);
    expect(shared.bundle.files).not.toEqual(output.selected.bundle.files);
    expect((await ok(api.POST(req(creator, a, build)), 202)).replay).toBe(true);
    expect((await api.POST(req(creator, a, { ...build, instruction: '另一条要求' }))).status).toBe(409);
    const { settleBuildUsage } = await import('@/lib/workbench/studio/build-accounting');
    await Promise.all([settleBuildUsage(build.requestId), settleBuildUsage(build.requestId)]);
    expect(transport).toHaveBeenCalledTimes(1);
    const events = await db.usageEvent.findMany({
      where: { sourceId: build.requestId, sourceType: 'studio_build' },
      orderBy: { metric: 'asc' },
    });
    expect(events.map((e) => [e.metric, e.quantity, e.actorUserId, e.projectId])).toEqual([
      ['agent.requests.daily', 1n, creator, a],
      ['llm.total_tokens.monthly', 15n, creator, a],
    ]);
    const { spaceUsage, recentRange } = await import('@/lib/workbench/governance/usage');
    const usage = await spaceUsage(a, recentRange());
    expect(usage.breakdown.find((r) => r.stage === 'studio')).toMatchObject({
      model: reported,
      calls: 1,
      priced: 1,
      estimatedYuan: 0.000032,
    });
    expect((await spaceUsage(b, recentRange())).text.tokens).toBe(0);
  });

  it('retains an independent result after a concurrent save and allocates the next edit above both versions', async () => {
    const appId = await draft(),
      build = command(appId);
    await ok(api.POST(req(creator, a, build)), 202);
    const first = await ok(studio.GET(req(creator, a, undefined, { id: appId })));
    transport.mockImplementationOnce(async () => {
      await ok(
        studio.POST(
          req(creator, a, {
            action: 'save',
            id: appId,
            base: 1,
            title: '手动编辑',
            bundle: first.selected.bundle,
          }),
        ),
      );
      return answer(validFiles, null);
    });
    await worker(a, build.requestId);
    expect((await history(appId))[0]).toMatchObject({
      resultVersion: 3,
      advancedHead: false,
      estimatedYuan: null,
    });
    const current = await ok(studio.GET(req(creator, a, undefined, { id: appId })));
    expect(current.app.head).toBe(2);
    expect(current.selected.title).toBe('手动编辑');
    expect(
      (await ok(studio.POST(req(creator, a, { action: 'restore', id: appId, base: 2, version: 3 })))).version,
    ).toBe(4);
  });

  it('records metered failures, rejects cross-space pins and receipts, and replays without model redispatch', async () => {
    const appId = await draft(),
      otherApp = await draft(other, b),
      build = command(appId);
    expect((await api.POST(req(other, b, { ...command(otherApp), model: pin }))).status).toBe(409);
    expect((await api.GET(req(other, a, undefined, { appId }))).status).toBe(404);
    expect((await api.GET(req(other, b, undefined, { appId }))).status).toBe(404);
    const before = transport.mock.calls.length;
    await ok(api.POST(req(creator, a, build)), 202);
    transport.mockResolvedValueOnce(answer('invalid-json'));
    await worker(a, build.requestId);
    expect((await history(appId))[0]).toMatchObject({
      state: 'failed',
      resultVersion: null,
      usage: { totalTokens: 15 },
      estimatedYuan: null,
    });
    expect((await history(appId))[0].failure).toContain('格式');
    await ok(api.POST(req(creator, a, build)), 202);
    expect(transport.mock.calls.length - before).toBe(1);
    expect(
      (await api.POST(req(other, b, { action: 'resume', appId: otherApp, requestId: build.requestId })))
        .status,
    ).toBe(404);
    expect((await ok(studio.GET(req(creator, a, undefined, { id: appId })))).app.head).toBe(1);
  });
});
