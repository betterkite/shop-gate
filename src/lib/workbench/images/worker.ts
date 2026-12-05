import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { productImages } from './execution';
import type { ImageScope } from './contracts';

// Only the browser confirmation submits a POST. This lane can mark an interrupted official request
// uncertain locally or fetch the existing gateway operation.
// Claim a single row per poll, and persist backoff so restarts and multiple workers share it.
export async function tickImageReconciliation(
  reconcile: (scope: ImageScope, id: string) => Promise<unknown> = productImages.reconcile,
): Promise<number> {
  if (!process.env.SHOPGATE_IMAGE_BINDINGS) return 0;
  const [job] = await prisma.$queryRaw<
    { workspaceId: string; actorId: string; id: string; provider: string }[]
  >`
    WITH due AS (
      SELECT id FROM workbench_image_plans WHERE confirmed_at IS NOT NULL AND (
        (provider = 'gateway-v1' AND provider_binding <> 'legacy' AND (actual_cents IS NULL OR state IN ('running','unknown'))) OR
        (provider = 'openai-images' AND state = 'running'))
        AND next_check_at <= clock_timestamp() ORDER BY next_check_at, id FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE workbench_image_plans p SET check_attempts = LEAST(p.check_attempts + 1, 10),
      state = CASE WHEN p.provider = 'openai-images' THEN 'unknown' ELSE p.state END,
      message = CASE WHEN p.provider = 'openai-images' THEN '等待成图响应超时，请按方案编号核对服务记录。' ELSE p.message END,
      next_check_at = CASE WHEN p.provider = 'gateway-v1' THEN clock_timestamp() + make_interval(secs => LEAST(21600, 120 * (1 << LEAST(8, p.check_attempts)))) END
    FROM due WHERE p.id = due.id RETURNING p.workspace_id AS "workspaceId", p.actor_id AS "actorId", p.id, p.provider`;
  if (!job) return 0;
  if (job.provider === 'openai-images') return 1;
  try {
    await reconcile({ workspaceId: job.workspaceId, actorId: job.actorId }, job.id);
  } catch (error) {
    if (!(error instanceof WorkbenchProblem) || ![403, 404].includes(error.status)) throw error;
  }
  return 1;
}
