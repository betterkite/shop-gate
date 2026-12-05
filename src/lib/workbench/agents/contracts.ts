import { compression } from '@/lib/workbench/model-defaults/contracts';
import { documentBindingsSchema } from '@/lib/workbench/library/document-bindings/contracts';
import { skillPinsSchema } from '@/lib/workbench/library/skill-loading/contracts';
import { modelPinsSchema } from '@/lib/workbench/model-connections/contracts';
import { z } from 'zod';
import { minOutputTokens, modelOptions, nativeProfile, supportsReasoning, type WorkbenchModel } from './catalog';

export const limits = {
  name: 80, purpose: 600, prompt: 4000, instruction: 4000, context: 8000,
  output: 8000, maxTurns: 4, outputTokens: 2048, inputTokens: 64_000, timeoutMs: 60_000, imageToolArgumentChars: 2048,
} as const;
export const capabilityLabels = {
  request_clarification: '在私有对话中发起结构化澄清，填写后继续',
  prepare_product_image: '准备商品图方案（在工作室核价后确认生成）',
  marketplace_report: '只读查询本空间 Temu 店铺日报与数据来源',
  search_web: '检索网络资料（查询词将发送至授权服务）',
  search_library: '检索工作空间知识库和助手已授权的 Wiki',
  search_context: '检索本次材料',
  context_stats: '统计材料行数与字数',
} as const;
export type Capability = keyof typeof capabilityLabels;
const capabilities = Object.keys(capabilityLabels) as [Capability, ...Capability[]];

const plainText = (max: number) => z.string().max(max).refine(value => !value.includes('\0') && value.isWellFormed());
const requiredText = (max: number) => plainText(max).refine(value => value.trim().length > 0);
export const versionNumber = z.number().int().positive().max(2_147_483_647);
export const identifier = z.string().regex(/^[A-Za-z0-9_.:-]{1,191}$/);
const modelId = z.custom<WorkbenchModel>(id => modelOptions.some(model => model.id === id) || !!nativeProfile(id));
export const stageLabels = { planning: '规划', execution: '执行', acceptance: '验收' } as const;
export type AgentStage = keyof typeof stageLabels;
const retrySettings = z.strictObject({
  fallback: modelId.optional(),
  reasoningEffort: z.enum(['low', 'medium', 'high']).optional(),
  temperature: z.number().min(0).max(1).optional(),
  maxOutputTokens: z.number().int().min(1).max(limits.outputTokens).optional(),
  retries: z.number().int().min(0).max(2).optional(),
});
const stageModel = retrySettings.extend({ model: modelId });
export const definitionSchema = z.strictObject({
  documentBindings: documentBindingsSchema.optional(),
  skills: skillPinsSchema.optional(),
  readConnections: z.array(z.uuid()).max(8).refine(ids=>new Set(ids).size===ids.length).optional(),
  modelConnections: modelPinsSchema.optional(),
  name: requiredText(limits.name),
  purpose: requiredText(limits.purpose),
  prompt: requiredText(limits.prompt),
  model: modelId,
  compression: compression.optional(),
  stages: z.strictObject({
    planning: stageModel.optional(),
    execution: retrySettings.optional(),
    acceptance: stageModel.optional(),
  }).optional(),
  budget: z.strictObject({
    maxCostCents: z.number().int().min(0).max(1_000_000_000).optional(),
    inputTokens: z.number().int().min(1).max(limits.inputTokens),
    outputTokens: z.number().int().min(1).max(limits.outputTokens),
  }).optional(),
  maxTurns: z.number().int().min(1).max(limits.maxTurns),
  capabilities: z.array(z.enum(capabilities)).max(Object.keys(capabilityLabels).length)
    .refine(items => new Set(items).size === items.length),
}).superRefine((definition, ctx) => {
  const stages = definition.stages;
  const count = 1 + Number(Boolean(stages?.planning)) + Number(Boolean(stages?.acceptance));
  if (definition.maxTurns < count || (definition.budget && definition.budget.outputTokens < count)) {
    ctx.addIssue({ code: 'custom', message: '轮数和输出 Token 上限须能覆盖每个已启用阶段。' });
  }
  let minimumOutput = 0;
  for (const [primary, settings] of [
    [definition.model, stages?.execution],
    [stages?.planning?.model, stages?.planning],
    [stages?.acceptance?.model, stages?.acceptance],
  ] as const) {
    if (!primary) continue;
    const minimum = minOutputTokens(primary, settings?.fallback);
    minimumOutput += minimum;
    if (settings?.maxOutputTokens !== undefined && settings.maxOutputTokens < minimum) {
      ctx.addIssue({ code: 'custom', message: 'OpenAI Responses 阶段至少需要 16 个输出 Token。' });
    }
    if (settings?.reasoningEffort && (!supportsReasoning(primary) || (settings.fallback && !supportsReasoning(settings.fallback)) || settings.temperature !== undefined)) {
      ctx.addIssue({ code: 'custom', message: '显式思考设置要求主备协议均支持，并使用默认温度。' });
    }
    if (settings?.fallback && primary === settings.fallback) ctx.addIssue({ code: 'custom', message: '备用模型须与主模型不同。' });
  }
  if ((definition.budget?.outputTokens ?? limits.outputTokens) < minimumOutput) {
    ctx.addIssue({ code: 'custom', message: '总输出预算须覆盖各阶段协议的最低输出 Token 数。' });
  }
});
export const scopedInput = z.strictObject({
  instruction: requiredText(limits.instruction),
  context: plainText(limits.context),
});
export type AgentDefinition = z.infer<typeof definitionSchema>;
export type ScopedInput = z.infer<typeof scopedInput>;
export type AgentScope = { workspaceId: string; actorId: string };
export type AgentDraft = { id: string; definition: AgentDefinition; revision: number; latestVersion: number };
export type AgentRelease = {
  workspaceId: string; agentId: string; version: number; draftRevision: number;
  definition: AgentDefinition; publishedAt: Date;
};
export type ReleaseOption = { agentId: string; version: number; label: string; name: string };
export const pageSize = 30;

export class AgentStudioError extends Error {
  constructor(readonly status: number, message: string, readonly operationFinal = false) { super(message); }
}
export const releaseLabel = (name: string, version: number) => `${name} · v${version}`;
