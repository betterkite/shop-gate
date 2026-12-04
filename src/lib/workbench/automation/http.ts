import { z } from 'zod';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { prisma } from '@/lib/db/client';
import { requireWorkbenchAccess, workbenchError, WorkbenchProblem, type WorkbenchAccess, type WorkbenchMode } from '@/lib/workbench/access';
import { limitedBody } from '@/lib/workbench/connections/bounded-text';
import { listConnectionChoices } from '@/lib/workbench/connections/store';
import { scheduleSchema } from './schedule';
import { listPlans } from './store';
import { AutomationProblem, type FlowChoice } from './types';

export type PlanRoute = { params: Promise<{ planId: string }> };
export async function endpoint(request: Request, mode: WorkbenchMode, handle: (actor: WorkbenchAccess) => Promise<unknown>) {
  try {
    const url = new URL(request.url);
    const ids = url.searchParams.getAll('workspace_id');
    if (ids.length !== 1 || !ids[0]) throw new AutomationProblem(400, '请指定工作空间');
    if (invalidBrowserMutation(request)) {
      throw new AutomationProblem(403, '请求来源无效');
    }
    const scope = await requireWorkbenchAccess(request.headers, ids[0], mode);
    return Response.json(await handle(scope), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return workbenchError(error instanceof AutomationProblem ? new WorkbenchProblem(error.status, error.message) : error);
  }
}

export async function scopedBody(request: Request, workspaceId: string) {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
    throw new AutomationProblem(415, '请使用 JSON 提交请求');
  }
  let text: string;
  try { text = await limitedBody(request, 256 * 1024); }
  catch (error) { throw error instanceof RangeError ? new AutomationProblem(413, '请求正文过大') : new AutomationProblem(422, '请求正文编码无效'); }
  const { workspace_id, ...fields } = z.record(z.string(), z.unknown()).parse(JSON.parse(text));
  if (workspace_id !== undefined && workspace_id !== workspaceId) throw new AutomationProblem(400, '工作空间参数不一致');
  return fields;
}

export async function index(actor: WorkbenchAccess) {
  const { workspaceId, actorId } = actor;
  const [plans, flows, connections] = await Promise.all([
    listPlans(prisma, workspaceId),
    prisma.$queryRaw<FlowChoice[]>`SELECT flow_id, version, name FROM workbench_flow_versions
      WHERE workspace_id = ${workspaceId} ORDER BY name, flow_id, version DESC`,
    listConnectionChoices(workspaceId, 'deliver'),
  ]);
  return { plans, flows, connections, actorId };
}

export const planSchema = z.strictObject({
  request_id: z.uuid().optional(), name: z.string().trim().min(1).max(100), flow_id: z.string().min(1).max(200),
  version: z.number().int().min(1).max(2147483647), input: z.string().max(32000),
  connection_id: z.string().min(1).max(200).nullable().default(null), schedule: scheduleSchema,
});

export const actionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('pause') }), z.strictObject({ action: z.literal('resume') }),
  z.strictObject({ action: z.literal('reschedule'), schedule: scheduleSchema }),
  z.strictObject({ action: z.literal('run'), request_id: z.uuid() }),
  z.strictObject({ action: z.literal('retry'), run_id: z.uuid(), revision: z.number().int().positive(),
    confirmed_undelivered: z.boolean().optional() }),
]);
