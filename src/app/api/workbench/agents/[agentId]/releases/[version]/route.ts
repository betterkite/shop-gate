import { versionNumber } from '@/lib/workbench/agents/contracts';
import { agentRoute, type VersionParams } from '@/lib/workbench/agents/http';
import { resolveAgentRelease } from '@/lib/workbench/agents/registry';

export async function GET(request: Request, { params }: VersionParams) {
  return agentRoute(request, 'read', async ({ workspaceId }) => {
    const { agentId, version } = await params;
    return { release: await resolveAgentRelease(workspaceId, agentId, versionNumber.parse(Number(version))) };
  });
}
