import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../../scripts/checks/isolated-postgres.mjs';
import { getAuthSession } from '@/lib/auth/access';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { createAgent, publishAgent } from '@/lib/workbench/agents/registry';
import { startOperation } from '@/lib/workbench/agents/operations';
import { createPlan, getPlan } from '@/lib/workbench/images/plans';
import { imageExecutor } from '@/lib/workbench/images/execution';
import type { ImageService, Outcome } from '@/lib/workbench/images/provider';
import type { ImageSettings } from '@/lib/workbench/images/settings';
import { monthlyImageUsage } from '@/lib/workbench/images/usage';
import { recentRange, spaceUsage } from '@/lib/workbench/governance/usage';
import { settledImageBills } from '@/lib/workbench/governance/image-settlements';
import { POST } from './route';

let db: PrismaClient;
vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));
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

const settings: ImageSettings = {
  provider: 'openai-images',
  binding: 'BILLING',
  model: 'gpt-image-fixture',
  capCents: 30,
  estimateCents: 18,
  actorMonthCents: 2000,
  workspaceMonthCents: 2000,
};
const unknown: Outcome = { state: 'unknown', billing: null, message: '等待服务商回执' };
const bill = (id: string, actualCents: number, billLine = 'invoice-42/line-3') => ({
  action: 'settle',
  id,
  actualCents,
  billLine,
  evidence: '供应商明细已按请求编号核对',
});

