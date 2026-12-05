import { z } from 'zod';
import { requireWorkbenchAccess, workbenchError, WorkbenchProblem } from '@/lib/workbench/access';
import { jsonBody } from '@/lib/workbench/agents/http';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { deviceCommand } from '@/lib/workbench/push/store';
import { vapidConfig } from '@/lib/workbench/push/transport';

const command = z.strictObject({
  action: z.enum(['status', 'enable', 'disable', 'pending', 'ack']),
  endpoint: z.string().min(1).max(4096),
  ids: z
    .array(z.string().regex(/^[0-9]{1,18}$/))
    .max(32)
    .optional(),
});
const json = (value: unknown) => Response.json(value, { headers: { 'Cache-Control': 'no-store' } });
export async function GET(req: Request) {
  try {
    await requireWorkbenchAccess(req.headers, undefined, 'read');
    return json({ publicKey: vapidConfig()?.publicKey ?? null });
  } catch (error) {
    return workbenchError(error);
  }
}
export async function POST(req: Request) {
  try {
    if (invalidBrowserMutation(req)) throw new WorkbenchProblem(403, '请在工作台内管理设备通知。');
    const scope = await requireWorkbenchAccess(req.headers, undefined, 'read');
    const input = command.parse(await jsonBody(req));
    return json(await deviceCommand(scope, input.action, input.endpoint, input.ids));
  } catch (error) {
    return workbenchError(error);
  }
}
