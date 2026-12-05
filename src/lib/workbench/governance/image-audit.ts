import { prisma } from '@/lib/db/client';
import { WorkbenchProblem, type WorkbenchAccess } from '../access';
import { requireOwner } from './store';
import { productImages } from '../images/execution';
type Scope = Pick<WorkbenchAccess, 'workspaceId' | 'actorId'>;
export async function outstandingImages(ws: string, page: number) {
  const rows = await prisma.$queryRaw<
    {
      id: string;
      actor: string;
      model: string;
      state: string;
      cap: number;
      disputed: number | null;
      provider: string;
      upstreamId: string | null;
      at: Date;
    }[]
  >`
    SELECT p.id,u.name AS actor,p.model,p.state,p.provider,p.upstream_request_id AS "upstreamId",p.cap_cents AS cap,p.disputed_cents AS disputed,p.confirmed_at AS at
    FROM workbench_image_plans p JOIN auth_users u ON u.id=p.actor_id WHERE p.workspace_id=${ws}
    AND p.confirmed_at IS NOT NULL AND p.actual_cents IS NULL ORDER BY p.confirmed_at DESC,p.id LIMIT 21 OFFSET ${(page - 1) * 20}`;
  return { rows: rows.slice(0, 20), more: rows.length > 20 };
}
export async function reconcileWorkspaceImage(s: Scope, id: string) {
  await requireOwner(s);
  const [row] = await prisma.$queryRaw<
    { actor_id: string }[]
  >`SELECT actor_id FROM workbench_image_plans WHERE workspace_id=${s.workspaceId}
    AND id=${id} AND confirmed_at IS NOT NULL`;
  if (!row) throw new WorkbenchProblem(404, '当前空间找不到这次图片费用记录。');
  const result = await productImages.reconcile({ workspaceId: s.workspaceId, actorId: row.actor_id }, id, true);
  return { state: result.state, actualCents: result.actualCents, manual: result.receiptId?.startsWith('manual/') ?? false };
}
