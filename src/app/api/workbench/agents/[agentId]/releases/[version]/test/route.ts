import { z } from 'zod';
import { identifier, scopedInput, versionNumber } from '@/lib/workbench/agents/contracts';
import { agentRoute, jsonBody, type VersionParams } from '@/lib/workbench/agents/http';
import { executionMessages } from '@/lib/workbench/agents/model';
import { resolveAgentRelease, executeAgentRelease } from '@/lib/workbench/agents/runtime';

const testInput = z.discriminatedUnion('mode', [
  scopedInput.extend({ mode: z.literal('preview') }),
  scopedInput.extend({ mode: z.literal('run'), operationId: identifier }),
]);
export async function POST(request: Request, { params }: VersionParams) {
  return agentRoute(request, 'run', async scope => {
    const input = testInput.parse(await jsonBody(request));
    const { agentId, version: raw } = await params;
    const version = versionNumber.parse(Number(raw));
    if (input.mode === 'preview') {
      const { definition } = await resolveAgentRelease(scope.workspaceId, agentId, version);
      return { preview: { model: definition.model, maxTurns: definition.maxTurns,
        capabilities: definition.capabilities, messages: executionMessages(definition, input) } };
    }
    return executeAgentRelease({ ...scope, agentId, version, instruction: input.instruction, context: input.context,
      operationId: input.operationId, signal: request.signal });
  });
}
