import { body, endpoint, type FlowRoute } from '@/lib/workbench/flows/http';
import { getFlow, saveFlow } from '@/lib/workbench/flows/store';

export function GET(request: Request, context: FlowRoute) {
  return endpoint(request, 'read', async actor => getFlow(actor.workspaceId, (await context.params).flowId));
}
export function PUT(request: Request, context: FlowRoute) {
  return endpoint(request, 'edit', async actor => {
    const data = await body(request);
    return saveFlow(actor.workspaceId, data, { id: (await context.params).flowId, revision: data.revision });
  });
}
