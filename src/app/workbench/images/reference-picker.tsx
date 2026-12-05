'use client';

import Image from 'next/image';
import { useRef, useState } from 'react';
import {
  assetHref,
  maxReferenceBytes,
  maxReferenceEdge,
  maxReferences,
  type ReferenceInfo,
} from '@/lib/workbench/images/contracts';

const cameraFallback = '请选择 PNG、JPEG 或 AVIF 文件，或从已有参考图中选择。';
const cameraTypes = ['image/heic', 'image/heif', 'image/tiff'];
const acceptedFiles = [
  'image/png',
  'image/jpeg',
  'image/avif',
  ...cameraTypes,
  '.heic',
  '.heif',
  '.tif',
  '.tiff',
].join(',');

// Pickers can supply empty MIME types or transcode a photo without changing its filename.
function cameraMime(head: Uint8Array): string {
  const tag = (i: number) => String.fromCharCode(...head.subarray(i, i + 4));
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (tag(0) === '\x89PNG' && tag(4) === '\r\n\x1a\n') return 'image/png';
  if (tag(0) === 'II\x2a\x00' || tag(0) === 'MM\x00\x2a') return 'image/tiff';
  if (head.length >= 16 && tag(4) === 'ftyp') {
    const end = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(0);
    if (end >= 16 && end <= head.length && end % 4 === 0) {
      const brands = [tag(8)];
      for (let i = 16; i < end; i += 4) brands.push(tag(i));
      if (brands.includes('avif')) return 'image/avif';
      if (!brands.some((b) => ['msf1', 'hevc', 'hevx', 'hevm', 'hevs', 'avis'].includes(b))) {
        if (brands.some((b) => ['heic', 'heix', 'heim', 'heis'].includes(b))) return 'image/heic';
        if (brands.includes('mif1')) return 'image/heif';
      }
    }
  }
  throw new Error('无法识别这张静态相机照片。' + cameraFallback);
}

async function prepareUpload(file: File): Promise<Blob> {
  if (file.size === 0) throw new Error('所选照片为空。');
  if (file.size > maxReferenceBytes) throw new Error('单张参考图最大为 16 MiB。');
  const isCameraFile =
    cameraTypes.includes(file.type.toLowerCase()) || /\.(heic|heif|tiff?)$/i.test(file.name);
  if (!isCameraFile) return file;

  let header: ArrayBuffer;
  try {
    header = await file.slice(0, 4096).arrayBuffer();
  } catch {
    throw new Error('此浏览器无法读取相机照片。' + cameraFallback);
  }
  const sourceType = cameraMime(new Uint8Array(header));
  const input = file.slice(0, file.size, sourceType);
  if (!cameraTypes.includes(sourceType)) return input;
  const isTiff = sourceType === 'image/tiff';
  const source = new window.Image();
  const url = URL.createObjectURL(input);
  const canvas = document.createElement('canvas');
  try {
    await new Promise<void>((resolve, reject) => {
      source.onload = () => resolve();
      source.onerror = () => reject(new Error('此浏览器无法解码这张相机照片。' + cameraFallback));
      source.src = url;
    });
    const { naturalWidth: width, naturalHeight: height } = source;
    if (width < 1 || height < 1 || Math.max(width, height) > maxReferenceEdge)
      throw new Error('相机照片的长边须在 1 至 4096 像素之间。' + cameraFallback);
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('此浏览器无法转换相机照片。' + cameraFallback);
    if (!isTiff) {
      context.fillStyle = '#fff';
      context.fillRect(0, 0, width, height);
    }
    const type = isTiff ? 'image/png' : 'image/jpeg';
    let copy: Blob | null;
    try {
      context.drawImage(source, 0, 0);
      copy = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.92));
    } catch {
      throw new Error('此浏览器无法转换相机照片。' + cameraFallback);
    }
    if (!copy || !copy.size || !['image/jpeg', 'image/png'].includes(copy.type))
      throw new Error('此浏览器无法生成可上传的照片副本。' + cameraFallback);
    if (copy.size > maxReferenceBytes) throw new Error('转换后的照片超过 16 MiB。' + cameraFallback);
    return copy;
  } finally {
    source.onload = source.onerror = null;
    source.removeAttribute('src');
    URL.revokeObjectURL(url);
    canvas.width = canvas.height = 0;
  }
}

