import { z } from 'zod';
import { decodeBase64Image } from '@/lib/server/image-assets';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { normalizeRaster, readLimited } from './bytes';
import { imageId, maxResultBytes, type ImageMime, type Plan } from './contracts';

// This contract uses a separate, operator-provisioned image gateway on loopback.
// Neither browser input nor returned image URLs participate in destination resolution.
const endpoint = 'http://127.0.0.1:38083/v1/product-images';
const receiptSchema = z.strictObject({
  currency: z.literal('CNY'),
  actual_cents: z.number().int().min(0).max(2_147_483_647),
  receipt_id: z.string().regex(/^[a-zA-Z0-9_.:-]{1,160}$/),
});
const pngPayload = z.strictObject({ mime: z.literal('image/png'), b64_json: z.string() });
const common = { operation_id: imageId, billing: receiptSchema.nullable() };
const replySchema = z.discriminatedUnion('status', [
  z.strictObject({ ...common, status: z.literal('complete'), image: z.unknown() }),
  z.strictObject({ ...common, status: z.literal('failed') }),
  z.strictObject({ operation_id: imageId, billing: z.null(), status: z.literal('pending') }),
]);
export type Receipt = z.infer<typeof receiptSchema>;
export type Outcome = { upstreamId?: string | null } & (
  | { state: 'complete'; bytes: Buffer; billing: Receipt | null; message: null }
  | { state: 'running' | 'failed' | 'unknown'; billing: Receipt | null; message: string }
);
export type SourceImage = { bytes: Buffer; mime: ImageMime };
export interface ImageService {
  submit(plan: Plan, refs: SourceImage[], parent: SourceImage | null): Promise<Outcome>;
  lookup(plan: Plan): Promise<Outcome>;
}
export const unverified = (): Outcome => ({
  state: 'unknown',
  message: '服务结果待核对。已保留预算，可查询同一笔操作。',
  billing: null,
});
const maxResponse = 4 * Math.ceil(maxResultBytes / 3) + 8192;

export function imageService(apiKey: string, transport: typeof fetch = fetch): ImageService {
  if (!apiKey || !/^[\x21-\x7e]{1,4096}$/u.test(apiKey))
    throw new WorkbenchProblem(503, '商品图服务尚未配置独立的服务凭据。');
  async function exchange(plan: Plan, form?: FormData): Promise<Outcome> {
    const headers = new Headers({ Authorization: 'Bearer ' + apiKey, Accept: 'application/json' });
    if (form) headers.set('Idempotency-Key', plan.id);
    const target = form ? endpoint : endpoint + '/' + imageId.parse(plan.id);
    try {
      const response = await transport(target, {
        method: form ? 'POST' : 'GET',
        headers,
        body: form,
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit',
        signal: AbortSignal.timeout(90_000),
      });
      if (response.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
        await response.body?.cancel();
        return unverified();
      }
      const value = replySchema.parse(
        JSON.parse((await readLimited(response.body, maxResponse)).toString('utf8')),
      );
      if (value.operation_id !== plan.id || (!response.ok && value.status !== 'failed')) return unverified();
      if (value.status === 'pending')
        return { state: 'running', billing: null, message: '服务正在处理已确认的方案。' };
      const billing = value.billing;
      if (billing && billing.actual_cents > plan.capCents) {
        return { state: 'unknown', billing, message: '服务回执超过确认上限，等待更正回执。' };
      }
      if (value.status === 'failed') return { state: 'failed', billing, message: '图像服务报告生成失败。' };
      try {
        const { b64_json } = pngPayload.parse(value.image);
        if (b64_json.includes(':')) throw new Error('Expected inline base64 bytes');
        const png = decodeBase64Image(b64_json, {
          requiredMimeType: 'image/png',
          maxBytes: maxResultBytes + 2,
        });
        const result = await normalizeRaster(png, 'image/png', plan.size);
        return { state: 'complete', bytes: result.bytes, billing, message: null };
      } catch (error) {
        if (error instanceof WorkbenchProblem && (error.status === 429 || error.status === 503)) {
          return { state: 'unknown', billing, message: '本机暂时无法解码，稍后可再次核对成图。' };
        }
        return { state: 'failed', billing, message: '服务返回的图片未通过完整性或尺寸校验。' };
      }
    } catch {
      // A timeout, redirect, malformed receipt or lost response may follow acceptance.
      return unverified();
    }
  }
  return {
    submit(plan, refs, parent) {
      const form = new FormData();
      form.set('operation_id', plan.id);
      form.set('model', plan.model);
      form.set('prompt', plan.prompt);
      form.set('size', plan.size);
      form.set('currency', 'CNY');
      form.set('max_charge_cents', String(plan.capCents));
      function append(name: string, image: SourceImage, label: string) {
        form.append(
          name,
          new Blob([new Uint8Array(image.bytes)], { type: image.mime }),
          label + '.' + (image.mime === 'image/jpeg' ? 'jpg' : image.mime.split('/')[1]),
        );
      }
      if (parent) append('base_image', parent, 'base');
      refs.forEach((image, i) => append('reference_image', image, 'reference-' + (i + 1)));
      return exchange(plan, form);
    },
    lookup: (plan) => exchange(plan),
  };
}
