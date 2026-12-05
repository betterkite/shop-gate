import { workbenchError, WorkbenchProblem, requireWorkbenchAccess, type WorkbenchMode } from '../access';
import { limitedBody } from '../connections/bounded-text';
import { projectAccess } from '../projects/access';
import { queryObject } from '../projects/contracts';
import { invalidBrowserMutation } from '../request-origin';
import { command, maxBundleBytes, readQuery, scopeQuery } from './contracts';
import { sourceZip } from './archive';
import { directory, mutate, readDraft, readShared } from './store';

const privateHeaders = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
export async function studioAccess(h: Headers, ws: string, mode: WorkbenchMode) {
  if (ws.startsWith('account:')) return requireWorkbenchAccess(h, ws, mode);
  return (await projectAccess(h, ws, ws, mode)).access;
}
export async function read(request: Request, download = false) {
  try {
    const q = readQuery.parse(queryObject(new URL(request.url).searchParams));
    const s = await studioAccess(request.headers, q.workspace_id, 'read');
    if (!q.share && !q.id) {
      if (download) throw new WorkbenchProblem(422, '请选择要下载的版本。');
      return Response.json(await directory(s, q.offset), { headers: privateHeaders });
    }
    if (download && q.id && !q.version) throw new WorkbenchProblem(422, '请指定要下载的固定版本。');
    const data = q.share
      ? await readShared(request.headers, s, q.share)
      : await readDraft(request.headers, s, q.id!, q.version, q.offset);
    if (!download) return Response.json(data, { headers: privateHeaders });
    const selected = 'selected' in data ? data.selected : data;
    const zip = sourceZip(selected.bundle);
    return new Response(zip, {
      headers: {
        ...privateHeaders,
        'Content-Type': 'application/zip',
        'Content-Length': String(zip.byteLength),
        'Content-Security-Policy': 'sandbox',
        'Content-Disposition': 'attachment; filename="shopgate-studio-v' + selected.version + '.zip"',
      },
    });
  } catch (error) {
    return workbenchError(error);
  }
}
export async function write(request: Request) {
  try {
    if (invalidBrowserMutation(request)) throw new WorkbenchProblem(403, '请求来源无效。');
    const q = scopeQuery.parse(queryObject(new URL(request.url).searchParams));
    await requireWorkbenchAccess(request.headers, q.workspace_id, 'read');
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
      throw new WorkbenchProblem(415, '请提交 JSON 内容。');
    // JSON may escape one source character into six wire bytes.
    const maxBody = maxBundleBytes * 6 + 32 * 1024;
    if (Number(request.headers.get('content-length')) > maxBody)
      throw new WorkbenchProblem(413, '请求内容过大。');
    let raw: string;
    try {
      raw = await limitedBody(request, maxBody);
    } catch (error) {
      if (error instanceof RangeError) throw new WorkbenchProblem(413, '请求内容过大。');
      throw new WorkbenchProblem(422, '请输入有效的 UTF-8 文本。');
    }
    const c = command.parse(JSON.parse(raw));
    const mode = c.action === 'publish' || c.action === 'revoke' ? 'deliver' : 'edit';
    const s = await studioAccess(request.headers, q.workspace_id, mode);
    return Response.json(await mutate(request.headers, s, c), { headers: privateHeaders });
  } catch (error) {
    return workbenchError(error);
  }
}
