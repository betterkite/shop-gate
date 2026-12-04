import { PiAgentRunEngine } from '@/lib/agent/pi/run-engine';
import type { PiAgentModelProvider } from '@/lib/agent/types';
import { recheckWorkbenchActor } from '@/lib/workbench/access';
import { createQuotaService } from '@/lib/quota/service';
import { AgentStudioError, identifier, limits, scopedInput, versionNumber } from './contracts';
import { configuredProvider, executionMessages, scopedTools } from './model';
import {
  finishOrReplay, recordObservedUsage, reservationKey, stageOutcome, startOperation, type ExecutionInput,
} from './operations';
import { resolveAgentRelease } from './registry';

export { resolveAgentRelease };
export type { ExecutionInput };

export function createAgentExecutor(getProvider: typeof configuredProvider) {
  return async function execute(input: ExecutionInput): Promise<{ text: string }> {
    identifier.parse(input.workspaceId);
    identifier.parse(input.actorId);
    identifier.parse(input.agentId);
    identifier.parse(input.operationId);
    versionNumber.parse(input.version);
    scopedInput.parse({ instruction: input.instruction, context: input.context });
    await recheckWorkbenchActor(input.workspaceId, input.actorId, 'run');
    input.signal.throwIfAborted();
    const release = await resolveAgentRelease(input.workspaceId, input.agentId, input.version);
    let base!: PiAgentModelProvider;
    const op = await startOperation(input, () => { base = getProvider(release.definition.model); });
    if (!op.fresh) return finishOrReplay(op.id);

    let total = 0n;
    let text: string | null = null;
    let failure: string | null = '模型运行失败或未提供用量，请检查服务状态。';
    const provider: PiAgentModelProvider = {
      name: base.name,
      async *complete(request) {
        await recheckWorkbenchActor(input.workspaceId, input.actorId, 'run');
        const quota = createQuotaService();
        const hold = await quota.renew({ reservationIdempotencyKey: reservationKey(op.id), reservationTtlSeconds: 180 });
        const remaining = hold.expiresAt.getTime() - Date.now();
        if (remaining <= 0) throw new Error('Token reservation expired');
        const signals = [input.signal, AbortSignal.timeout(remaining)];
        if (request.signal) signals.push(request.signal);
        const signal = AbortSignal.any(signals);
        signal.throwIfAborted();
        const prior = total;
        let measured = false;
        for await (const event of base.complete({ ...request, signal })) {
          if (event.type === 'usage') {
            measured = true;
            total = prior + BigInt(event.usage.totalTokens);
            await recordObservedUsage(op.id, total);
          }
          yield event;
        }
        if (!measured) throw new Error('Provider omitted token usage');
      },
    };
    try {
      const definition = release.definition;
      const engine = new PiAgentRunEngine({ provider, model: definition.model,
        tools: scopedTools(definition, input.context, input.workspaceId), maxTurns: definition.maxTurns,
        maxTokens: limits.outputTokens, maxRunInputTokens: limits.inputTokens, maxRunPreparedInputTokens: limits.inputTokens,
        maxToolCallsPerTurn: 2, maxTotalToolCalls: 6, maxTextCharsPerTurn: limits.output,
        maxToolArgumentChars: 500, timeoutMs: limits.timeoutMs });
      const result = await engine.run({ runId: op.id, messages: executionMessages(definition, input), signal: input.signal });
      const last = result.messages.at(-1);
      // The PI stop hook also fires after a final text answer on the last allowed turn.
      const finalAnswer = last?.role === 'assistant' && !last.toolCalls?.length && last.content?.trim();
      if (finalAnswer && !input.signal.aborted && finalAnswer.length <= limits.output && finalAnswer.isWellFormed() && !finalAnswer.includes('\0') &&
          (result.status === 'completed' || (result.status === 'max_turns' && result.error?.code === 'MAX_TURNS'))) {
        text = finalAnswer;
        failure = null;
      } else if (result.status === 'max_turns' || result.status === 'max_tokens') {
        failure = '运行已达轮次或令牌上限，未获得完整答复。';
      } else if (result.status === 'timeout' || result.status === 'cancelled') {
        failure = '运行已超时或取消。';
      }
    } catch {
      // Provider errors may contain wire data. Persist only the bounded public failure.
    }
    await stageOutcome(op.id, text, failure, total);
    return finishOrReplay(op.id);
  };
}

export const executeAgentRelease = createAgentExecutor(configuredProvider);
