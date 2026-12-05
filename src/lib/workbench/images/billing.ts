import type { Prisma } from '@prisma/client';
import { createTransactionalQuotaService } from '@/lib/quota/service';
import { WorkbenchProblem } from '../access';
import { settleTurnCharge } from '../agents/turn-cost';
import type { ImageScope } from './contracts';
import { owned } from './plans';

// Both callers hold the confirmed plan's row lock. Result publication has a separate lifecycle.
export async function settleImageCharge(
  tx: Prisma.TransactionClient,
  scope: ImageScope,
  id: string,
  cents: number,
  receiptId: string,
) {
  const [plan] = await tx.$queryRaw<{ origin: string | null; confirmedAt: Date }[]>`
    UPDATE workbench_image_plans SET actual_cents=${cents}, receipt_id=${receiptId},
      message=CASE WHEN disputed_cents IS NOT NULL AND state='complete' THEN NULL ELSE message END
    WHERE ${owned(scope)} AND id=${id} AND confirmed_at IS NOT NULL AND actual_cents IS NULL
      AND ${cents} BETWEEN 0 AND cap_cents
    RETURNING budget_operation_id AS origin, confirmed_at AS "confirmedAt"`;
  if (!plan) throw new WorkbenchProblem(409, '该费用已入账或金额超过确认上限。');
  if (plan.origin) {
    const key = 'image:' + id;
    await settleTurnCharge(tx, plan.origin, key, { cents });
    const [charge] = await tx.$queryRaw<{ actual: number | null }[]>`SELECT actual_cents AS actual
      FROM workbench_agent_turn_charges WHERE operation_id=${plan.origin} AND attempt_key=${key}`;
    if (charge?.actual !== cents) throw new WorkbenchProblem(409, '本轮费用预留记录与核销金额不一致。');
  }
  await createTransactionalQuotaService(tx).recordUsage({
    actorUserId: scope.actorId,
    projectId: scope.workspaceId.startsWith('account:') ? null : scope.workspaceId,
    metric: 'workbench.images.charged_cents',
    quantity: cents,
    occurredAt: plan.confirmedAt,
    idempotencyKey: 'product-image:' + id + ':receipt',
    sourceType: 'workbench_image',
    sourceId: id,
    metadata: { currency: 'CNY', receiptId },
  });
}
