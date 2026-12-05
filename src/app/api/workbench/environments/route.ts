import { z } from 'zod';
import { agentRoute, jsonBody } from '@/lib/workbench/agents/http';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { WorkbenchProblem, workbenchError } from '@/lib/workbench/access';
import { readConnection } from '@/lib/workbench/connections/runtime';
import { fileRunners } from '@/lib/workbench/environments/choices';
import { fileCommand } from '@/lib/workbench/environments/run';
import { defaultForOperation, stopInstance } from '@/lib/workbench/environments/instances';
const body = z.union([
  z.strictObject({ id: z.uuid().optional(), requestId: z.uuid(), command: fileCommand }),
  z.strictObject({ action:z.literal('stop'), instanceId:z.uuid() }),
]);
export function POST(req: Request) {
  if (invalidBrowserMutation(req)) return workbenchError(new WorkbenchProblem(403, '请从当前空间读取文件。'));
  return agentRoute(req, 'run', async (s) => {
    const input = body.parse(await jsonBody(req));
    if ('action' in input) return stopInstance(s,input.instanceId);
    const id=input.id ?? await defaultForOperation(s,input.requestId);
    if (!(await fileRunners(s.workspaceId)).some((b) => b.id === id))
      throw new WorkbenchProblem(404, '该空间没有这个已授权的文件环境。');
    const result = await readConnection({
      ...s,
      connectionId: id,
      operationId: input.requestId,
      input: JSON.stringify(input.command),
      signal: req.signal,
    });
    return { result: JSON.parse(result.text), receipt: input.requestId };
  });
}
