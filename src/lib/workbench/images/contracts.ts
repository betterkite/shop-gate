import { z } from 'zod';
import type { ImageQuality } from '../model-defaults/contracts';

export const maxReferenceBytes = 16 * 1024 * 1024;
export const maxResultBytes = 8 * 1024 * 1024;
export const maxReferenceEdge = 4096;
export const maxReferences = 4;
export const historyPageSize = 12;
export const purposes = {
  listing: { label: '商品主图', size: '1024x1024', direction: '让商品完整居中，使用明亮的中性背景。' },
  detail: { label: '细节展示', size: '1024x1536', direction: '用竖构图展示商品的材质、结构和表面细节。' },
  scene: { label: '使用场景', size: '1536x1024', direction: '将商品置于自然的使用环境中，保持主体清晰。' },
} as const;
export type Purpose = keyof typeof purposes;
export type ImageSize = (typeof purposes)[Purpose]['size'];
export type ImageMime = 'image/png' | 'image/jpeg';
export type ImageScope = { workspaceId: string; actorId: string };
export const imageId = z.string().uuid();
const instruction = z
  .string()
  .trim()
  .max(1000)
  .refine(
    (value) =>
      value.isWellFormed() &&
      !/(?:[a-z][a-z\d+.\-]*:\/\/|\b(?:data|blob):)/iu.test(value) &&
      !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value),
  );
export const planInput = z.discriminatedUnion('kind', [
  z
    .strictObject({
      kind: z.literal('generate'),
      purpose: z.enum(['listing', 'detail', 'scene']),
      referenceIds: z
        .array(imageId)
        .max(maxReferences)
        .refine((ids) => new Set(ids).size === ids.length)
        .default([]),
      instructions: instruction.default(''),
    })
    .refine((spec) => spec.referenceIds.length > 0 || spec.instructions.length > 0),
  z.strictObject({
    kind: z.literal('revise'),
    parentId: imageId,
    instructions: instruction.refine((value) => value.length > 0),
  }),
]);
export type PlanInput = z.infer<typeof planInput>;
export const confirmation = z.strictObject({
  confirmed: z.literal(true),
  capCents: z.number().int().positive(),
});
export type ReferenceInfo = { id: string; mime: ImageMime; width: number; height: number; sizeBytes: number };
export type Plan = {
  id: string;
  seriesId: string;
  parentId: string | null;
  version: number | null;
  purpose: Purpose;
  referenceIds: string[];
  instructions: string;
  prompt: string;
  size: ImageSize;
  model: string;
  quality?: ImageQuality;
  defaultsRevision?: number | null;
  provider: 'openai-images' | 'gateway-v1';
  upstreamId: string | null;
  estimateCents: number;
  capCents: number;
  actualCents: number | null;
  receiptId: string | null;
  disputedCents: number | null;
  state: 'quoted' | 'running' | 'unknown' | 'failed' | 'complete';
  message: string | null;
  createdAt: string;
  expiresAt: string;
};
export function assetHref(workspaceId: string, id: string, kind: 'reference' | 'result', download = false) {
  return (
    '/api/workbench/images/assets/' +
    encodeURIComponent(id) +
    '?' +
    new URLSearchParams({ workspace_id: workspaceId, kind, ...(download && { download: '1' }) })
  );
}
export function planHref(workspaceId: string, planId?: string) {
  return (
    '/workbench/images?' +
    new URLSearchParams({ workspace_id: workspaceId, ...(planId && { plan_id: planId }) })
  );
}
export type ImageUsage = {
  submitted: number;
  completed: number;
  chargedCents: number;
  heldCents: number;
  awaitingReceipt: number;
};
export const money = (cents: number) => '¥' + (cents / 100).toFixed(2);
