import { z } from 'zod';
import { decodeBase64Image } from '@/lib/server/image-assets';
import { normalizeRaster, readLimited } from './bytes';
import { maxResultBytes } from './contracts';
import type { ImageService, Outcome } from './provider';

const responseBody = z.object({ data: z.array(z.object({ b64_json: z.string() })).length(1) });
const uncertain = 'OpenAI 未提供可核对的本次成图结果，请按请求编号检查服务记录。';
const missingCharge = 'OpenAI Images 未返回单笔实扣金额，已保留本地预算，实际费用待账单核对。';
export function openAIImages(token: string, transport: typeof fetch = fetch): ImageService {
  return {
    async submit(plan, refs, parent): Promise<Outcome> {
      const sources = parent ? [parent, ...refs] : refs;
      const fields = {
        model: plan.model,
        prompt: plan.prompt,
        size: plan.size,
        quality: plan.quality ?? 'low',
        output_format: 'png',
        n: 1,
      };
      const headers = new Headers({
        Authorization: 'Bearer ' + token,
        Accept: 'application/json',
        'X-Client-Request-Id': plan.id,
      });
      let body: string | FormData;
      if (sources.length) {
        body = new FormData();
        for (const [key, value] of Object.entries(fields)) body.set(key, String(value));
        for (const [index, image] of sources.entries())
          body.append(
            'image[]',
            new Blob([new Uint8Array(image.bytes)], { type: image.mime }),
            'input-' + index + (image.mime === 'image/png' ? '.png' : '.jpg'),
          );
      } else {
        body = JSON.stringify(fields);
        headers.set('Content-Type', 'application/json');
      }
      let upstreamId: string | null = null;
      try {
        const url = sources.length
          ? 'https://api.openai.com/v1/images/edits'
          : 'https://api.openai.com/v1/images/generations';
        const response = await transport(url, {
          method: 'POST',
          headers,
          body,
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store',
          signal: AbortSignal.timeout(180_000),
        });
        const ref = response.headers.get('x-request-id');
        upstreamId = ref && /^[a-zA-Z0-9_-]{1,160}$/.test(ref) ? ref : null;
        if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'application/json') {
          await response.body?.cancel();
          return {
            state: response.status >= 400 && response.status < 500 ? 'failed' : 'unknown',
            billing: null,
            upstreamId,
            message: '图像请求未取得有效结果。' + missingCharge,
          };
        }
        const payload = responseBody.parse(
          JSON.parse(
            (await readLimited(response.body, 4 * Math.ceil(maxResultBytes / 3) + 8192)).toString('utf8'),
          ),
        );
        const b64 = payload.data[0].b64_json;
        if (b64.includes(':')) throw Error('Invalid encoded image');
        const bytes = decodeBase64Image(b64, { requiredMimeType: 'image/png', maxBytes: maxResultBytes + 2 });
        const raster = await normalizeRaster(bytes, 'image/png', plan.size);
        return { state: 'complete', bytes: raster.bytes, billing: null, message: null, upstreamId };
      } catch {
        return { state: 'unknown', billing: null, upstreamId, message: uncertain };
      }
    },
    async lookup() {
      return { state: 'unknown', billing: null, message: missingCharge };
    },
  };
}
