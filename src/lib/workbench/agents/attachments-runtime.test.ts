import { describe, expect, it, vi } from 'vitest';
import type { PiAgentModelEvent, PiAgentModelRequest } from '@/lib/agent/types';
import { DEEPSEEK_MODEL_ID, LOCAL_QWEN_MODEL_ID } from '@/lib/constants/models';
import { AgentStudioError, type AgentDefinition } from './contracts';
import { createAgentExecutor, type ExecutionInput } from './runtime';
import { loadSkillInstructions } from '@/lib/workbench/library/skill-loading/runtime';
import { makeBoundProvider } from '@/lib/workbench/model-connections/runtime';
import { resolveAgentRelease } from './registry';
import { recheckWorkbenchActor } from '@/lib/workbench/access';
import { stageOutcome } from './operations';

vi.mock('@/lib/workbench/library/skill-loading/runtime', () => ({ loadSkillInstructions: vi.fn() }));
vi.mock('@/lib/workbench/model-connections/runtime', () => ({ makeBoundProvider: vi.fn() }));
vi.mock('./registry', () => ({ resolveAgentRelease: vi.fn() }));
vi.mock('@/lib/workbench/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/workbench/access')>()),
  recheckWorkbenchActor: vi.fn(),
}));
vi.mock('@/lib/quota/service', () => ({
  createQuotaService: () => ({ renew: async () => ({ expiresAt: new Date(Date.now() + 60_000) }) }),
}));
vi.mock('./operations', () => ({
  startOperation: async (_input: unknown, admit: () => void) => {
    admit();
    return { id: 'op', fresh: true };
  },
  recordObservedUsage: vi.fn(),
  reservationKey: () => 'hold',
  stageOutcome: vi.fn(),
  finishOrReplay: async () => ({ text: 'OK' }),
}));

describe('server-bound skills and connections', () => {
  it.each([0, 1])(
    'pins model and skill inputs, restricts tools and meters evaluation arm %i',
    async (ordinal) => {
      vi.clearAllMocks();
      const scope = { workspaceId: 'team', actorId: 'member' };
      const pin = { id: '9d1e8587-caba-4782-8430-f746bf014a8d', revision: 2, model: LOCAL_QWEN_MODEL_ID };
      const definition: AgentDefinition = {
        name: '核对',
        purpose: '检查订单',
        prompt: '固定版本',
        model: DEEPSEEK_MODEL_ID,
        maxTurns: 1,
        capabilities: ['search_web', 'context_stats', 'prepare_product_image', 'request_clarification'],
        stages: { execution: { fallback: pin.model } },
        skills: [{ id: 'skill-inventory', version: 1, digest: 'e'.repeat(64) }],
        modelConnections: [pin],
      };
      vi.mocked(resolveAgentRelease).mockResolvedValue({
        workspaceId: scope.workspaceId,
        agentId: 'agent',
        version: 1,
        draftRevision: 1,
        publishedAt: new Date(),
        definition,
      });
      vi.mocked(loadSkillInstructions).mockResolvedValue('候选技能内容');
      const requests: PiAgentModelRequest[] = [];
      const snapshot = {
        connectionId: pin.id,
        revision: pin.revision,
        protocol: 'chat-completions',
        service: 'fixture',
        wireModel: 'fixture-wire',
      };
      vi.mocked(makeBoundProvider).mockReturnValue({
        name: 'fixture',
        publicSnapshot: snapshot,
        async *complete(req): AsyncGenerator<PiAgentModelEvent> {
          requests.push(req);
          yield { type: 'response_start', model: 'model-reported', responseId: 'r' };
          yield { type: 'text_delta', delta: 'OK' };
          yield {
            type: 'usage',
            usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5, cachedInputTokens: 0 },
          };
          yield { type: 'finish', reason: 'stop' };
        },
      });
      const fallback = vi.fn(() => {
        throw new AgentStudioError(503, '部署模型未启用');
      });
      const input: ExecutionInput = {
        ...scope,
        agentId: 'agent',
        version: 1,
        operationId: 'evaluation:run:' + ordinal,
        instruction: '运行',
        context: '',
        skillTrial: { runId: 'run', ordinal },
        signal: new AbortController().signal,
      };
      await createAgentExecutor(fallback)(input);
      expect(fallback).toHaveBeenCalledWith(DEEPSEEK_MODEL_ID);
      expect(makeBoundProvider).toHaveBeenCalledWith(scope, pin.model, pin);
      expect(loadSkillInstructions).toHaveBeenCalledWith(
        { ...scope, operationId: input.operationId, agentId: 'agent', version: 1 },
        definition.skills,
        input.skillTrial,
      );
      expect(recheckWorkbenchActor).toHaveBeenCalledWith(scope.workspaceId, scope.actorId, 'edit');
      expect(requests[0].model).toBe(pin.model);
      expect(requests[0].tools?.map((tool) => tool.name)).toEqual(['context_stats']);
      expect(requests[0].messages.some((m) => m.role === 'user' && m.content.includes('候选技能内容'))).toBe(
        true,
      );
      expect(
        requests[0].messages.some((m) => m.role === 'system' && m.content.includes('候选技能内容')),
      ).toBe(false);
      expect(stageOutcome).toHaveBeenCalledWith('op', 'OK', null, 5n, [
        expect.objectContaining({
          model: pin.model,
          reportedModel: 'model-reported',
          publicSnapshot: snapshot,
          cachedInputTokens: 0,
          usageReported: true,
        }),
      ]);
    },
  );
});
