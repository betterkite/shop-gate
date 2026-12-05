import { importDefinition } from '@/lib/workbench/agents/configuration';
import { agentRoute, jsonBody } from '@/lib/workbench/agents/http';
import { createAgent } from '@/lib/workbench/agents/registry';

export async function POST(request: Request) {
  return agentRoute(request, 'edit', async (scope) => ({
    agent: await createAgent(scope, importDefinition(await jsonBody(request))),
  }));
}
