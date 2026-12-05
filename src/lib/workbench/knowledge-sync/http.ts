import { z } from 'zod';
import {
  requireWorkbenchAccess,
  workbenchError,
  WorkbenchProblem,
  type WorkbenchMode,
} from '@/lib/workbench/access';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { limitedBody } from '@/lib/workbench/connections/bounded-text';
import { identifier } from '@/lib/workbench/agents/contracts';
import { token } from './catalog';

export function one(params: URLSearchParams, name: string, optional = false) {
  const values = params.getAll(name);
  if (optional && !values.length) return undefined;
  if (values.length !== 1 || !values[0]) throw new WorkbenchProblem(400, '请提供唯一的请求参数。');
  return values[0];
}
export function offsetOf(params: URLSearchParams) {
  const raw = one(params, 'offset', true) ?? '0';
  if (!/^\d{1,7}$/.test(raw)) throw new WorkbenchProblem(400, '页码无效。');
  return Number(raw);
}
export async function scoped(request: Request, mode: WorkbenchMode) {
  const params = new URL(request.url).searchParams;
  if (invalidBrowserMutation(request)) throw new WorkbenchProblem(403, '请从当前工作台提交操作。');
  const access = await requireWorkbenchAccess(
    request.headers,
    identifier.parse(one(params, 'workspace_id')),
    mode,
  );
  return { access, params };
}
export async function route(work: () => Promise<unknown>) {
  try {
    return Response.json({ data: await work() }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return workbenchError(error);
  }
}
const mutation = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('bind'),
    agentId: identifier,
    branchId: token,
    revision: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.strictObject({ action: z.literal('refresh'), agentId: identifier, bindingId: z.uuid() }),
  z.strictObject({ action: z.literal('revoke'), agentId: identifier, bindingId: z.uuid() }),
]);
export async function readMutation(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw new WorkbenchProblem(415, '请提交 JSON 请求内容。');
  let raw: string;
  try {
    raw = await limitedBody(request, 8192);
  } catch {
    throw new WorkbenchProblem(413, '请求正文过长或编码无效。');
  }
  return mutation.parse(JSON.parse(raw));
}
