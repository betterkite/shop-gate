import { z } from 'zod';
import { pageSize, versionNumber } from '@/lib/workbench/agents/contracts';
import { agentRoute, jsonBody, pageOf, pageOffset, type AgentParams } from '@/lib/workbench/agents/http';
import { listAgentReleases, publishAgent } from '@/lib/workbench/agents/registry';

export async function GET(request: Request, { params }: AgentParams) {
  return agentRoute(request, 'read', async ({ workspaceId }, query) => {
    const offset = pageOffset(query.get('offset'));
    const page = pageOf(await listAgentReleases(workspaceId, (await params).agentId, offset, pageSize + 1), offset);
    return { releases: page.items, nextOffset: page.nextOffset };
  });
}
export async function POST(request: Request, { params }: AgentParams) {
  return agentRoute(request, 'edit', async scope => {
    const { revision } = z.strictObject({ revision: versionNumber }).parse(await jsonBody(request));
    return { release: await publishAgent(scope, (await params).agentId, revision) };
  });
}
