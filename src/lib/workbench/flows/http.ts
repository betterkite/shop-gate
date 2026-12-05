import { z } from 'zod';
import { requireWorkbenchAccess, workbenchError, WorkbenchProblem, type WorkbenchAccess, type WorkbenchMode } from '@/lib/workbench/access';
import { limitedBody } from '@/lib/workbench/connections/bounded-text';
import { FlowError } from './design';

export async function endpoint(request: Request, mode: WorkbenchMode, handler: (actor: WorkbenchAccess) => Promise<unknown>, status = 200) {
  try {
    const scopes = new URL(request.url).searchParams.getAll('workspace_id');
    if (scopes.length !== 1 || !scopes[0]) throw new FlowError('请指定工作空间');
    const actor = await requireWorkbenchAccess(request.headers, scopes[0], mode);
    return Response.json(await handler(actor), { status, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return workbenchError(error instanceof FlowError ? new WorkbenchProblem(error.status, error.message) : error);
  }
}

export async function body(request: Request) {
  let text: string;
  try { text = await limitedBody(request, 1024 * 1024); }
  catch (error) {
    if (error instanceof RangeError) throw new FlowError('请求正文过大', 413);
    throw new FlowError('请求正文编码无效');
  }
  const raw: unknown = JSON.parse(text);
  const data = z.record(z.string(), z.unknown()).parse(raw);
  if ('workspace_id' in data && data.workspace_id !== new URL(request.url).searchParams.get('workspace_id')) {
    throw new FlowError('工作空间参数不一致');
  }
  return data;
}

export function offset(request: Request) {
  const value = Number(new URL(request.url).searchParams.get('offset') ?? 0);
  if (!Number.isSafeInteger(value) || value < 0 || value > 2147483647) throw new FlowError('分页参数无效');
  return value;
}
export type FlowRoute = { params: Promise<{ flowId: string }> };
export type RunRoute = { params: Promise<{ runId: string }> };
