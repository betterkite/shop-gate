import { detectImageType, validateImageBytes } from '@/lib/server/image-assets';
import { WorkbenchProblem } from '@/lib/workbench/access';
import {
  maxReferenceBytes,
  maxReferenceEdge,
  maxResultBytes,
  type ImageMime,
  type ImageSize,
} from './contracts';

export type Raster = { bytes: Buffer; mime: ImageMime; width: number; height: number };

export async function readLimited(body: ReadableStream<Uint8Array> | null, limit: number) {
  if (!body) throw new WorkbenchProblem(400, '缺少请求内容。');
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => undefined);
  }, 60_000);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) throw new WorkbenchProblem(408, '接收图片或数据超时。');
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new WorkbenchProblem(413, '内容超过大小限制。');
      }
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

function isAvif(bytes: Buffer) {
  if (bytes.length < 16 || bytes.toString('ascii', 4, 8) !== 'ftyp') return false;
  const end = bytes.readUInt32BE(0);
  if (end < 16 || end > bytes.length || end > 4096 || end % 4 !== 0) return false;
  const brands = [bytes.toString('ascii', 8, 12)];
  for (let i = 16; i < end; i += 4) brands.push(bytes.toString('ascii', i, i + 4));
  return brands.includes('avif') && !brands.includes('avis');
}

function isStaticPng(bytes: Buffer) {
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    const length = bytes.readUInt32BE(offset);
    offset += 12 + length;
    if (kind === 'acTL' || offset > bytes.length) return false;
    if (kind === 'IEND') return length === 0 && offset === bytes.length;
  }
  return false;
}

let activePixels = 0;
export async function withDecodeBudget<T>(pixels: number, decode: () => Promise<T>): Promise<T> {
  if (activePixels + pixels > maxReferenceEdge ** 2) {
    throw new WorkbenchProblem(429, '当前解码中的图片已达像素上限，请稍后重试。');
  }
  activePixels += pixels;
  try {
    return await decode();
  } finally {
    activePixels -= pixels;
  }
}

export async function normalizeRaster(
  bytes: Buffer,
  declared: string,
  expectedSize?: ImageSize,
): Promise<Raster> {
  declared = declared.split(';')[0].trim().toLowerCase();
  if (!declared || declared === 'application/octet-stream') {
    declared = isAvif(bytes) ? 'image/avif' : (detectImageType(bytes)?.mimeType ?? '');
  }
  if (!['image/png', 'image/jpeg', 'image/avif'].includes(declared))
    throw new WorkbenchProblem(415, '请选择 PNG、JPEG 或 AVIF 静态图片。');
  const limit = expectedSize ? maxResultBytes : maxReferenceBytes;
  if (bytes.length > limit) throw new WorkbenchProblem(413, '图片超过大小限制。');
  try {
    if (declared === 'image/avif') {
      if (!isAvif(bytes)) throw new Error('ftyp');
    } else {
      validateImageBytes(bytes, { declaredMimeType: declared, maxBytes: limit });
      if (declared === 'image/png' && !isStaticPng(bytes)) throw new Error('animated');
    }
    const { default: sharp } = await import('sharp').catch(() => {
      throw new WorkbenchProblem(503, '服务器图像解码器不可用。');
    });
    const image = sharp(bytes, {
      limitInputPixels: maxReferenceEdge ** 2,
      failOn: 'warning',
      sequentialRead: true,
    });
    const info = await image.metadata();
    if (
      (info.pages ?? 1) !== 1 ||
      Math.max(info.width, info.height) > maxReferenceEdge ||
      (declared === 'image/avif' && (info.format !== 'heif' || info.compression !== 'av1'))
    )
      throw new Error('metadata');
    if (expectedSize && info.autoOrient.width + 'x' + info.autoOrient.height !== expectedSize)
      throw new Error('size');
    // Auto-orient, decode all pixels, strip metadata. The gateway only receives PNG or JPEG.
    return await withDecodeBudget(info.width * info.height, async () => {
      const pixels = image.autoOrient().toColourspace('srgb');
      const jpeg = declared === 'image/jpeg' || (declared === 'image/avif' && !info.hasAlpha);
      const mime: ImageMime = jpeg ? 'image/jpeg' : 'image/png';
      let clean = await (jpeg ? pixels.jpeg({ quality: 92 }) : pixels.png()).toBuffer({
        resolveWithObject: true,
      });
      if (!expectedSize && clean.data.length > limit) {
        clean = await (
          jpeg ? pixels.jpeg({ quality: 80 }) : pixels.png({ palette: true, colours: 128 })
        ).toBuffer({ resolveWithObject: true });
      }
      const { width, height } = clean.info;
      if (clean.data.length > limit || (expectedSize && width + 'x' + height !== expectedSize))
        throw new Error('size');
      return { mime, width, height, bytes: clean.data };
    });
  } catch (error) {
    if (error instanceof WorkbenchProblem) throw error;
    throw new WorkbenchProblem(422, '图片内容、格式或尺寸不符合要求。');
  }
}

// Acquire before reading the body. Excess concurrent requests never accumulate
// decoded 4096 × 4096 RGBA frames or queued multi-megabyte request bodies here.
let uploads = 0;
export async function withUploadSlot<T>(action: () => Promise<T>) {
  if (uploads >= 2) throw new WorkbenchProblem(429, '当前正在处理图片，请稍后重试上传。');
  uploads++;
  try {
    return await action();
  } finally {
    uploads--;
  }
}
