import { listAgentReleases } from '@/lib/workbench/agents/registry';
import { listConnectionChoices } from '@/lib/workbench/connections/store';
import { endpoint, offset } from '@/lib/workbench/flows/http';

export function GET(request: Request) {
  return endpoint(request, 'read', async ({ workspaceId }) => {
    const [agents, connections] = await Promise.all([listAgentReleases(workspaceId, undefined, offset(request)), listConnectionChoices(workspaceId, 'read')]);
    return { agents, connections };
  });
}
