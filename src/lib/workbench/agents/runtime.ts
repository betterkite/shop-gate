import { loadPublishedSkills, loadSkillInstructions } from '@/lib/workbench/library/skill-loading/runtime';
import { workspaceContextManager } from '@/lib/workbench/model-defaults/context';
import { makeBoundProvider } from '@/lib/workbench/model-connections/runtime';
import { prepareVisionRequest } from '@/lib/workbench/chat/vision';
import { imageInputMode } from './vision-input';
import { makeChatDocumentTool } from '@/lib/workbench/chat/document-tool';
import { clarificationTool, stageProjection } from '@/lib/workbench/chat/events/projection';
import { cardSchema, maxRounds, type ChatEvent } from '@/lib/workbench/chat/events/contracts';
import { PiAgentRunEngine } from '@/lib/agent/pi/run-engine';
import type { PiAgentModelRequest, PiAgentRunResult } from '@/lib/agent/types';
import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { createQuotaService } from '@/lib/quota/service';
import { AgentStudioError, identifier, limits, scopedInput, stageLabels, versionNumber, type AgentDefinition } from './contracts';
import { prisma } from '@/lib/db/client';
import { reserveTurnCharge, settleTurnCharge } from './turn-cost';
import { minOutputTokens } from './catalog';
import { AgentBudgetError, AgentMeter } from './meter';
import { configuredProvider, executionMessages, scopedTools } from './model';
import {
  finishOrReplay, recordObservedUsage, reservationKey, stageOutcome, startOperation, type ExecutionInput,
} from './operations';
import { resolveAgentRelease } from './registry';
import { toolTrace, type AgentTrace } from './trace';
import { prepareStage, type Attempt } from './routing';
import { stageRoutes, tokenBudget } from './stages';

export { resolveAgentRelease };
export type { ExecutionInput };

const modelFailure = '模型运行失败或未提供用量，请检查服务状态。';

function answer(result: PiAgentRunResult) {
  const last = result.messages.at(-1);
  const text = last?.role === 'assistant' && !last.toolCalls?.length && last.content?.trim();
  // PI's stop hook can report MAX_TURNS after the last allowed turn returned a complete answer.
  if (text && text.length <= limits.output && text.isWellFormed() && !text.includes('\0') &&
    (result.status === 'completed' || (result.status === 'max_turns' && result.error?.code === 'MAX_TURNS'))) return text;
  if (result.status === 'max_turns' || result.status === 'max_tokens') throw new AgentBudgetError();
  if (result.status === 'timeout' || result.status === 'cancelled') throw new AgentStudioError(502, '运行已超时或取消。');
  throw new AgentStudioError(502, modelFailure);
}

