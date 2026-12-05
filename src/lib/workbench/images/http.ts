import { z } from 'zod';
import {
  requireWorkbenchAccess,
  WorkbenchProblem,
  workbenchError,
  type WorkbenchMode,
} from '@/lib/workbench/access';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { quotaErrorResponse } from '@/lib/quota/http';
import { readLimited } from './bytes';
import type { ImageScope } from './contracts';

export type ImageParams = { params: Promise<{ id: string }> };
export async function imageRoute(
  request: Request,
  mode: WorkbenchMode,
  handler: (scope: ImageScope, query: URLSearchParams) => Promise<Response>,
) {
  try {
    if (invalidBrowserMutation(request)) throw new WorkbenchProblem(403, '请求来源无效。');
    const params = new URL(request.url).searchParams;
    const workspace = params.getAll('workspace_id');
    if (workspace.length !== 1 || !workspace[0]) throw new WorkbenchProblem(400, '请指定一个工作区。');
    const allowed = ['workspace_id', 'offset', 'series_id', 'awaiting_receipt', 'kind', 'download'];
    for (const key of params.keys()) {
      if (!allowed.includes(key) || params.getAll(key).length !== 1)
        throw new WorkbenchProblem(400, '商品图查询参数无效。');
    }
    const scope = await requireWorkbenchAccess(request.headers, workspace[0], mode);
    return await handler(scope, params);
  } catch (error) {
    return quotaErrorResponse(error) ?? workbenchError(error);
  }
}
export function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store' } });
}
export async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
    throw new WorkbenchProblem(415, '请使用 JSON 格式。');
  }
  return schema.parse(JSON.parse((await readLimited(request.body, 16_384)).toString('utf8')));
}
