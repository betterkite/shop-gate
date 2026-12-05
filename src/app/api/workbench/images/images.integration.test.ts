import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db/client';
import { getAuthSession } from '@/lib/auth/access';
import { POST as upload } from './references/route';
import { GET as asset } from './assets/[id]/route';
import { GET as history, POST as quote } from './plans/route';
import { GET as readPlan } from './plans/[id]/route';
import { POST as confirm } from './plans/[id]/confirm/route';
import { POST as reconcile } from './plans/[id]/reconcile/route';
import { createAgent, publishAgent } from '@/lib/workbench/agents/registry';
import { startOperation } from '@/lib/workbench/agents/operations';
import { reserveTurnCharge } from '@/lib/workbench/agents/turn-cost';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { getPlan } from '@/lib/workbench/images/plans';
import { planHref, type ImageScope, type Plan, type ReferenceInfo } from '@/lib/workbench/images/contracts';
import { makeImagePlanTool } from '@/lib/workbench/images/tool';
import { tickImageReconciliation } from '@/lib/workbench/images/worker';

vi.mock('@/lib/db/client', async () => {
  const { PrismaClient } = await import('@prisma/client');
  return {
    prisma: new PrismaClient({
      datasourceUrl: process.env.PI_AGENT_TEST_DATABASE_URL || 'postgresql://fixture@127.0.0.1:1/unused',
    }),
  };
});
vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));

function req(scope: ImageScope, path: string, payload?: unknown, extra = '') {
  const url =
    'http://shop.invalid/api/workbench/images/' +
    path +
    '?workspace_id=' +
    encodeURIComponent(scope.workspaceId) +
    extra;
  return new Request(
    url,
    payload === undefined
      ? undefined
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        },
  );
}
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const approval = { confirmed: true, capCents: 30 };
const charge = (id: string, cents: number) => ({
  receipt_id: 'rcpt-' + id,
  actual_cents: cents,
  currency: 'CNY',
});

