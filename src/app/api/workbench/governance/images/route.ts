import { z } from 'zod';
import { agentRoute, jsonBody } from '@/lib/workbench/agents/http';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { workbenchError, WorkbenchProblem } from '@/lib/workbench/access';
import { reconcileWorkspaceImage } from '@/lib/workbench/governance/image-audit';
import { manualImageBill, settleWorkspaceImage } from '@/lib/workbench/governance/image-settlements';

const command = z.union([z.strictObject({ id: z.uuid() }), manualImageBill]);
export function POST(request: Request) {
  if (invalidBrowserMutation(request))
    return workbenchError(new WorkbenchProblem(403, '请从当前空间核对回执。'));
  return agentRoute(request, 'edit', async (scope) => {
    const input = command.parse(await jsonBody(request));
    if ('action' in input) return settleWorkspaceImage(scope, input);
    return reconcileWorkspaceImage(scope, input.id);
  });
}
