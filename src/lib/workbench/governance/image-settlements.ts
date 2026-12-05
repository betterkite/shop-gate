import { z } from 'zod';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '../access';
import { settleImageCharge } from '../images/billing';
import type { ImageScope } from '../images/contracts';
import { requireOwner } from './store';

const singleLine = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value));
export const manualImageBill = z.strictObject({
  action: z.literal('settle'),
  id: z.uuid(),
  actualCents: z.number().int().min(0).max(2_147_483_647),
  billLine: singleLine(160),
  evidence: singleLine(600),
});

type Review = {
  actualCents: number;
  billLine: string;
  evidence: string;
  reviewedBy: string;
  reviewedAt: Date;
};

export async function settleWorkspaceImage(scope: ImageScope, input: z.infer<typeof manualImageBill>) {
  await requireOwner(scope);
  const { id, actualCents, billLine, evidence } = manualImageBill.parse(input);
  return prisma.$transaction(
    async (tx) => {
      const [plan] = await tx.$queryRaw<
        {
          actor: string;
          provider: string;
          binding: string;
          cap: number;
          actual: number | null;
          confirmed: Date | null;
        }[]
      >`SELECT actor_id AS actor, provider, provider_binding AS binding, cap_cents AS cap,
        actual_cents AS actual, confirmed_at AS confirmed
      FROM workbench_image_plans WHERE workspace_id=${scope.workspaceId} AND id=${id} FOR UPDATE`;
      if (!plan) throw new WorkbenchProblem(404, '当前空间找不到这次图片费用记录。');
      // Membership may have changed while this request was waiting for another receipt.
      if (scope.workspaceId !== 'account:' + scope.actorId) {
        const owners = await tx.$queryRaw<{ id: string }[]>`SELECT p.id FROM projects p
        WHERE p.id=${scope.workspaceId} AND (p.owner_id=${scope.actorId} OR EXISTS (
          SELECT 1 FROM project_memberships m WHERE m.project_id=p.id
            AND m.user_id=${scope.actorId} AND m.role='owner' FOR SHARE
        )) FOR SHARE OF p`;
        if (!owners.length) throw new WorkbenchProblem(403, '仅当前空间负责人可核销图片费用。');
      }
      if (!plan.confirmed) throw new WorkbenchProblem(409, '未确认的图片方案没有可核销的费用。');
      if (plan.actual !== null) {
        const [saved] = await tx.$queryRaw<
          Review[]
        >`SELECT actual_cents AS "actualCents", bill_line AS "billLine",
          evidence, reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt"
        FROM workbench_image_bill_settlements WHERE workspace_id=${scope.workspaceId} AND plan_id=${id}`;
        if (
          saved &&
          saved.actualCents === actualCents &&
          saved.billLine === billLine &&
          saved.evidence === evidence
        )
          return saved;
        throw new WorkbenchProblem(409, '该请求已有核销或服务商回执，请核对原记录。');
      }
      if (actualCents > plan.cap) throw new WorkbenchProblem(409, '账单金额超过本次已确认的上限。');
      const [review] = await tx.$queryRaw<Review[]>`INSERT INTO workbench_image_bill_settlements
      (plan_id,workspace_id,actor_id,provider,provider_binding,bill_line,evidence,actual_cents,reviewed_by)
      VALUES (${id},${scope.workspaceId},${plan.actor},${plan.provider},${plan.binding},${billLine},
        ${evidence},${actualCents},${scope.actorId})
      ON CONFLICT (workspace_id,provider,provider_binding,bill_line) DO NOTHING
      RETURNING actual_cents AS "actualCents", bill_line AS "billLine", evidence,
        reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt"`;
      if (!review) throw new WorkbenchProblem(409, '该服务商账单行已用于空间内的另一笔请求。');
      // Slash is outside the gateway receipt alphabet, so a manual ID cannot collide with a provider ID.
      await settleImageCharge(
        tx,
        { workspaceId: scope.workspaceId, actorId: plan.actor },
        id,
        actualCents,
        'manual/' + id,
      );
      return review;
    },
    { isolationLevel: 'ReadCommitted', timeout: 20_000 },
  );
}

type HistoryRow = Review & {
  id: string;
  provider: string;
  upstreamId: string | null;
  actor: string;
  reviewer: string;
  disputed: number | null;
  providerReceipt: string | null;
  providerCents: number | null;
};

export async function settledImageBills(scope: ImageScope, page: number) {
  await requireOwner(scope);
  const rows = await prisma.$queryRaw<HistoryRow[]>`SELECT s.plan_id AS id, s.provider,
      p.upstream_request_id AS "upstreamId", s.actor_id AS actor, s.reviewed_by AS "reviewedBy",
      coalesce(u.name,s.reviewed_by) AS reviewer, s.reviewed_at AS "reviewedAt", s.evidence,
      s.bill_line AS "billLine", s.actual_cents AS "actualCents", p.disputed_cents AS disputed,
      c.receipt_id AS "providerReceipt", c.reported_cents AS "providerCents"
    FROM workbench_image_bill_settlements s JOIN workbench_image_plans p ON p.id=s.plan_id
    LEFT JOIN auth_users u ON u.id=s.reviewed_by
    LEFT JOIN LATERAL (SELECT receipt_id,reported_cents FROM workbench_image_bill_provider_receipts
      WHERE plan_id=s.plan_id ORDER BY (reported_cents <> s.actual_cents) DESC,observed_at DESC,receipt_id,reported_cents LIMIT 1) c ON true
    WHERE s.workspace_id=${scope.workspaceId}
    ORDER BY s.reviewed_at DESC,s.plan_id LIMIT 21 OFFSET ${(page - 1) * 20}`;
  return { rows: rows.slice(0, 20), more: rows.length > 20 };
}
