import { endpoint, offset } from '@/lib/workbench/flows/http';
import { listPendingReviews, listRuns } from '@/lib/workbench/flows/store';

export function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  if (query.get('filter') === 'my-reviews') {
    return endpoint(request, 'run', actor => listPendingReviews(actor, query.get('after'), query.get('before')));
  }
  return endpoint(request, 'read', async actor => ({ runs: await listRuns(actor.workspaceId, offset(request)) }));
}
