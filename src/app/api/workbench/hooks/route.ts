import { endpoint, scopedBody } from '@/lib/workbench/automation/http';
import { hookDashboard } from '@/lib/workbench/hooks/dashboard';
import { registration } from '@/lib/workbench/hooks/contracts';
import { registerHook } from '@/lib/workbench/hooks/store';

export function GET(request: Request) {
  return endpoint(request, 'read', (actor) => {
    const query = new URL(request.url).searchParams;
    return hookDashboard(actor, query.get('before'), query.get('view') === 'todos' ? 'todos' : 'history');
  });
}

export function POST(request: Request) {
  return endpoint(request, 'edit', async (actor) =>
    registerHook(actor, registration.parse(await scopedBody(request, actor.workspaceId))),
  );
}
