import { z } from 'zod';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { requireWorkbenchAccess, workbenchError, WorkbenchProblem, type WorkbenchMode } from '@/lib/workbench/access';
import { ConnectionError } from '@/lib/workbench/connections/catalog';
import { limitedBody } from '@/lib/workbench/connections/bounded-text';

export type BindingContext = { params: Promise<{ id: string }> };
export async function scoped(request: Request, mode: WorkbenchMode) {
  const url = new URL(request.url);
  const ids = url.searchParams.getAll('workspace_id');
  if (ids.length !== 1 || !ids[0]) throw new WorkbenchProblem(400, '请指定一个工作空间。');
  if (invalidBrowserMutation(request))
    throw new WorkbenchProblem(403, '请从当前工作台提交操作。');
  return requireWorkbenchAccess(request.headers, ids[0], mode);
}
export async function body<S extends z.ZodType>(request: Request, schema: S): Promise<z.infer<S>> {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json')
    throw new WorkbenchProblem(415, '请求正文需要使用 JSON。');
  let raw: string;
  try { raw = await limitedBody(request, 65536); } catch { throw new WorkbenchProblem(413, '请求正文过长或编码无效。'); }
  return schema.parse(JSON.parse(raw));
}
export async function reply<T>(fn: () => Promise<T>) {
  try {
    return Response.json({ success: true, data: await fn() }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    const response = workbenchError(error);
    if (!(error instanceof ConnectionError)) return response;
    return Response.json({ ...await response.json(), code: error.code }, { status: response.status, headers: response.headers });
  }
}
