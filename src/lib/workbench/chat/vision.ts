import { Prisma } from '@prisma/client';
import type { PiAgentModelRequest } from '@/lib/agent/types';
import { prisma } from '@/lib/db/client';
import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { nativeProfile } from '@/lib/workbench/agents/catalog';
import type { Attempt } from '@/lib/workbench/agents/routing';
import { withImageInput } from '@/lib/workbench/agents/vision-input';
import { withDecodeBudget } from '@/lib/workbench/images/bytes';
import { maxReferenceEdge } from '@/lib/workbench/images/contracts';
import { maxChatFiles } from './file-contracts';
import type { TurnFiles } from './document-tool';

function canReadImages(attempt: Attempt) {
  const profile = nativeProfile(attempt.model);
  if (!profile || attempt.provider !== profile.protocol) return false;
  if (
    attempt.publicSnapshot &&
    (attempt.publicSnapshot.protocol !== profile.protocol ||
      attempt.publicSnapshot.wireModel !== profile.wireModel)
  )
    return false;
  return (process.env.SHOPGATE_WORKBENCH_VISION_MODELS ?? '')
    .split(',')
    .some((v) => v.trim() === attempt.model);
}

const expired = () => new WorkbenchProblem(409, '图片授权或本轮执行权已失效。');
const turnFence = (
  s: TurnFiles,
) => Prisma.sql`t.id=${s.turnId} AND t.workspace_id=${s.workspaceId} AND t.actor_id=${s.actorId}
  AND t.status='running' AND t.claim_id=${s.claimId} AND t.available_at>clock_timestamp()`;

export async function prepareVisionRequest(
  s: TurnFiles,
  request: PiAgentModelRequest,
  attempt: Attempt,
  capped: boolean,
) {
  request.signal?.throwIfAborted();
  if (capped || !canReadImages(attempt))
    return withImageInput(request, { mode: capped ? 'cost_limit' : 'text_route' });
  await recheckWorkbenchActor(s.workspaceId, s.actorId, 'run');

  // Preserve the frozen selection order. Read each private original separately so
  // four maximum-size images never accumulate in memory as a single query result.
  const ids = await prisma.$queryRaw<{ id: string }[]>`SELECT ref->>'id' AS id FROM workbench_chat_turns t
    CROSS JOIN LATERAL jsonb_array_elements(t.attachments) WITH ORDINALITY AS picked(ref,ord)
    WHERE ${turnFence(s)} AND ref @> '{"kind":"reference","readPixels":true}'::jsonb ORDER BY ord`;
  if (!ids.length || ids.length > maxChatFiles) throw expired();
  const images = [];
  for (const { id } of ids) {
    request.signal?.throwIfAborted();
    const [file] = await prisma.$queryRaw<
      { bytes: Uint8Array; width: number; height: number }[]
    >`SELECT r.content AS bytes,r.width,r.height
      FROM workbench_chat_turns t JOIN workbench_image_references r ON r.workspace_id=t.workspace_id AND r.actor_id=t.actor_id
      WHERE ${turnFence(s)} AND r.id=${id}
      AND t.attachments @> jsonb_build_array(jsonb_build_object('kind','reference','id',r.id,'readPixels',true))`;
    if (!file) throw expired();
    const jpeg = await withDecodeBudget(file.width * file.height, async () => {
      const { default: sharp } = await import('sharp');
      const base = sharp(Buffer.from(file.bytes), {
        limitInputPixels: maxReferenceEdge ** 2,
        failOn: 'warning',
        sequentialRead: true,
      })
        .flatten({ background: '#fff' })
        .toColourspace('srgb');
      for (const edge of [512, 320, 160]) {
        const pixels = await base
          .clone()
          .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 72 })
          .toBuffer();
        if (pixels.length <= 8 * 1024) return pixels.toString('base64');
      }
      throw new WorkbenchProblem(413, '缩略图超过识图输入上限，请裁剪后重试。');
    });
    images.push({ id, jpeg });
  }
  request.signal?.throwIfAborted();
  await recheckWorkbenchActor(s.workspaceId, s.actorId, 'run');
  const [live] = await prisma.$queryRaw<
    { id: string }[]
  >`SELECT t.id FROM workbench_chat_turns t WHERE ${turnFence(s)}`;
  if (!live) throw expired();
  return withImageInput(request, { mode: 'thumbnails', images });
}