export function ReferencePicker({
  workspaceId,
  items,
  selected,
  onSelect,
  onUpload,
  onBusy,
  disabled,
  canUpload,
}: {
  workspaceId: string;
  items: ReferenceInfo[];
  selected: string[];
  onSelect: (ids: string[]) => void;
  onUpload: (item: ReferenceInfo) => void;
  onBusy: (busy: boolean) => void;
  disabled: boolean;
  canUpload: boolean;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  async function upload(files: File[]) {
    if (!files.length) return;
    setUploading(true);
    onBusy(true);
    setError('');
    const errors: string[] = [];
    try {
      if (files.length > maxReferences) throw new Error('每次最多上传四张参考图。');
      const next = [...selected];
      for (const file of files) {
        let body: Blob;
        try {
          body = await prepareUpload(file);
        } catch (e) {
          errors.push(file.name + '：' + (e instanceof Error ? e.message : cameraFallback));
          continue;
        }
        const response = await fetch(
          '/api/workbench/images/references?' + new URLSearchParams({ workspace_id: workspaceId }),
          {
            method: 'POST',
            headers: {
              'Content-Type': body.type || 'application/octet-stream',
              'x-shopgate-request': 'same-origin',
            },
            body,
          },
        );
        const item = await response.json();
        if (!response.ok) throw new Error(item.message || '参考图上传失败。');
        onUpload(item);
        if (next.length < maxReferences && !next.includes(item.id)) next.push(item.id);
        onSelect([...next]);
      }
    } catch (e) {
      errors.push(e instanceof Error ? e.message : '参考图上传失败。');
    } finally {
      setError(errors.join('\n'));
      setUploading(false);
      onBusy(false);
      if (picker.current) picker.current.value = '';
    }
  }
  return (
    <fieldset className="space-y-3 rounded-xl border bg-card p-4" disabled={disabled || uploading}>
      <legend className="px-1 font-semibold">商品参考图</legend>
      <p className="text-sm text-muted-foreground">
        可选最多 4 张，按选取顺序发送。支持静态 PNG、JPEG、AVIF，每张最大 16 MiB，长边最多 4096 像素。
        设备支持时，HEIC、HEIF 或 TIFF 照片将在浏览器中转换，上传副本，保留原图。
      </p>
      {canUpload && (
        <label className="block text-sm">
          上传商品照片
          <input
            ref={picker}
            className="mt-1 block w-full text-sm"
            type="file"
            multiple
            accept={acceptedFiles}
            onChange={(event) => void upload(Array.from(event.target.files ?? []))}
          />
        </label>
      )}
      {uploading && (
        <p role="status" className="text-sm">
          正在校验并保存照片…
        </p>
      )}
      {error && (
        <p role="alert" className="whitespace-pre-line break-words text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-6">
        {items.map((item, index) => {
          const position = selected.indexOf(item.id);
          return (
            <button
              type="button"
              key={item.id}
              aria-pressed={position !== -1}
              aria-label={'参考图 ' + (index + 1)}
              disabled={position < 0 && selected.length >= maxReferences}
              className={
                'overflow-hidden rounded-md border text-xs disabled:opacity-50 ' +
                (position >= 0 ? 'border-primary ring-1 ring-primary' : '')
              }
              onClick={() =>
                onSelect(position >= 0 ? selected.filter((id) => id !== item.id) : [...selected, item.id])
              }
            >
              <Image
                unoptimized
                width={100}
                height={100}
                className="aspect-square h-auto w-full object-contain"
                src={assetHref(workspaceId, item.id, 'reference')}
                alt={'参考图 ' + (index + 1)}
              />
              <span className="block py-1">
                {position >= 0 ? '已选 ' + (position + 1) : item.width + ' × ' + item.height}
              </span>
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}
