import { loadPublishedSkills } from '@/lib/workbench/library/skill-loading/runtime';
import { z } from 'zod';
import { identifier, scopedInput, versionNumber } from '@/lib/workbench/agents/contracts';
import { agentRoute, jsonBody, type VersionParams } from '@/lib/workbench/agents/http';
import { stageRoutes, tokenBudget } from '@/lib/workbench/agents/stages';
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
      const stages = stageRoutes(definition);
      const loaded = await loadPublishedSkills(scope, definition.skills, definition.capabilities.includes('prepare_product_image'));
      return { preview: { model: stages[0].model, maxTurns: definition.maxTurns, stages, budget: tokenBudget(definition),
        capabilities: definition.capabilities, skills:definition.skills, loadedSkills:loaded.skills, modelConnections:definition.modelConnections,
        messages: executionMessages(definition, input, stages[0].stage,{},loaded.instructions) } };
    }
    return executeAgentRelease({ ...scope, agentId, version, instruction: input.instruction, context: input.context,
      operationId: input.operationId, signal: request.signal });
  });
}