async function runStages(input: ExecutionInput, id: string, definition: AgentDefinition,
  stages: ReturnType<typeof prepareStage>[], meter: AgentMeter, signal: AbortSignal) {
  const previous: { plan?: string; answer?: string } = {};
  const quota = createQuotaService();
  const { workspaceId, actorId, operationId, agentId, version } = input;
  const scope = { workspaceId, actorId, operationId, agentId, version };
  let skills = '';
  if (input.skillTrial) {
    skills = await loadSkillInstructions(scope, definition.skills, input.skillTrial);
  } else {
    const productImages = definition.capabilities.includes('prepare_product_image');
    const loaded = await loadPublishedSkills(scope, definition.skills, productImages);
    await input.chat?.emit({ type: 'skills_loaded', skills: loaded.skills });
    skills = loaded.instructions;
  }
  for (const [index, prepared] of stages.entries()) {
    signal.throwIfAborted();
    const { stage, model, maxTurns } = prepared.route;
    const minimum = minOutputTokens(model, prepared.route.fallback);
    const laterMinimum = stages.slice(index + 1).reduce((sum, item) => sum + minOutputTokens(item.route.model, item.route.fallback), 0);
    const maxTokens = Math.min(prepared.route.maxOutputTokens ?? limits.outputTokens,
      meter.stageOutputLimit(stages.length - index, minimum, laterMinimum));
    let turn = 0;
    let budgetExceeded = false;
    let captureFailure: AgentStudioError | undefined;
    const chat = input.chat;
    const record = input.recordTrace && (async (event: AgentTrace) => {
      try { await input.recordTrace!(event); }
      catch (error) {
        captureFailure = new AgentStudioError(502, '节点子会话回执保存失败。');
        captureFailure.cause = error;
        throw captureFailure;
      }
    });
    const emit = chat && (async (event: ChatEvent) => {
      try { await chat.emit(event); }
      catch (error) {
        captureFailure = new AgentStudioError(502, error instanceof WorkbenchProblem ? error.message : '私有对话事件未能持久保存。');
        throw captureFailure;
      }
    });
    const projection = emit && stageProjection(stage, input.workspaceId, emit);
    const capped = definition.budget?.maxCostCents !== undefined;
    let costFailure: WorkbenchProblem | undefined;
    let attemptOutputLimit = 0;
    let lastUsage: string | undefined;
    const vision = stage === 'execution' && !input.skillTrial && chat?.visionClaim && input.chatTurnId
      ? { workspaceId, actorId, turnId:input.chatTurnId, claimId:chat.visionClaim } : undefined;
    const provider = prepared.withHooks({
      ...(vision && { prepareRequest: (request: PiAgentModelRequest, attempt: Attempt) => prepareVisionRequest(vision, request, attempt, capped) }),
      async beforeAttempt(request, attempt, inputBytes, costInputBytes) {
        await recheckWorkbenchActor(input.workspaceId, input.actorId, 'run');
        if (input.skillTrial) await recheckWorkbenchActor(input.workspaceId, input.actorId, 'edit');
        const hold = await quota.renew({ reservationIdempotencyKey: reservationKey(id), reservationTtlSeconds: 180 });
        const remaining = hold.expiresAt.getTime() - Date.now();
        if (remaining <= 0) throw new Error('Token reservation expired');
        if (attempt.attempt === 1) turn++;
        try {
          if ((request.maxTokens ?? 0) < minOutputTokens(attempt.model)) throw new AgentBudgetError();
          let bytes = inputBytes;
          if (capped) {
            const format = attempt.publicSnapshot?.protocol ?? attempt.provider;
            if (!['openai-responses', 'chat-completions', 'openai', 'deepseek'].includes(format)
              || attempt.model.startsWith('anthropic-messages:') || (bytes === undefined && !costInputBytes)) {
              throw new WorkbenchProblem(422, '该模型服务不支持限额运行。');
            }
            attemptOutputLimit = request.maxTokens!;
            bytes ??= costInputBytes!();
            if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new WorkbenchProblem(422, '无法确定本次输入费用上界。');
          }
          meter.begin(request, stage, turn, attempt, bytes);
          if (capped) await prisma.$transaction(tx => reserveTurnCharge(tx, id, [stage, turn, attempt.attempt].join(':'),
            { model: attempt.model, inputs: meter.budget.inputTokens, outputs: request.maxTokens! }));
        }
        catch (error) {
          if (error instanceof WorkbenchProblem) costFailure = error;
          budgetExceeded = error instanceof AgentBudgetError;
          throw error;
        }
        await record?.({ kind: 'model', stage, turn, name: attempt.model, attempt: attempt.attempt });
        lastUsage = undefined;
        await emit?.({ type:'model',stage,turn,model:attempt.model,attempt:attempt.attempt,connection:attempt.publicSnapshot,imageInput:imageInputMode(request) });
        return AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
      },
      async afterAttempt(usage, attempt) {
        if (!capped) return;
        const expected = attempt.publicSnapshot?.wireModel ?? attempt.model.replace(/^openai-responses:/, '');
        if (!attempt.reportedModel || (attempt.reportedModel !== expected && attempt.reportedModel !== attempt.model)) {
          costFailure = new WorkbenchProblem(422, '模型回执与冻结报价不符，本轮保留预留。');
          throw costFailure;
        }
        if (usage.usageSource && usage.usageSource !== 'cache_estimated') return;
        const call = meter.calls.at(-1)!;
        if (usage.totalTokens !== usage.inputTokens + usage.outputTokens || usage.totalTokens !== call.totalTokens
          || usage.inputTokens !== call.inputTokens || usage.outputTokens !== call.outputTokens
          || usage.inputTokens > meter.budget.inputTokens || usage.outputTokens > attemptOutputLimit) {
          costFailure = new WorkbenchProblem(422, '用量回执与预留上界不符，本轮保留预留。');
          throw costFailure;
        }
        await prisma.$transaction(tx => settleTurnCharge(tx, id, [stage, turn, attempt.attempt].join(':'),
          { model: attempt.model, inputs: usage.inputTokens, outputs: usage.outputTokens, hits: usage.usageSource ? undefined : usage.cachedInputTokens }));
      },
      async observeUsage(usage, attempt) {
        meter.observe(usage, attempt.reportedModel);
        await recordObservedUsage(id, meter.total, meter.calls);
        if (emit) {
          const call = meter.calls[meter.calls.length - 1];
          const event: ChatEvent = { type:'usage',stage,turn,model:call.model,reportedModel:call.reportedModel,
            tokens:call.totalTokens,inputTokens:call.inputTokens,outputTokens:call.outputTokens,cachedInputTokens:call.cachedInputTokens };
          const measured = JSON.stringify(event);
          if (measured !== lastUsage) { await emit(event); lastUsage = measured; }
        }
        if (meter.inputTokens > meter.budget.inputTokens || meter.outputTokens > meter.budget.outputTokens) {
          budgetExceeded = true;
          throw new AgentBudgetError();
        }
      },
    });
    const toolDefinition = input.skillTrial ? { ...definition, capabilities: definition.capabilities.filter(
      name => name === 'search_context' || name === 'context_stats') } : definition;
    const tools = stage === 'execution' ? scopedTools(toolDefinition, input.context, input.workspaceId, input.actorId, input.agentId, input.version, capped ? id : undefined) : [];
    if (stage === 'execution' && !input.skillTrial && chat?.attachmentClaim && input.chatTurnId) {
      tools.push(makeChatDocumentTool({ workspaceId, actorId, turnId: input.chatTurnId, claimId: chat.attachmentClaim }));
    }
    const allowCard = !input.skillTrial && stage === 'execution' && input.chat && input.chat.round < maxRounds && definition.capabilities.includes('request_clarification');
    if (allowCard) tools.push(clarificationTool());
    const engine = new PiAgentRunEngine({
      provider, model, maxTurns, maxTokens,
      tools, requireTerminalTool: false,
      contextManager: workspaceContextManager(definition.compression, meter.budget.inputTokens, maxTokens),
      maxRunInputTokens: meter.budget.inputTokens - meter.inputTokens,
      maxRunPreparedInputTokens: meter.budget.inputTokens,
      maxToolCallsPerTurn: 2, maxTotalToolCalls: 6, maxTextCharsPerTurn: limits.output,
      maxToolArgumentChars: allowCard || definition.capabilities.includes('prepare_product_image') ? limits.imageToolArgumentChars : 500, timeoutMs: limits.timeoutMs,
    });
    const messages = executionMessages(definition, input, stage, previous, skills);
    const result = await engine.run({
      runId: stages.length === 1 ? id : id + ':' + stage,
      messages, metadata: emit ? { privateChatStream: true,
        publicSummary: (text: string) => emit({ type:'thought',stage,turn,text }),
      } : undefined, temperature: prepared.route.temperature,
      reasoning: prepared.route.reasoningEffort ? { enabled: true, effort: prepared.route.reasoningEffort } : undefined, signal,
    }, record ? async event => {
      const trace = toolTrace(stage, event, tools);
      if (trace) await record(trace);
      await projection?.handle(event);
    } : projection?.handle);
    if (costFailure) throw costFailure;
    if (captureFailure) throw captureFailure;
    await projection?.flush();
    signal.throwIfAborted();
    if (budgetExceeded) throw new AgentBudgetError();
    if (allowCard && result.terminalToolCall?.name === 'request_clarification' && result.terminalResult?.ok) {
      return cardSchema.parse(result.terminalResult.data).question;
    }
    try {
      const text = answer(result);
      if (stage === 'planning') previous.plan = text;
      else previous.answer = text;
    } catch (error) {
      if (error instanceof AgentStudioError) throw new AgentStudioError(502, stageLabels[stage] + '阶段：' + error.message);
      throw error;
    }
  }
  return previous.answer!;
}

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
    const { definition } = await resolveAgentRelease(input.workspaceId, input.agentId, input.version);
    if (definition.budget?.maxCostCents !== undefined && (definition.readConnections?.length ||
      definition.capabilities.some(name => !['search_context', 'context_stats', 'request_clarification', 'prepare_product_image'].includes(name)))) {
      throw new WorkbenchProblem(422, '此版本包含不支持限额运行的工具，请移除外部检索或读取连接。');
    }
    const meter = new AgentMeter(tokenBudget(definition));
    let stages: ReturnType<typeof prepareStage>[] = [];
    const op = await startOperation(input, () => {
      stages = stageRoutes(definition).map(route => prepareStage(route, model => {
        if (definition.budget?.maxCostCents !== undefined && model.startsWith('anthropic-messages:')) {
          throw new AgentStudioError(422, 'Anthropic Messages 缺少缓存写入报价，该服务不支持限额运行。');
        }
        const pin = definition.modelConnections?.find(item => item.model === model);
        return pin ? makeBoundProvider({ workspaceId: input.workspaceId, actorId: input.actorId }, model, pin) : getProvider(model);
      }));
    }, meter.budget);
    if (!op.fresh) return finishOrReplay(op.id);

    let text: string | null = null;
    let failure: string | null = null;
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(limits.timeoutMs)]);
    try {
      text = await runStages(input, op.id, definition, stages, meter, signal);
    } catch (error) {
      failure = signal.aborted ? '运行已超时或取消。' :
        error instanceof AgentStudioError || error instanceof AgentBudgetError || error instanceof WorkbenchProblem ? error.message : modelFailure;
    }
    await stageOutcome(op.id, text, failure, meter.total, meter.calls);
    return finishOrReplay(op.id);
  };
}

export const executeAgentRelease = createAgentExecutor(configuredProvider);
