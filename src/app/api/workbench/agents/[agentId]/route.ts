import { z } from 'zod';
import { definitionSchema, versionNumber } from '@/lib/workbench/agents/contracts';
import { agentRoute, jsonBody, type AgentParams } from '@/lib/workbench/agents/http';
import { getDraft, updateAgent } from '@/lib/workbench/agents/registry';

export async function GET(request: Request, { params }: AgentParams) {
  return agentRoute(request, 'read', async ({ workspaceId }) => ({ agent: await getDraft(workspaceId, (await params).agentId) }));
}
export async function PATCH(request: Request, { params }: AgentParams) {
  return agentRoute(request, 'edit', async ({ workspaceId }) => {
    const { revision, definition } = z.strictObject({ revision: versionNumber, definition: definitionSchema }).parse(await jsonBody(request));
    return { agent: await updateAgent(workspaceId, (await params).agentId, revision, definition) };
  });
}
