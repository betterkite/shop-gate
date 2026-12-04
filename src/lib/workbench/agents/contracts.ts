import { z } from 'zod';
import { PI_AGENT_MODEL_DEFINITIONS, type PiAgentModelId } from '@/lib/constants/models';

export const limits = {
  name: 80, purpose: 600, prompt: 4000, instruction: 4000, context: 8000,
  output: 8000, maxTurns: 4, outputTokens: 2048, inputTokens: 64_000, timeoutMs: 60_000,
} as const;
export const capabilityLabels = {
  search_library: '检索工作空间知识库',
  search_context: '检索本次材料',
  context_stats: '统计材料行数与字数',
} as const;
export type Capability = keyof typeof capabilityLabels;

const plainText = (max: number) => z.string().max(max).refine(value => !value.includes('\0') && value.isWellFormed());
const requiredText = (max: number) => plainText(max).refine(value => value.trim().length > 0);
export const versionNumber = z.number().int().positive().max(2_147_483_647);
export const identifier = z.string().regex(/^[A-Za-z0-9_.:-]{1,191}$/);
export const definitionSchema = z.strictObject({
  name: requiredText(limits.name),
  purpose: requiredText(limits.purpose),
  prompt: requiredText(limits.prompt),
  model: z.custom<PiAgentModelId>(id => PI_AGENT_MODEL_DEFINITIONS.some(model => model.id === id)),
  maxTurns: z.number().int().min(1).max(limits.maxTurns),
  capabilities: z.array(z.enum(['search_context', 'context_stats', 'search_library'])).max(3)
    .refine(items => new Set(items).size === items.length),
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
