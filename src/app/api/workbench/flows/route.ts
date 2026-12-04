import { body, endpoint, offset } from '@/lib/workbench/flows/http';
import { listFlows, saveFlow } from '@/lib/workbench/flows/store';

export function GET(request: Request) {
  return endpoint(request, 'read', async actor => ({ flows: await listFlows(actor.workspaceId, offset(request)) }));
}
export function POST(request: Request) {
  return endpoint(request, 'edit', async actor => saveFlow(actor.workspaceId, await body(request)));
}
