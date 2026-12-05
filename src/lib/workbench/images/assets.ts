import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { acquireQuotaAdvisoryLock } from '@/lib/quota/locking';
import { WorkbenchProblem } from '@/lib/workbench/access';
import type { ImageScope, ReferenceInfo, ImageMime } from './contracts';
import type { Raster } from './bytes';

export const missing = () => new WorkbenchProblem(404, '在当前工作区找不到这张图片或方案。');
const referenceFields = Prisma.sql`id, mime, width, height, size_bytes AS "sizeBytes"`;
export function listReferences(s: ImageScope) {
  return prisma.$queryRaw<ReferenceInfo[]>`SELECT ${referenceFields} FROM workbench_image_references
    WHERE workspace_id = ${s.workspaceId} AND actor_id = ${s.actorId} ORDER BY created_at DESC, id`;
}

export async function saveReference(s: ImageScope, image: Raster) {
  const digest = createHash('sha256').update(image.bytes).digest('hex');
  return prisma.$transaction(
    async (tx) => {
      // Serialize the byte cap and deduplication for this private collection.
      await acquireQuotaAdvisoryLock(tx, 'image-references', JSON.stringify([s.workspaceId, s.actorId]));
      const [prior] = await tx.$queryRaw<
        ReferenceInfo[]
      >`SELECT ${referenceFields} FROM workbench_image_references
      WHERE workspace_id = ${s.workspaceId} AND actor_id = ${s.actorId} AND digest = ${digest}`;
      if (prior) return prior;
      const [usage] = await tx.$queryRaw<{ count: number; bytes: bigint }[]>`SELECT count(*)::int AS count,
      COALESCE(sum(size_bytes), 0) AS bytes FROM workbench_image_references
      WHERE workspace_id = ${s.workspaceId} AND actor_id = ${s.actorId}`;
      if (usage.count >= 64 || Number(usage.bytes) + image.bytes.length > 128 * 1024 * 1024) {
        throw new WorkbenchProblem(409, '此工作区的个人参考图库已满。');
      }
      const [record] = await tx.$queryRaw<ReferenceInfo[]>`INSERT INTO workbench_image_references
      (id, workspace_id, actor_id, mime, width, height, digest, content)
      VALUES (${randomUUID()}, ${s.workspaceId}, ${s.actorId}, ${image.mime}, ${image.width}, ${image.height}, ${digest}, ${image.bytes})
      RETURNING ${referenceFields}`;
      return record;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

export async function getAsset(
  s: ImageScope,
  id: string,
  kind: 'result' | 'reference',
  db: Prisma.TransactionClient = prisma,
) {
  const query =
    kind === 'reference'
      ? Prisma.sql`SELECT content AS bytes, mime FROM workbench_image_references WHERE id = ${id}`
      : Prisma.sql`SELECT result AS bytes, 'image/png' AS mime FROM workbench_image_plans WHERE id = ${id} AND state = 'complete'`;
  const [record] = await db.$queryRaw<{ bytes: Uint8Array; mime: ImageMime }[]>`${query}
    AND workspace_id = ${s.workspaceId} AND actor_id = ${s.actorId}`;
  if (!record) throw missing();
  return { bytes: Buffer.from(record.bytes), mime: record.mime };
}
