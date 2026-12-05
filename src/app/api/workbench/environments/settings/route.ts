import { z } from 'zod';
import { agentRoute, jsonBody } from '@/lib/workbench/agents/http';
import { WorkbenchProblem, workbenchError } from '@/lib/workbench/access';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import {
  environmentDefault,
  listInstances,
  saveEnvironmentDefault,
} from '@/lib/workbench/environments/instances';

export function GET(req: Request) {
  return agentRoute(req, 'read', async (s, q) => {
    const chatId = z
      .uuid()
      .optional()
      .parse(q.get('chat_id') ?? undefined);
    const [selection, instances] = await Promise.all([
      environmentDefault(s.workspaceId),
      listInstances(s, chatId),
    ]);
    return { selection, instances };
  });
}

export function POST(req: Request) {
  if (invalidBrowserMutation(req))
    return workbenchError(new WorkbenchProblem(403, '请从当前工作台设置默认环境。'));
  return agentRoute(req, 'edit', async (s) => {
    const { id, revision } = z
      .strictObject({ id: z.uuid().nullable(), revision: z.number().int().min(0).max(2147483646) })
      .parse(await jsonBody(req));
    return { selection: await saveEnvironmentDefault(s, id, revision) };
  });
}