describe.runIf(process.env.SHOPGATE_CHAT_TEST_POSTGRES === '1')(
  'owner image bill settlement on isolated PostgreSQL',
  () => {
    let fixture: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    let profileId: string, workspace: string, owner: string, actor: string;

    beforeAll(async () => {
      vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
      fixture = await openWorkbenchDatabase('product');
      db = new PrismaClient({ datasourceUrl: fixture.url });
      const profile = await db.permissionProfile.create({
        data: {
          key: 'image-billing-owner-tests',
          name: '核销用例',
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
      profileId = profile.id;
    }, 60000);

    async function signIn(userId: string) {
      const user = await db.authUser.findUniqueOrThrow({ where: { id: userId } });
      const session = await db.authSession.create({
        data: {
          id: randomUUID(),
          userId,
          token: randomUUID(),
          expiresAt: new Date(Date.now() + 3600000),
        },
      });
      vi.mocked(getAuthSession).mockResolvedValue({ user, session });
    }

    beforeEach(async () => {
      workspace = 'bills-' + randomUUID();
      owner = randomUUID();
      actor = randomUUID();
      await db.authUser.createMany({
        data: [owner, actor].map((id) => ({
          id,
          name: id,
          email: id + '@example.invalid',
          permissionProfileId: profileId,
        })),
      });
      await db.project.create({
        data: {
          id: workspace,
          name: '商品账单',
          ownerId: owner,
          memberships: { create: { userId: actor, role: 'editor' } },
        },
      });
      await signIn(owner);
    });
    afterAll(async () => {
      await db?.$disconnect();
      await fixture?.close();
      vi.unstubAllEnvs();
    });

    const scope = () => ({ workspaceId: workspace, actorId: actor });
    const ownerScope = () => ({ workspaceId: workspace, actorId: owner });
    function submit(payload: unknown, ws = workspace, headers: Record<string, string> = {}) {
      return POST(
        new Request(
          'http://shop.invalid/api/workbench/governance/images?workspace_id=' + encodeURIComponent(ws),
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify(payload),
          },
        ),
      );
    }
    async function makePlan(config = settings, origin?: string) {
      return createPlan(
        scope(),
        { kind: 'generate', referenceIds: [], purpose: 'listing', instructions: '清晰正面图' },
        config,
        null,
        origin,
      );
    }
    function transport(config = settings, lookup: ImageService['lookup'] = async () => unknown) {
      return imageExecutor(
        () => config,
        () => ({ submit: async () => unknown, lookup }),
      );
    }
    async function pending(config = settings) {
      const plan = await makePlan(config);
      await transport(config).confirm(scope(), plan.id, { confirmed: true, capCents: config.capCents });
      return plan.id;
    }
    const chargeEvents = (id: string) =>
      db.usageEvent.findMany({
        where: { sourceType: 'workbench_image', sourceId: id, metric: 'workbench.images.charged_cents' },
      });

    it('posts a zero bill once under concurrent retries, retaining actor, owner, evidence and the unresolved image state', async () => {
      const id = await pending();
      const before = await monthlyImageUsage(scope());
      expect(before).toMatchObject({ heldCents: 30, awaitingReceipt: 1 });
      expect((await (await submit({ id })).json()).actualCents).toBeNull();
      const responses = await Promise.all([submit(bill(id, 0)), submit(bill(id, 0))]);
      expect(responses.map((r) => r.status)).toEqual([200, 200]);
      const [a, b] = await Promise.all(responses.map((r) => r.json()));
      expect(a).toEqual(b);
      expect(a).toMatchObject({ actualCents: 0, reviewedBy: owner, evidence: bill(id, 0).evidence });
      expect(Date.parse(a.reviewedAt)).toBeGreaterThan(0);
      const [event] = await chargeEvents(id);
      expect(await chargeEvents(id)).toHaveLength(1);
      expect(event).toMatchObject({ actorUserId: actor, projectId: workspace, quantity: 0n });
      expect(await getPlan(scope(), id)).toMatchObject({ state: 'unknown', version: null, actualCents: 0 });
      expect(await monthlyImageUsage(scope())).toMatchObject({
        heldCents: 0,
        chargedCents: 0,
        awaitingReceipt: 0,
      });
      expect((await spaceUsage(workspace, recentRange())).image).toMatchObject({ zero: 1, unsettled: 0 });
      expect((await settledImageBills(ownerScope(), 1)).rows).toHaveLength(1);
      expect((await submit(bill(id, 1))).status).toBe(409);
      expect((await submit({ ...bill(id, 0), evidence: '更改依据' })).status).toBe(409);
    });

    it('rejects non-owners, other workspaces, unconfirmed plans and invalid amounts or evidence', async () => {
      const quoted = await makePlan();
      expect((await submit(bill(quoted.id, 1))).status).toBe(409);
      const id = await pending();
      expect((await submit(bill(id, 10), 'account:' + owner)).status).toBe(404);
      expect((await submit(bill(id, 10), workspace, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
      for (const actualCents of [null, -1, 3.5]) {
        expect((await submit({ ...bill(id, 0), actualCents })).status).toBe(422);
      }
      expect((await submit({ ...bill(id, 2), evidence: '   ' })).status).toBe(422);
      expect((await submit(bill(id, 31))).status).toBe(409);
      await signIn(actor); // Has edit and run permission and owns the image, but is not the workspace owner.
      expect((await submit(bill(id, 10))).status).toBe(403);
      await expect(settledImageBills(scope(), 1)).rejects.toMatchObject({ status: 403 });
      expect(await chargeEvents(id)).toHaveLength(0);
      expect(await getPlan(scope(), id)).toMatchObject({ actualCents: null, receiptId: null });
    });

    it('serializes conflicting amounts and prevents reuse of the same bill line across requests', async () => {
      const a = await pending(),
        b = await pending();
      const first = await Promise.all([submit(bill(a, 11)), submit(bill(a, 12))]);
      expect(first.map((r) => r.status).sort()).toEqual([200, 409]);
      const saved = await getPlan(scope(), a);
      expect([11, 12]).toContain(saved.actualCents);
      expect((await submit(bill(b, 10))).status).toBe(409);
      expect((await chargeEvents(a)).map((e) => e.quantity)).toEqual([BigInt(saved.actualCents!)]);
      expect(await chargeEvents(b)).toHaveLength(0);
      expect(await monthlyImageUsage(scope())).toMatchObject({
        heldCents: 30,
        awaitingReceipt: 1,
        chargedCents: saved.actualCents,
      });
      expect((await settledImageBills(ownerScope(), 1)).rows).toHaveLength(1);
    });

    it('settles the original turn hold once when matching and conflicting gateway replies arrive after the owner bill', async () => {
      const config: ImageSettings = { ...settings, provider: 'gateway-v1', model: 'gateway-billing' };
      const budget = { inputTokens: 16000, outputTokens: 64, maxCostCents: 40 };
      const draft = await createAgent(scope(), {
        name: '商品图',
        prompt: '准备图片',
        purpose: '说明图',
        model: PI_AGENT_DEFAULT_MODEL,
        capabilities: ['prepare_product_image'],
        maxTurns: 2,
        budget,
      });
      const release = await publishAgent(scope(), draft.id, 1);
      const op = await startOperation(
        {
          ...scope(),
          agentId: draft.id,
          version: release.version,
          operationId: randomUUID(),
          instruction: '做说明图',
          context: '',
          signal: AbortSignal.timeout(60000),
        },
        () => {},
        budget,
      );
      const plan = await makePlan(config, op.id);
      await transport(config).confirm(scope(), plan.id, { confirmed: true, capCents: 30 });
      const balance = () => db.$queryRaw<{ remaining_cents: number }[]>`SELECT remaining_cents
      FROM workbench_agent_turn_budgets WHERE id=${op.id}`;
      expect(await balance()).toEqual([{ remaining_cents: 10 }]);
      // Hold all GET responses in flight, then let the owner commit before any gateway response reaches the row lock.
      let entered = 0;
      let ready!: () => void, releaseReplies!: () => void;
      const allEntered = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseReplies = resolve;
      });
      const late = [9, 13, 13].map((cents) =>
        transport(config, async () => {
          if (++entered === 3) ready();
          await gate;
          return {
            state: 'failed',
            message: '图像生成失败',
            billing: {
              currency: 'CNY',
              actual_cents: cents,
              receipt_id: 'gateway-' + cents,
            },
          };
        }).reconcile(scope(), plan.id),
      );
      try {
        await Promise.race([
          allEntered,
          Promise.all(late).then(() => {
            throw Error('expected pending lookups');
          }),
        ]);
        expect((await submit(bill(plan.id, 9))).status).toBe(200);
      } finally {
        releaseReplies();
        await Promise.all(late);
      }
      expect(await getPlan(scope(), plan.id)).toMatchObject({
        state: 'failed',
        actualCents: 9,
        receiptId: 'manual/' + plan.id,
      });
      expect(await balance()).toEqual([{ remaining_cents: 31 }]);
      expect(
        await db.$queryRaw`SELECT held_cents,actual_cents FROM workbench_agent_turn_charges
      WHERE operation_id=${op.id} AND attempt_key=${'image:' + plan.id}`,
      ).toEqual([{ held_cents: 30, actual_cents: 9 }]);
      expect((await chargeEvents(plan.id)).map((e) => e.quantity)).toEqual([9n]);
      expect(
        await db.$queryRaw`SELECT receipt_id,reported_cents FROM workbench_image_bill_provider_receipts
      WHERE plan_id=${plan.id} ORDER BY reported_cents`,
      ).toEqual([
        { receipt_id: 'gateway-9', reported_cents: 9 },
        { receipt_id: 'gateway-13', reported_cents: 13 },
      ]);
      expect((await settledImageBills(ownerScope(), 1)).rows[0]).toMatchObject({
        providerCents: 13,
        actor,
        reviewedBy: owner,
      });
    });

    it('retains a closed image result and records later owner lookups without resubmitting or replacing the ledger', async () => {
      const config: ImageSettings = { ...settings, provider: 'gateway-v1' };
      const plan = await makePlan(config);
      const lookup = vi.fn<ImageService['lookup']>(async () => ({
        state: 'unknown',
        message: '费用争议',
        billing: { currency: 'CNY', actual_cents: 36, receipt_id: 'late-36' },
      }));
      const send = vi.fn<ImageService['submit']>(async () => ({
        state: 'failed',
        billing: null,
        message: '未生成',
      }));
      const executor = imageExecutor(
        () => config,
        () => ({ submit: send, lookup }),
      );
      await executor.confirm(scope(), plan.id, { confirmed: true, capCents: 30 });
      expect((await submit(bill(plan.id, 0))).status).toBe(200);
      await executor.reconcile(scope(), plan.id);
      expect(lookup).not.toHaveBeenCalled();
      await executor.reconcile(scope(), plan.id, true);
      await executor.reconcile(scope(), plan.id, true);
      expect(send).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(await getPlan(scope(), plan.id)).toMatchObject({
        state: 'failed',
        actualCents: 0,
        version: null,
      });
      expect((await settledImageBills(ownerScope(), 1)).rows[0]).toMatchObject({
        providerCents: 36,
        providerReceipt: 'late-36',
      });
      expect((await chargeEvents(plan.id)).map((e) => e.quantity)).toEqual([0n]);
    });

    it('rolls back the owner bill and keeps its full reservation if writing the usage ledger fails', async () => {
      const id = await pending();
      await db.usageEvent.create({
        data: {
          idempotencyKey: 'product-image:' + id + ':receipt',
          sourceId: id,
          metric: 'workbench.images.charged_cents',
          quantity: 6n,
          occurredAt: new Date(),
          actorUserId: actor,
          projectId: workspace,
          sourceType: 'workbench_image',
        },
      });
      const response = await submit(bill(id, 5));
      expect(response.status).toBe(409);
      expect((await response.json()).error).toBe('QUOTA_IDEMPOTENCY_CONFLICT');
      expect(await getPlan(scope(), id)).toMatchObject({ actualCents: null, receiptId: null });
      expect((await settledImageBills(ownerScope(), 1)).rows).toHaveLength(0);
      expect(await monthlyImageUsage(scope())).toMatchObject({ heldCents: 30, chargedCents: 0 });
    });

    it('preserves the provider ledger when a valid receipt wins before a manual submission', async () => {
      const config: ImageSettings = { ...settings, provider: 'gateway-v1', model: 'gateway-billing' };
      const id = await pending(config);
      await transport(config, async () => ({
        state: 'failed',
        message: 'failed',
        billing: {
          currency: 'CNY',
          actual_cents: 3,
          receipt_id: 'received-' + id,
        },
      })).reconcile(scope(), id);
      expect((await submit(bill(id, 3))).status).toBe(409);
      expect((await submit(bill(id, 4))).status).toBe(409);
      expect((await chargeEvents(id)).map((e) => e.quantity)).toEqual([3n]);
      expect((await settledImageBills(ownerScope(), 1)).rows).toHaveLength(0);
    });
  },
);
