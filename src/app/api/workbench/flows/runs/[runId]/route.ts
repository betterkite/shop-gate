import { endpoint, type RunRoute } from '@/lib/workbench/flows/http';
import { getRun } from '@/lib/workbench/flows/store';

export function GET(request: Request, context: RunRoute) {
  return endpoint(request, 'read', async actor => getRun(actor.workspaceId, (await context.params).runId));
}
