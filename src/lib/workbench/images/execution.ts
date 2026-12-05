import { reserveTurnCharge, settleTurnCharge } from '../agents/turn-cost';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { acquireQuotaAdvisoryLock } from '@/lib/quota/locking';
import { createTransactionalQuotaService } from '@/lib/quota/service';
import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { getAsset } from './assets';
import { confirmation, type ImageScope, type Plan } from './contracts';
import { getPlan, owned } from './plans';
import { imageService, unverified, type ImageService, type Outcome } from './provider';
import { openAIImages } from './openai';
import { imageCredential, imageSettings, type ImageSettings } from './settings';

const transactionOptions = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  timeout: 20_000,
};
const projectId = (s: ImageScope) => (s.workspaceId.startsWith('account:') ? null : s.workspaceId);
const terminal = (plan: Plan) => plan.state === 'complete' || plan.state === 'failed';

async function reserveBudget(
  tx: Prisma.TransactionClient,
  scope: ImageScope,
  plan: Plan,
  config: ImageSettings,
) {
  // All admissions take actor then workspace locks. Pending or unreceipted operations
  // use their full approved ceiling in the UTC month in which they were confirmed.
  await acquireQuotaAdvisoryLock(tx, 'image-budget-actor', scope.actorId);
  await acquireQuotaAdvisoryLock(tx, 'image-budget-workspace', scope.workspaceId);
  const [total] = await tx.$queryRaw<{ actor: bigint; workspace: bigint }[]>`
    SELECT COALESCE(sum(COALESCE(actual_cents, cap_cents)) FILTER (WHERE actor_id = ${scope.actorId}), 0) AS actor,
           COALESCE(sum(COALESCE(actual_cents, cap_cents)) FILTER (WHERE workspace_id = ${scope.workspaceId}), 0) AS workspace
    FROM workbench_image_plans
    WHERE (actor_id = ${scope.actorId} OR workspace_id = ${scope.workspaceId})
      AND confirmed_at >= (date_trunc('month', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`;
  if (
    total.actor + BigInt(plan.capCents) > BigInt(config.actorMonthCents) ||
    total.workspace + BigInt(plan.capCents) > BigInt(config.workspaceMonthCents)
  ) {
    throw new WorkbenchProblem(429, '工作区或个人的本月剩余图像预算不足。');
  }
  await createTransactionalQuotaService(tx).consume({
    actorUserId: scope.actorId,
    projectId: projectId(scope),
    metric: 'agent.requests.daily',
    quantity: 1,
    idempotencyKey: 'product-image:' + plan.id + ':request',
    sourceType: 'workbench_image',
    sourceId: plan.id,
  });
}

// Result bytes, immutable series version and any measured charge are published together.
// A lost acknowledgement can only trigger a lookup of the original gateway operation.
async function finish(scope: ImageScope, id: string, outcome: Outcome) {
  return prisma.$transaction(async (tx) => {
    const current = await getPlan(scope, id, tx, true);
    const final = terminal(current);
    if (current.state === 'quoted') throw new WorkbenchProblem(409, '请先确认方案。');
    if (final && (current.actualCents !== null || !outcome.billing)) return current;
    if (outcome.upstreamId)
      await tx.$executeRaw`UPDATE workbench_image_plans SET upstream_request_id = COALESCE(upstream_request_id, ${outcome.upstreamId})
      WHERE ${owned(scope)} AND id = ${id}`;
    if (outcome.billing && outcome.billing.actual_cents > current.capCents) {
      // Keep the external report for reconciliation. Only an authorized amount may reach the usage ledger.
      await tx.$executeRaw`UPDATE workbench_image_plans SET disputed_cents = ${outcome.billing.actual_cents},
        disputed_receipt = ${outcome.billing.receipt_id}, message = '服务回执超过确认上限，等待更正回执。',
        state = CASE WHEN state IN ('complete', 'failed') THEN state ELSE 'unknown' END
        WHERE ${owned(scope)} AND id = ${id}`;
      return getPlan(scope, id, tx);
    }
    if (outcome.billing && current.actualCents === null) {
      const { actual_cents, receipt_id } = outcome.billing;
      const [source] = await tx.$queryRaw<{ origin: string | null }[]>
        `SELECT budget_operation_id AS origin FROM workbench_image_plans WHERE ${owned(scope)} AND id=${id}`;
      if (source.origin) await settleTurnCharge(tx, source.origin, 'image:' + id, { cents: actual_cents });
      await tx.$executeRaw`UPDATE workbench_image_plans SET actual_cents = ${actual_cents}, receipt_id = ${receipt_id},
        message = CASE WHEN disputed_cents IS NOT NULL AND state = 'complete' THEN NULL ELSE message END
        WHERE ${owned(scope)} AND id = ${id}`;
      await createTransactionalQuotaService(tx).recordUsage({
        actorUserId: scope.actorId,
        projectId: projectId(scope),
        metric: 'workbench.images.charged_cents',
        quantity: actual_cents,
        idempotencyKey: 'product-image:' + id + ':receipt',
        sourceType: 'workbench_image',
        sourceId: id,
        metadata: { currency: 'CNY', receiptId: receipt_id },
      });
    }
    if (!final && outcome.state === 'complete') {
      await acquireQuotaAdvisoryLock(tx, 'image-series', current.seriesId);
      await tx.$executeRaw`UPDATE workbench_image_plans SET state = 'complete', message = NULL, result = ${outcome.bytes},
        version = (SELECT COALESCE(MAX(version), 0) + 1 FROM workbench_image_plans WHERE series_id = ${current.seriesId})
        WHERE ${owned(scope)} AND id = ${id}`;
    } else if (!final) {
      await tx.$executeRaw`UPDATE workbench_image_plans SET state = ${outcome.state}, message = ${outcome.message}
        WHERE ${owned(scope)} AND id = ${id}`;
    }
    return getPlan(scope, id, tx);
  }, transactionOptions);
}

