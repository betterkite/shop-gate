import { requireWorkbenchAccess, WorkbenchProblem, workbenchError } from '@/lib/workbench/access';
import { limitedBody } from '@/lib/workbench/connections/bounded-text';
import { queryObject } from '@/lib/workbench/projects/contracts';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { edit, params } from '@/lib/workbench/chat/memory/contracts';
import { changeMemory, memoryView } from '@/lib/workbench/chat/memory/store';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
export async function GET(req: Request) {
  try {
    const q = params.parse(queryObject(new URL(req.url).searchParams));
    const s = await requireWorkbenchAccess(req.headers, q.workspace_id, 'read');
    return Response.json(await memoryView(s, q.chat_id), { headers });
  } catch (err) {
    return workbenchError(err);
  }
}
export async function POST(req: Request) {
  try {
    if (invalidBrowserMutation(req)) throw new WorkbenchProblem(403, '请在当前站点提交。');
    const q = params.parse(queryObject(new URL(req.url).searchParams));
    const s = await requireWorkbenchAccess(req.headers, q.workspace_id, 'read');
    if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
      throw new WorkbenchProblem(415, '请提交 JSON 内容。');
    let raw: string;
    try {
      raw = await limitedBody(req, 8192);
    } catch (e) {
      throw new WorkbenchProblem(e instanceof RangeError ? 413 : 422, '请检查记忆正文的长度和文本编码。');
    }
    const c = edit.parse(JSON.parse(raw));
    if (c.action !== 'delete' && !(c.action === 'toggle' && !c.enabled))
      await requireWorkbenchAccess(req.headers, q.workspace_id, 'run');
    return Response.json(await changeMemory(s, q.chat_id, c), { headers });
  } catch (err) {
    return workbenchError(err);
  }
}
