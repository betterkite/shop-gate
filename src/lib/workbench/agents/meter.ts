import type { PiAgentModelRequest, PiAgentTokenUsage } from '@/lib/agent/types';
import type { AgentStage } from './contracts';
import type { Attempt } from './routing';

export type TokenBudget = { inputTokens: number; outputTokens: number; maxCostCents?: number };
export type ModelUsage = Attempt & {
  stage: AgentStage;
  turn: number;
  usageReported: boolean;
  cacheWriteInputTokens?: number;
} & PiAgentTokenUsage;
export class AgentBudgetError extends Error {
  constructor() {
    super('运行已达轮次或令牌上限，未获得完整答复。');
  }
}

// One meter covers every stage, tool turn and transport retry of the same operation.
export class AgentMeter {
  private prepared = 0;
  private current?: ModelUsage;
  readonly calls: ModelUsage[] = [];
  constructor(readonly budget: TokenBudget) {}

  get inputTokens() {
    return this.calls.reduce((sum, call) => sum + call.inputTokens, 0);
  }
  get outputTokens() {
    return this.calls.reduce((sum, call) => sum + call.outputTokens, 0);
  }
  get total() {
    return this.calls.reduce((sum, call) => sum + BigInt(call.totalTokens), 0n);
  }

  begin(request: PiAgentModelRequest, stage: AgentStage, turn: number, attempt: Attempt, wireBytes?: number) {
    const bytes =
      wireBytes ??
      Buffer.byteLength(JSON.stringify({ messages: request.messages, tools: request.tools ?? [] }), 'utf8');
    // Compare both observed usage and the PI engine's conservative UTF-8 input estimate.
    if (
      Math.max(this.prepared, this.inputTokens) + bytes > this.budget.inputTokens ||
      this.outputTokens + (request.maxTokens ?? this.budget.outputTokens) > this.budget.outputTokens
    )
      throw new AgentBudgetError();
    this.prepared += bytes;
    this.current = {
      ...attempt,
      stage,
      turn,
      usageReported: false,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };
    this.calls.push(this.current);
  }

  observe(usage: PiAgentTokenUsage, reportedModel?: string) {
    if (!this.current) throw new Error('Usage without a model attempt');
    if (reportedModel) this.current.reportedModel = reportedModel;
    this.current.usageReported = true;
    // A stream may report the same cumulative usage more than once.
    if (usage.totalTokens < this.current.totalTokens) return;
    const sameInput = this.current.inputTokens === usage.inputTokens;
    const previousHit = sameInput ? this.current.cachedInputTokens : undefined;
    const previousMiss = sameInput ? this.current.cacheMissInputTokens : undefined;
    Object.assign(this.current, usage);
    // PI supplies a synthetic zero cache hit to its engine when the wire has no cache telemetry.
    // Billing distinguishes a genuine zero from an unknown hit count.
    if (usage.usageSource || usage.cachedInputTokens === undefined) {
      if (previousHit !== undefined) this.current.cachedInputTokens = previousHit;
      else delete this.current.cachedInputTokens;
      if (previousMiss !== undefined) this.current.cacheMissInputTokens = previousMiss;
      else delete this.current.cacheMissInputTokens;
    }
    if (!usage.usageSource) delete this.current.usageSource;
  }

  stageOutputLimit(remainingStages: number, minimum = 1, laterMinimum = remainingStages - 1) {
    const remaining = this.budget.outputTokens - this.outputTokens;
    if (remaining < minimum + laterMinimum || this.inputTokens >= this.budget.inputTokens)
      throw new AgentBudgetError();
    return Math.min(remaining - laterMinimum, Math.max(minimum, Math.floor(remaining / remainingStages)));
  }
}
