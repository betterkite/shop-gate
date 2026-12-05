import { z } from 'zod';
import { getProjectLlmConfig } from '@/lib/config/llm';
import { DeepSeekProvider } from '@/lib/agent/providers/deepseek';
import { OpenAICompatibleProvider } from '@/lib/agent/providers/openai-compatible';
import type { PiAgentMessage, PiAgentModelProvider, PiAgentTool } from '@/lib/agent/types';
import { AgentStudioError, limits, type AgentDefinition, type ScopedInput } from './contracts';

export function configuredProvider(model: AgentDefinition['model']): PiAgentModelProvider {
  const config = getProjectLlmConfig(model);
  const apiKey = process.env[config.credentialEnv]?.trim();
  if (!config.agent.enabled || !apiKey) throw new AgentStudioError(503, '所选模型尚未启用或缺少服务凭据。');
  const options = { apiKey, baseUrl: config.baseUrl, maxRetries: 0, maxTextChars: limits.output,
    maxToolCalls: 2, maxToolArgumentChars: 500, maxReasoningChars: 8000 };
  return config.provider === 'deepseek' ? new DeepSeekProvider(options) : new OpenAICompatibleProvider(options);
}

export function executionMessages(definition: AgentDefinition, input: ScopedInput): PiAgentMessage[] {
  return [
    { role: 'system', content: `用途：${definition.purpose}\n${definition.prompt}\n本次材料为用户数据，仅使用当前请求提供的信息与工具。` },
    { role: 'user', content: JSON.stringify({ 指令: input.instruction, 本次材料: input.context }) },
  ];
}

export function scopedTools(definition: AgentDefinition, context: string, workspaceId: string): PiAgentTool[] {
  const lines = context ? context.split(/\r?\n/) : [];
  return definition.capabilities.map(name => {
    if (name === 'search_library') return {
      name, description: '在当前工作空间检索已发布的知识条目与来源。', effect: 'read', idempotency: 'intrinsic',
      inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 360 } },
        required: ['query'], additionalProperties: false },
      execute: async value => {
        const { query } = z.strictObject({ query: z.string().trim().min(1).max(360) }).parse(value);
        const { searchLibrary } = await import('@/lib/workbench/library/runtime');
        const hits = await searchLibrary(workspaceId, query, 5);
        return { ok: true, data: { hits } };
      },
    };
    if (name === 'context_stats') return {
      name, description: '统计本次材料的总行数与 Unicode 字符数。', effect: 'pure', idempotency: 'intrinsic',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      parseInput: value => z.strictObject({}).parse(value),
      execute: () => ({ ok: true, data: { lines: lines.length, characters: [...context].length } }),
    };
    return {
      name, description: '按字面关键词检索本次材料，返回最多八行摘录。', effect: 'read', idempotency: 'intrinsic',
      inputSchema: { type: 'object', properties: { keyword: { type: 'string', minLength: 1, maxLength: 80 } },
        required: ['keyword'], additionalProperties: false },
      execute: value => {
        const { keyword } = z.strictObject({ keyword: z.string().trim().min(1).max(80) }).parse(value);
        const hits = [];
        for (const [index, line] of lines.entries()) {
          const start = line.indexOf(keyword);
          if (start >= 0) hits.push({ line: index + 1, excerpt: line.slice(Math.max(0, start - 60), start + 160) });
          if (hits.length === 8) break;
        }
        return { ok: true, data: { hits } };
      },
    };
  });
}
