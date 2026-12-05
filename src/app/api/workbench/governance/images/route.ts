import { z } from 'zod';
import { agentRoute, jsonBody } from '@/lib/workbench/agents/http';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { workbenchError, WorkbenchProblem } from '@/lib/workbench/access';
import { reconcileWorkspaceImage } from '@/lib/workbench/governance/image-audit';
export function POST(request: Request) {
  if (invalidBrowserMutation(request))
    return workbenchError(new WorkbenchProblem(403, '请从当前空间核对回执。'));
  return agentRoute(request, 'edit', async (scope) => {
    const { id } = z.strictObject({ id: z.uuid() }).parse(await jsonBody(request));
    return reconcileWorkspaceImage(scope, id);
  });
}