export function imageExecutor(
  settings: (workspaceId: string) => ImageSettings = imageSettings,
  service: (config: ImageSettings) => ImageService = (config) =>
    config.provider === 'openai-images'
      ? openAIImages(imageCredential(config))
      : imageService(imageCredential(config)),
) {
  async function confirm(scope: ImageScope, id: string, approval: { confirmed: true; capCents: number }) {
    confirmation.parse(approval);
    await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'run');
    const claim = await prisma.$transaction(async (tx) => {
      const plan = await getPlan(scope, id, tx, true);
      if (approval.capCents !== plan.capCents)
        throw new WorkbenchProblem(409, '请核对并确认方案中显示的费用上限。');
      if (plan.state !== 'quoted') return { plan, dispatch: null };
      const config = settings(scope.workspaceId);
      const [binding] = await tx.$queryRaw<
        { provider_binding: string; budget_operation_id: string | null }[]
      >`SELECT provider_binding,budget_operation_id FROM workbench_image_plans WHERE ${owned(scope)} AND id = ${id}`;
      if (
        plan.provider !== config.provider ||
        binding.provider_binding !== config.binding ||
        plan.model !== config.model ||
        plan.capCents !== config.capCents ||
        plan.estimateCents !== config.estimateCents
      ) {
        throw new WorkbenchProblem(409, '模型或价格已变化，请重新生成方案。');
      }
      if (binding.budget_operation_id) {
        if (plan.provider !== 'gateway-v1') throw new WorkbenchProblem(422, '该生图服务不支持限额运行。');
        await reserveTurnCharge(tx, binding.budget_operation_id, 'image:' + id, { cents: plan.capCents });
      }
      const adapter = service(config);
      await reserveBudget(tx, scope, plan, config);
      const changed =
        await tx.$executeRaw`UPDATE workbench_image_plans SET state = 'running', confirmed_at = CURRENT_TIMESTAMP,
        next_check_at = clock_timestamp() + CASE WHEN provider = 'openai-images' THEN INTERVAL '5 minutes' ELSE INTERVAL '2 minutes' END
        WHERE ${owned(scope)} AND id = ${id} AND expires_at > clock_timestamp()`;
      if (!changed) throw new WorkbenchProblem(409, '方案已过期，请重新获取报价。');
      const refs = [];
      for (const ref of plan.referenceIds) refs.push(await getAsset(scope, ref, 'reference', tx));
      const parent = plan.parentId ? await getAsset(scope, plan.parentId, 'result', tx) : null;
      return { plan, dispatch: { adapter, refs, parent } };
    }, transactionOptions);
    if (!claim.dispatch) return claim.plan;
    const { adapter, refs, parent } = claim.dispatch;
    const outcome = await adapter.submit(claim.plan, refs, parent).catch(unverified);
    return finish(scope, id, outcome);
  }
  async function reconcile(scope: ImageScope, id: string) {
    await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'run');
    const plan = await getPlan(scope, id);
    if (plan.state === 'quoted') throw new WorkbenchProblem(409, '请先确认方案。');
    if (terminal(plan) && plan.actualCents !== null) return plan;
    if (plan.provider === 'openai-images') return plan;
    const config = settings(scope.workspaceId);
    const [route] = await prisma.$queryRaw<
      { provider_binding: string }[]
    >`SELECT provider_binding FROM workbench_image_plans WHERE ${owned(scope)} AND id = ${id}`;
    if (config.provider !== plan.provider || route.provider_binding !== config.binding)
      throw new WorkbenchProblem(409, '核账需要恢复原工作区服务绑定。');
    const outcome = await service(config).lookup(plan).catch(unverified);
    return finish(scope, id, outcome);
  }
  return { confirm, reconcile };
}
export const productImages = imageExecutor();
