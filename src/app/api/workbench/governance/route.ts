import { agentRoute, jsonBody } from '@/lib/workbench/agents/http';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { workbenchError, WorkbenchProblem } from '@/lib/workbench/access';
import { requireOwner, policyView, limitsInput, savePolicy } from '@/lib/workbench/governance/store';

export function GET(req: Request) {
  return agentRoute(req, 'read', async (s) => {
    await requireOwner(s);
    return policyView(s.workspaceId);
  });
}
export function POST(req: Request) {
  if (invalidBrowserMutation(req)) return workbenchError(new WorkbenchProblem(403, '请在当前站点修改设置。'));
  return agentRoute(req, 'edit', async (s) => savePolicy(s, limitsInput.parse(await jsonBody(req))));
}
