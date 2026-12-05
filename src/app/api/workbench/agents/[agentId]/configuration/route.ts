import { z } from 'zod';
import { configurationSnapshot, copyName } from '@/lib/workbench/agents/configuration';
import { AgentStudioError, identifier, versionNumber } from '@/lib/workbench/agents/contracts';
import { agentRoute, jsonBody, type AgentParams } from '@/lib/workbench/agents/http';
import { createAgent, getDraft, resolveAgentRelease, updateAgent } from '@/lib/workbench/agents/registry';

const mutation = z.union([
  z.strictObject({ action: z.literal('copy'), revision: versionNumber }),
  z.strictObject({ action: z.literal('copy'), version: versionNumber }),
  z.strictObject({ action: z.literal('restore'), version: versionNumber, revision: versionNumber }),
]);

export async function GET(request: Request, { params }: AgentParams) {
  return agentRoute(request, 'read', async ({ workspaceId }, query) => {
    const id = identifier.parse((await params).agentId);
    const source = query.has('version')
      ? await resolveAgentRelease(workspaceId, id, versionNumber.parse(Number(query.get('version'))))
      : await getDraft(workspaceId, id);
    const suffix = 'version' in source ? 'v' + source.version : 'draft-' + source.revision;
    return Response.json(configurationSnapshot(source.definition), {
      headers: {
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `attachment; filename="agent-${id}-${suffix}.json"`,
      },
    });
  });
}

export async function POST(request: Request, { params }: AgentParams) {
  return agentRoute(request, 'edit', async (scope) => {
    const id = identifier.parse((await params).agentId);
    const data = mutation.parse(await jsonBody(request));
    const source =
      'version' in data
        ? await resolveAgentRelease(scope.workspaceId, id, data.version)
        : await getDraft(scope.workspaceId, id);
    if (data.action === 'restore') {
      return { agent: await updateAgent(scope.workspaceId, id, data.revision, source.definition) };
    }
    if ('revision' in source && 'revision' in data && source.revision !== data.revision) {
      throw new AgentStudioError(409, '草稿已更新，请刷新后再复制。');
    }
    return {
      agent: await createAgent(scope, { ...source.definition, name: copyName(source.definition.name) }),
    };
  });
}
