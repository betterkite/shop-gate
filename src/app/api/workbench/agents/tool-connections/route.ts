import { agentRoute } from '@/lib/workbench/agents/http';
import { agentReadBindings } from '@/lib/workbench/connections/store';
export function GET(request: Request) {
  return agentRoute(request, 'edit', async (s) => ({ sources: await agentReadBindings(s.workspaceId) }));
}
