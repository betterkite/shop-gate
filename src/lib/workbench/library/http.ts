import { workbenchError } from '@/lib/workbench/access';
import { LibraryError, parseVersionLabel } from './validation';
import { MAX_BYTES } from './types';

export type LibraryParams = { params: Promise<{ id: string }> };
export const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store' } });

export function libraryScope(request: Request) {
  const params = new URL(request.url).searchParams;
  const workspace = params.get('workspace_id')?.trim();
  if (!workspace || params.getAll('workspace_id').length !== 1)
    throw new LibraryError(400, '请选择一个工作区。');
  return { params, workspace, editing: params.get('drafts') === '1' };
}
export function libraryError(error: unknown) {
  if (error instanceof LibraryError) return json({ error: error.message }, error.status);
  return workbenchError(error);
}
export function selectedVersion(params: URLSearchParams) {
  const value = params.get('version');
  return value === null ? undefined : parseVersionLabel(value);
}
export async function readBytes(request: Request, mime: string, limit = MAX_BYTES) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== mime) {
    throw new LibraryError(415, '资料内容格式无效。');
  }
  if (Number(request.headers.get('content-length')) > limit)
    throw new LibraryError(413, '资料超过大小限制。');
  const reader = request.body?.getReader();
  if (!reader) throw new LibraryError(400, '缺少资料内容。');
  const bytes: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new LibraryError(413, '资料超过大小限制。');
      }
      bytes.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(bytes);
}
export async function readText(request: Request, mime: string, limit = MAX_BYTES) {
  const bytes = await readBytes(request, mime, limit);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new LibraryError(400, '请选择 UTF-8 编码的文本文件。');
  }
}
export async function readObject(request: Request, workspaceId: string): Promise<Record<string, unknown>> {
  const body: unknown = JSON.parse(await readText(request, 'application/json', MAX_BYTES * 6 + 2048));
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new LibraryError(400, '资料字段无效。');
  if ('workspace_id' in body && body.workspace_id !== workspaceId)
    throw new LibraryError(400, '工作区不一致。');
  return body as Record<string, unknown>;
}
