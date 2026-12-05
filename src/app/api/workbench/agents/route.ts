import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { newAgentDefaults } from '@/lib/workbench/model-defaults/store';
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
  return agentRoute(request, 'edit', async scope => {
    const body = await jsonBody(request);
    const definition = body && typeof body === 'object' && !Array.isArray(body) && !('model' in body)
      ? { model: PI_AGENT_DEFAULT_MODEL, ...await newAgentDefaults(scope), ...body } : body;
    return { agent: await createAgent(scope, definitionSchema.parse(definition)) };
  });
}
