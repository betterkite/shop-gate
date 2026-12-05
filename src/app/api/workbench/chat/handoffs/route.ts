import { z } from 'zod';
import { requireWorkbenchAccess, WorkbenchProblem, workbenchError } from '@/lib/workbench/access';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { AgentStudioError } from '@/lib/workbench/agents/contracts';
import { jsonBody } from '@/lib/workbench/agents/http';
import { command } from '@/lib/workbench/chat/handoffs/contracts';
import {
  acceptHandoff,
  handoffChoices,
  handoffDetail,
  listHandoffs,
  revokeHandoff,
  sendHandoff,
} from '@/lib/workbench/chat/handoffs/store';

export const dynamic = 'force-dynamic';
const json = (value: unknown) => Response.json(value, { headers: { 'Cache-Control': 'private, no-store' } });
function queryOf(request: Request) {
  const query = new URL(request.url).searchParams;
  if (query.getAll('workspace_id').length !== 1 || !query.get('workspace_id'))
    throw new WorkbenchProblem(400, '请指定工作区。');
  return query;
}
export async function GET(request: Request) {
  try {
    const q = queryOf(request);
    const view = z.enum(['history', 'detail', 'choices']).parse(q.get('view') ?? 'history');
    const s = await requireWorkbenchAccess(
      request.headers,
      q.get('workspace_id'),
      view === 'choices' ? 'deliver' : 'read',
    );
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(1000000)
      .parse(q.get('offset') ?? 0);
    if (view === 'choices')
      return json(await handoffChoices(request.headers, s, z.uuid().parse(q.get('chat_id')), offset));
    if (view === 'detail') return json(await handoffDetail(request.headers, s, z.uuid().parse(q.get('id'))));
    return json(await listHandoffs(s, offset));
  } catch (e) {
    return workbenchError(e);
  }
}
export async function POST(request: Request) {
  try {
    if (invalidBrowserMutation(request)) throw new WorkbenchProblem(403, '请求来源无效。');
    const q = queryOf(request);
    await requireWorkbenchAccess(request.headers, q.get('workspace_id'), 'read');
    const c = command.parse(await jsonBody(request));
    const s = await requireWorkbenchAccess(
      request.headers,
      q.get('workspace_id'),
      c.action === 'send' ? 'deliver' : c.action === 'accept' ? 'run' : 'read',
    );
    if (c.action === 'send') return json(await sendHandoff(request.headers, s, c));
    if (c.action === 'accept') return json(await acceptHandoff(request.headers, s, c.id));
    return json(await revokeHandoff(s, c.id));
  } catch (e) {
    return workbenchError(e instanceof AgentStudioError ? new WorkbenchProblem(e.status, e.message) : e);
  }
}
