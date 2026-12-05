import { pageSize } from '@/lib/workbench/agents/contracts';
import { agentRoute, pageOf, pageOffset } from '@/lib/workbench/agents/http';
import { listAgentReleases } from '@/lib/workbench/agents/registry';

export async function GET(request: Request) {
  return agentRoute(request, 'read', async ({ workspaceId }, query) => {
    const offset = pageOffset(query.get('offset'));
    const page = pageOf(await listAgentReleases(workspaceId, undefined, offset, pageSize + 1), offset);
    return { releases: page.items, nextOffset: page.nextOffset };
  });
}
