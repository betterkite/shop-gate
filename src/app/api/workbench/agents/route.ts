import { definitionSchema } from '@/lib/workbench/agents/contracts';
import { agentRoute, jsonBody, pageOf, pageOffset } from '@/lib/workbench/agents/http';
import { createAgent, listAgents } from '@/lib/workbench/agents/registry';

export async function GET(request: Request) {
  return agentRoute(request, 'read', async ({ workspaceId }, query) => {
    const offset = pageOffset(query.get('offset'));
    const page = pageOf(await listAgents(workspaceId, offset), offset);
    return { agents: page.items, nextOffset: page.nextOffset };
  });
}
export async function POST(request: Request) {
  return agentRoute(request, 'edit', async scope => ({
    agent: await createAgent(scope, definitionSchema.parse(await jsonBody(request))),
  }));
}