describe.skipIf(!process.env.PI_AGENT_TEST_DATABASE_URL)(
  'product images with real PostgreSQL, session checks and offline image transport',
  () => {
    let source: Buffer, output: string;
    let scope: ImageScope;
    let calls: ReturnType<typeof vi.fn<typeof fetch>>;
    beforeAll(async () => {
      source = await sharp({ create: { width: 20, height: 24, channels: 3, background: '#284570' } })
        .avif()
        .toBuffer();
      output = (
        await sharp({ create: { width: 1024, height: 1024, channels: 3, background: '#eceded' } })
          .png()
          .toBuffer()
      ).toString('base64');
    });
    beforeEach(async () => {
      for (const [key, value] of Object.entries({
        SHOPGATE_AUTH_MODE: 'local',
        SHOPGATE_IMAGE_FIXTURE_SERVICE: 'gateway-v1',
        SHOPGATE_IMAGE_FIXTURE_SERVICE_TOKEN: 'fixture-image-only',
        SHOPGATE_IMAGE_FIXTURE_MODEL: 'fixture-image',
        SHOPGATE_IMAGE_FIXTURE_ESTIMATE_CENTS: '19',
        SHOPGATE_IMAGE_FIXTURE_MAX_CENTS: '30',
        SHOPGATE_IMAGE_FIXTURE_WORKSPACE_MONTH_CENTS: '1000',
        SHOPGATE_IMAGE_FIXTURE_USER_MONTH_CENTS: '1000',
      }))
        vi.stubEnv(key, value);
      const actorId = 'image-fixture-' + randomUUID();
      scope = { actorId, workspaceId: 'account:' + actorId };
      vi.stubEnv('SHOPGATE_IMAGE_BINDINGS', JSON.stringify({ [scope.workspaceId]: 'FIXTURE' }));
      await prisma.authUser.create({
        data: { id: actorId, role: 'member', name: '商品图验收', email: actorId + '@example.invalid' },
      });
      await signIn(actorId);
      calls = vi.fn<typeof fetch>(async (_url, init) => {
        const form = init?.body as FormData;
        const op = String(form.get('operation_id'));
        return Response.json({
          operation_id: op,
          status: 'complete',
          image: { mime: 'image/png', b64_json: output },
          billing: charge(op, 12),
        });
      });
      vi.stubGlobal('fetch', calls);
    });
    afterEach(async () => {
      try {
        // Isolate the global reconciliation lane between disposable database fixtures.
        if (scope)
          await prisma.$executeRaw`UPDATE workbench_image_plans SET next_check_at=NULL WHERE actor_id=${scope.actorId}`;
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    });
    afterAll(async () => {
      await prisma.$disconnect();
    });

    async function signIn(id: string) {
      const user = await prisma.authUser.findUniqueOrThrow({ where: { id } });
      const session = await prisma.authSession.create({
        data: {
          id: randomUUID(),
          userId: id,
          token: randomUUID(),
          expiresAt: new Date(Date.now() + 3600_000),
        },
      });
      vi.mocked(getAuthSession).mockResolvedValue({ user, session });
    }
    async function ref() {
      const r = await upload(
        new Request(req(scope, 'references').url, {
          method: 'POST',
          headers: { 'content-type': 'image/avif' },
          body: new Uint8Array(source),
        }),
      );
      expect(r.status).toBe(201);
      return (await r.json()) as ReferenceInfo;
    }
    async function plan(referenceIds: string[]) {
      const r = await quote(
        req(scope, 'plans', { kind: 'generate', purpose: 'listing', referenceIds, instructions: '' }),
      );
      expect(r.status).toBe(201);
      return (await r.json()) as Plan;
    }
    async function render(id: string) {
      return confirm(req(scope, 'confirm', approval), params(id));
    }
    const download = (id: string, kind = 'result') =>
      asset(req(scope, 'assets/' + id, undefined, '&kind=' + kind + '&download=1'), params(id));

    it('shares a text hold with concurrent tool image confirmations and settles only the first receipt', async () => {
      const budget = { inputTokens: 16000, outputTokens: 64, maxCostCents: 35 };
      const draft = await createAgent(scope, { name: '限额', purpose: '商品图', prompt: '准备方案',
        model: PI_AGENT_DEFAULT_MODEL, capabilities: ['prepare_product_image'], maxTurns: 2, budget });
      const release = await publishAgent(scope, draft.id, 1);
      const op = await startOperation({ ...scope, agentId: draft.id, version: release.version,
        instruction: '报价', context: '', operationId: randomUUID(), signal: AbortSignal.timeout(60000) }, () => {}, budget);
      await prisma.$transaction(tx => reserveTurnCharge(tx, op.id, 'execution:1:1', { cents: 5 }));
      const tool = makeImagePlanTool(scope.workspaceId, scope.actorId, op.id);
      const generate = async () => {
        const ctx = { runId: op.id, turn: 1, toolCallId: randomUUID(), operationId: randomUUID(), signal: AbortSignal.timeout(60000) };
        const result = await tool.execute({ kind: 'generate', purpose: 'listing', referenceIds: [], instructions: '绘制白色水杯' }, ctx);
        expect(result.ok).toBe(true);
        if (!result.ok) throw Error('image plan missing');
        return (result.data as { planId: string }).planId;
      };
      const ids = [await generate(), await generate()];
      vi.stubEnv('SHOPGATE_IMAGE_FIXTURE_SERVICE', 'openai-images');
      vi.stubEnv('SHOPGATE_IMAGE_FIXTURE_MODEL', 'gpt-image-fixture');
      const unsupported = await tool.execute({ kind: 'generate', purpose: 'listing', referenceIds: [], instructions: '白色水杯' },
        { runId: op.id, turn: 1, toolCallId: randomUUID(), operationId: randomUUID(), signal: AbortSignal.timeout(60000) });
      expect(unsupported).toMatchObject({ ok: false, error: { message: '该生图服务不支持限额运行。' } });
      vi.stubEnv('SHOPGATE_IMAGE_FIXTURE_SERVICE', 'gateway-v1');
      vi.stubEnv('SHOPGATE_IMAGE_FIXTURE_MODEL', 'fixture-image');
      const results = await Promise.all(ids.map(render));
      expect(results.map(r => r.status).sort()).toEqual([200, 429]);
      const winner = ids[results.findIndex(r => r.status === 200)];
      expect((await render(winner)).status).toBe(200);
      expect(calls).toHaveBeenCalledTimes(1);
      expect(await prisma.$queryRaw`SELECT remaining_cents FROM workbench_agent_turn_budgets WHERE id=${op.id}`)
        .toEqual([{ remaining_cents: 18 }]);
    });

    it('creates a replayable chat confirmation link, preserves base bytes and versions, and bills the two real receipts once', async () => {
      const reference = await ref();
      expect(reference).toMatchObject({ mime: 'image/jpeg', width: 20, height: 24 });
      const tool = makeImagePlanTool(scope.workspaceId, scope.actorId);
      const ctx = {
        runId: 'run',
        turn: 1,
        toolCallId: 'tool',
        operationId: 'op-' + randomUUID(),
        signal: AbortSignal.timeout(60_000),
      };
      const input = { kind: 'generate', purpose: 'listing', referenceIds: [reference.id], instructions: '' };
      const result = await tool.execute(input, ctx);
      expect(result.ok).toBe(true);
      if (!result.ok) throw Error('fixture quote failed');
      const data = result.data as { planId: string; confirmationUrl: string };
      expect(data.confirmationUrl).toBe(planHref(scope.workspaceId, data.planId));
      expect(await tool.execute(input, ctx)).toEqual(result);
      expect(calls).not.toHaveBeenCalled();
      expect((await tool.execute({ kind: 'confirm', planId: data.planId }, ctx)).ok).toBe(false);
      const original = (await (
        await readPlan(req(scope, 'plans/' + data.planId), params(data.planId))
      ).json()) as Plan;
      expect(original).toMatchObject({ state: 'quoted', estimateCents: 19, capCents: 30, actualCents: null });
      expect((await download(original.id)).status).toBe(404);
      expect((await render(original.id)).status).toBe(200);
      const prior = await (await download(original.id)).arrayBuffer();
      const quoted = await quote(
        req(scope, 'plans', { kind: 'revise', parentId: original.id, instructions: '背景改成浅灰色' }),
      );
      const revised = (await quoted.json()) as Plan;
      expect(revised).toMatchObject({
        parentId: original.id,
        seriesId: original.id,
        referenceIds: [reference.id],
      });
      const updated = await (await render(revised.id)).json();
      expect(updated).toMatchObject({ state: 'complete', version: 2, actualCents: 12 });
      const second = calls.mock.calls[1][1]?.body as FormData;
      expect(await (second.get('base_image') as Blob).arrayBuffer()).toEqual(prior);
      expect((second.get('reference_image') as Blob).type).toBe('image/jpeg');
      expect(await (await render(revised.id)).json()).toEqual(updated);
      expect(calls).toHaveBeenCalledTimes(2);
      const file = await download(revised.id);
      expect(file.headers.get('content-type')).toBe('image/png');
      expect(file.headers.get('content-disposition')).toContain('attachment');
      expect(file.headers.get('cache-control')).toContain('no-store');
      const report = await (
        await history(req(scope, 'plans', undefined, '&series_id=' + original.id))
      ).json();
      expect(report.plans.map((p: Plan) => p.version)).toEqual([2, 1]);
      expect(report.usage).toEqual({
        submitted: 2,
        completed: 2,
        heldCents: 0,
        chargedCents: 24,
        awaitingReceipt: 0,
      });
      expect(
        await prisma.usageEvent.count({
          where: { sourceId: revised.id, metric: 'workbench.images.charged_cents' },
        }),
      ).toBe(1);
    });

    it('serializes budget admission, keeps unknown charges held and reconciles by GET through the worker', async () => {
      vi.stubEnv('SHOPGATE_IMAGE_FIXTURE_WORKSPACE_MONTH_CENTS', '30');
      const a = await ref();
      const [p, q] = await Promise.all([plan([a.id]), plan([a.id])]);
      const entered = Promise.withResolvers<void>(),
        resume = Promise.withResolvers<void>();
      calls.mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
        throw Error('outcome lost');
      });
      const running = render(p.id);
      try {
        await Promise.race([
          entered.promise,
          running.then(() => {
            throw Error('dispatch did not reach transport');
          }),
        ]);
        expect((await render(p.id)).status).toBe(202);
        expect((await render(q.id)).status).toBe(429);
        expect(calls).toHaveBeenCalledTimes(1);
      } finally {
        resume.resolve();
      }
      expect(await (await running).json()).toMatchObject({
        state: 'unknown',
        actualCents: null,
        version: null,
      });
      const report = await (await history(req(scope, 'plans', undefined, '&awaiting_receipt=1'))).json();
      expect(report.plans.map((v: Plan) => v.id)).toEqual([p.id]);
      expect(report.usage).toMatchObject({
        submitted: 1,
        heldCents: 30,
        chargedCents: 0,
        awaitingReceipt: 1,
      });
      await prisma.$executeRaw`UPDATE workbench_image_plans SET next_check_at = '1970-01-01' WHERE id = ${p.id}`;
      calls.mockImplementationOnce(async (url, options) => {
        expect(options?.method).toBe('GET');
        expect(url).toBe('http://127.0.0.1:38083/v1/product-images/' + p.id);
        return Response.json({ operation_id: p.id, status: 'failed', billing: charge(p.id, 0) });
      });
      expect(await tickImageReconciliation()).toBe(1);
      expect(await getPlan(scope, p.id)).toMatchObject({ state: 'failed', actualCents: 0, version: null });
      expect((await download(p.id)).status).toBe(404);
      expect((await reconcile(req(scope, 'reconcile', {}), params(p.id))).ok).toBe(true);
      expect(calls).toHaveBeenCalledTimes(2);
      expect((await render(q.id)).status).toBe(200);
    });

    it('publishes an actual image before billing arrives, holds the ceiling during a dispute, then books only the corrected receipt', async () => {
      const p = await plan([(await ref()).id]);
      calls.mockResolvedValueOnce(
        Response.json({
          operation_id: p.id,
          status: 'complete',
          billing: null,
          image: { mime: 'image/png', b64_json: output },
        }),
      );
      expect(await (await render(p.id)).json()).toMatchObject({
        state: 'complete',
        version: 1,
        actualCents: null,
      });
      const first = Buffer.from(await (await download(p.id)).arrayBuffer());
      calls.mockResolvedValueOnce(
        Response.json({
          operation_id: p.id,
          status: 'complete',
          billing: charge(p.id, 33),
          image: { mime: 'image/png', b64_json: output },
        }),
      );
      const check = () => reconcile(req(scope, 'reconcile', {}), params(p.id));
      expect(await (await check()).json()).toMatchObject({
        state: 'complete',
        actualCents: null,
        disputedCents: 33,
      });
      expect(
        await prisma.usageEvent.count({
          where: { sourceId: p.id, metric: 'workbench.images.charged_cents' },
        }),
      ).toBe(0);
      calls.mockResolvedValueOnce(
        Response.json({
          operation_id: p.id,
          status: 'complete',
          billing: charge(p.id, 11),
          image: { mime: 'image/png', b64_json: output },
        }),
      );
      expect(await (await check()).json()).toMatchObject({ version: 1, actualCents: 11 });
      expect(Buffer.from(await (await download(p.id)).arrayBuffer())).toEqual(first);
      const report = await (await history(req(scope, 'plans'))).json();
      expect(report.usage).toMatchObject({ chargedCents: 11, heldCents: 0, awaitingReceipt: 0 });
      expect(calls.mock.calls.map((call) => call[1]?.method)).toEqual(['POST', 'GET', 'GET']);
    });

    it('deduplicates simultaneous uploads and charges the user budget across workspaces', async () => {
      const [a, b] = await Promise.all([ref(), ref()]);
      expect(a).toEqual(b);
      vi.stubEnv('SHOPGATE_IMAGE_FIXTURE_USER_MONTH_CENTS', '35');
      expect((await render((await plan([a.id])).id)).ok).toBe(true);
      const owner = scope.actorId;
      scope = { actorId: owner, workspaceId: 'img-team-' + randomUUID() };
      vi.stubEnv('SHOPGATE_IMAGE_BINDINGS', JSON.stringify({ [scope.workspaceId]: 'FIXTURE' }));
      await prisma.project.create({ data: { id: scope.workspaceId, ownerId: owner, name: '另一工作区' } });
      const teamPlan = await plan([(await ref()).id]);
      expect((await render(teamPlan.id)).status).toBe(429);
      expect((await getPlan(scope, teamPlan.id)).state).toBe('quoted');
      expect(calls).toHaveBeenCalledTimes(1);
    });

    it('previews a text-only concept before sending a request without source photos', async () => {
      const response = await quote(
        req(scope, 'plans', { kind: 'generate', purpose: 'listing', instructions: '灰色跑鞋，白底。' }),
      );
      expect(response.status).toBe(201);
      const proposal = (await response.json()) as Plan;
      expect(proposal.referenceIds).toEqual([]);
      expect(proposal.prompt).toContain('示意图');
      expect(calls).not.toHaveBeenCalled();
      expect(await (await render(proposal.id)).json()).toMatchObject({ state: 'complete', version: 1 });
      const form = calls.mock.calls[0][1]?.body as FormData;
      expect(form.has('base_image')).toBe(false);
      expect(form.getAll('reference_image')).toEqual([]);
    });

    it('binds an official quote to this workspace and reports the completed image as awaiting its actual charge', async () => {
      vi.stubEnv('SHOPGATE_IMAGE_FIXTURE_SERVICE', 'openai-images');
      vi.stubEnv('SHOPGATE_IMAGE_FIXTURE_MODEL', 'gpt-image-1');
      const proposal = await plan([(await ref()).id]);
      expect(proposal.provider).toBe('openai-images');
      vi.stubEnv('SHOPGATE_IMAGE_BINDINGS', JSON.stringify({ [scope.workspaceId]: 'OTHER' }));
      for (const [key, value] of Object.entries({
        SERVICE: 'openai-images',
        MODEL: 'gpt-image-1',
        ESTIMATE_CENTS: '19',
        MAX_CENTS: '30',
        WORKSPACE_MONTH_CENTS: '1000',
        USER_MONTH_CENTS: '1000',
        SERVICE_TOKEN: 'other-fixture-only',
      }))
        vi.stubEnv('SHOPGATE_IMAGE_OTHER_' + key, value);
      expect((await render(proposal.id)).status).toBe(409);
      expect(calls).not.toHaveBeenCalled();
      vi.stubEnv('SHOPGATE_IMAGE_BINDINGS', JSON.stringify({ [scope.workspaceId]: 'FIXTURE' }));
      calls.mockImplementationOnce(async () =>
        Response.json(
          { data: [{ b64_json: output }], usage: { total_tokens: 384 } },
          { headers: { 'x-request-id': 'req_fixture' } },
        ),
      );
      expect(await (await render(proposal.id)).json()).toMatchObject({
        state: 'complete',
        upstreamId: 'req_fixture',
        estimateCents: 19,
        actualCents: null,
      });
      expect(await (await history(req(scope, 'plans'))).json()).toMatchObject({
        usage: { submitted: 1, chargedCents: 0, heldCents: 30, awaitingReceipt: 1 },
      });
      expect((await reconcile(req(scope, 'reconcile', {}), params(proposal.id))).ok).toBe(true);
      await prisma.$executeRaw`UPDATE workbench_image_plans SET next_check_at=clock_timestamp() WHERE id=${proposal.id}`;
      const offlineLookup = vi.fn(async () => undefined);
      await tickImageReconciliation(offlineLookup);
      expect(offlineLookup.mock.calls.flat()).not.toContain(proposal.id);
      expect(
        await prisma.usageEvent.count({
          where: { sourceId: proposal.id, metric: 'workbench.images.charged_cents' },
        }),
      ).toBe(0);
      expect(calls).toHaveBeenCalledTimes(1);
    });
    it('marks an interrupted official dispatch uncertain without issuing another request or recording a zero charge', async () => {
      vi.stubEnv('SHOPGATE_IMAGE_FIXTURE_SERVICE', 'openai-images');
      vi.stubEnv('SHOPGATE_IMAGE_FIXTURE_MODEL', 'gpt-image-1');
      const p = await plan([(await ref()).id]);
      // Simulate the application process disappearing just after the durable submit claim.
      await prisma.$executeRaw`UPDATE workbench_image_plans SET state='running',confirmed_at=clock_timestamp(),next_check_at='1900-01-01' WHERE id=${p.id}`;
      const lookup = vi.fn();
      expect(await tickImageReconciliation(lookup)).toBe(1);
      expect(await getPlan(scope, p.id)).toMatchObject({
        state: 'unknown',
        version: null,
        actualCents: null,
      });
      await render(p.id);
      expect(lookup).not.toHaveBeenCalled();
      expect(calls).not.toHaveBeenCalled();
    });
    it('rejects stale pricing, expired quotes, tampered confirmation and disabled service before dispatch', async () => {
      const reference = await ref(),
        p = await plan([reference.id]);
      expect(
        (await confirm(req(scope, 'confirm', { confirmed: false, capCents: 30 }), params(p.id))).status,
      ).toBe(422);
      expect(
        (await confirm(req(scope, 'confirm', { confirmed: true, capCents: 29 }), params(p.id))).status,
      ).toBe(409);
      const crossSite = new Request(req(scope, 'confirm', approval), {
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
      });
      expect((await confirm(crossSite, params(p.id))).status).toBe(403);
      vi.stubEnv('SHOPGATE_IMAGE_FIXTURE_SERVICE_TOKEN', '');
      expect((await render(p.id)).status).toBe(503);
      vi.stubEnv('SHOPGATE_IMAGE_FIXTURE_SERVICE_TOKEN', 'fixture-only');
      vi.stubEnv('SHOPGATE_IMAGE_FIXTURE_ESTIMATE_CENTS', '18');
      expect((await render(p.id)).status).toBe(409);
      vi.stubEnv('SHOPGATE_IMAGE_FIXTURE_ESTIMATE_CENTS', '19');
      await prisma.$executeRaw`UPDATE workbench_image_plans SET expires_at = clock_timestamp() - interval '1 minute' WHERE id = ${p.id}`;
      expect((await render(p.id)).status).toBe(409);
      expect(await prisma.usageEvent.count({ where: { sourceId: p.id } })).toBe(0);
      expect(calls).not.toHaveBeenCalled();
    });

    it('isolates assets, plan links, revisions, usage and receipts even from a second editor in the same workspace', async () => {
      const owner = scope.actorId;
      scope = { actorId: owner, workspaceId: 'img-team-' + randomUUID() };
      vi.stubEnv('SHOPGATE_IMAGE_BINDINGS', JSON.stringify({ [scope.workspaceId]: 'FIXTURE' }));
      await prisma.project.create({ data: { id: scope.workspaceId, ownerId: owner, name: '同组商品图' } });
      const r = await ref(),
        p = await plan([r.id]);
      expect((await render(p.id)).status).toBe(200);
      const otherScope = { ...scope, workspaceId: 'account:' + owner };
      expect((await asset(req(otherScope, 'asset', undefined, '&kind=result'), params(p.id))).status).toBe(
        404,
      );
      const other = 'img-member-' + randomUUID();
      await prisma.authUser.create({ data: { id: other, name: '组员', email: other + '@example.invalid' } });
      await prisma.projectMembership.create({
        data: { projectId: scope.workspaceId, userId: other, role: 'editor' },
      });
      await signIn(other);
      expect((await download(p.id)).status).toBe(404);
      expect((await download(r.id, 'reference')).status).toBe(404);
      expect((await render(p.id)).status).toBe(404);
      expect((await reconcile(req(scope, 'reconcile', {}), params(p.id))).status).toBe(404);
      expect(
        (await quote(req(scope, 'plans', { kind: 'revise', parentId: p.id, instructions: '换背景' }))).status,
      ).toBe(404);
      const report = await (await history(req(scope, 'plans'))).json();
      expect(report).toMatchObject({ plans: [], usage: { submitted: 0, chargedCents: 0 } });
      expect(calls).toHaveBeenCalledTimes(1);
    });
  },
);
