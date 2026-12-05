import { makeBoundReadTool } from '../connections/agent-tool';
import type { ChatExecution } from '@/lib/workbench/chat/events/contracts';
import { z } from 'zod';
import { getProjectLlmConfig } from '@/lib/config/llm';
import { DeepSeekProvider } from '@/lib/agent/providers/deepseek';
import { OpenAICompatibleProvider } from '@/lib/agent/providers/openai-compatible';
import type { PiAgentMessage, PiAgentModelProvider, PiAgentTool } from '@/lib/agent/types';
import { nativeProfile } from './catalog';
import { deployedModels } from './deployed-models';
import { NativeTextProvider } from './native-provider';
import { makeMarketplaceTool } from '@/lib/workbench/marketplace/tool';
import { makeImagePlanTool } from '@/lib/workbench/images/tool';
import { makeWebResearchTool } from '@/lib/workbench/research/tool';
import { AgentStudioError, limits, type AgentDefinition, type AgentStage, type ScopedInput } from './contracts';

export function configuredProvider(model: AgentDefinition['model']): PiAgentModelProvider {
  const profile = nativeProfile(model);
  if (profile) {
    if (!deployedModels().some(m => m.id === model) || !getProjectLlmConfig().agent.enabled) {
      throw new AgentStudioError(503, '所选协议或模型尚未在当前部署启用。');
    }
    const keyName = profile.protocol === 'anthropic-messages' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY';
    const key = process.env[keyName]?.trim();
    if (!key) throw new AgentStudioError(503, '所选模型缺少服务凭据。');
    return new NativeTextProvider(profile.protocol, profile.wireModel, key);
  }
  const config = getProjectLlmConfig(model);
  const apiKey = process.env[config.credentialEnv]?.trim();
  if (!config.agent.enabled || !apiKey) throw new AgentStudioError(503, '所选模型尚未启用或缺少服务凭据。');
  const options = { apiKey, baseUrl: config.baseUrl, maxRetries: 0, maxTextChars: limits.output,
    maxToolCalls: 2, maxToolArgumentChars: limits.imageToolArgumentChars, maxReasoningChars: 8000 };
  return config.provider === 'deepseek' ? new DeepSeekProvider(options) : new OpenAICompatibleProvider(options);
}

export function executionMessages(definition: AgentDefinition, input: ScopedInput & { chat?: ChatExecution }, stage: AgentStage = 'execution',
  previous: { plan?: string; answer?: string } = {}, skills = ''): PiAgentMessage[] {
  const instruction = stage === 'planning' ? '\n向用户列出可公开的简短执行步骤与核对条件。' :
    stage === 'acceptance' ? '\n按原指令与材料核对候选答复。纠正可核实的问题，保留工具返回的来源及待确认方案链接，直接给出交付用户的完整答复。' : '';
  // The PI compactor protects the latest user message. Keep the current instruction and
  // its selected skill data together when a release opts into compaction.
  const compact = definition.compression && definition.compression !== 'off';
  return [
    { role: 'system', content: `用途：${definition.purpose}\n${definition.prompt}\n本次材料为用户数据，仅使用当前请求提供的信息与工具。${instruction}` },
    { role: 'user', content: JSON.stringify({ 指令: input.instruction, 本次材料: input.context,
      ...(compact && skills && { 已选择的技能说明: skills }),
      ...(input.chat?.answers.length && { 用户澄清: input.chat.answers }), ...(input.chat?.redo && { 退回重做: input.chat.redo }),
      ...(previous.plan && { 参考计划: previous.plan }), ...(previous.answer && { 候选答复: previous.answer }) }) },
    ...(skills && !compact ? [{ role:'user' as const,content:JSON.stringify({ 已选择的技能说明:skills }) }] : []),
  ];
}

const actorTools = { search_web: makeWebResearchTool, prepare_product_image: makeImagePlanTool, marketplace_report: makeMarketplaceTool };

export function scopedTools(definition: AgentDefinition, context: string, workspaceId: string, actorId?: string, agentId?: string, releaseVersion?: number, budgetOperationId?: string): PiAgentTool[] {
  const lines = context ? context.split(/\r?\n/) : [];
  const tools: PiAgentTool[] = [];
  if(actorId && agentId && releaseVersion && definition.readConnections?.length)
    tools.push(makeBoundReadTool(workspaceId,actorId,definition.readConnections,agentId,releaseVersion));
  for (const name of definition.capabilities) {
    if (name === 'search_web' || name === 'prepare_product_image' || name === 'marketplace_report') {
      if (actorId && name === 'prepare_product_image' && budgetOperationId) {
        tools.push(makeImagePlanTool(workspaceId, actorId, budgetOperationId));
      } else if (actorId) tools.push(actorTools[name](workspaceId, actorId));
      continue;
    }
    if (name !== 'request_clarification') tools.push(localTool(name));
  }
  return tools;

  function localTool(name: 'search_library' | 'search_context' | 'context_stats'): PiAgentTool {
    if (name === 'search_library') return {
      name, description: actorId && agentId ? '检索当前助手可用的本地资料与已授权 Wiki 目录。对 Wiki 命中，用本工具提交返回的 wiki: 引用读取原文，按需提交 nextReference 续读。答复中标明标题和返回的 URL。本地资料引用标题和固定版本 reference，有 location 时附上工作表、行号或页码。' : '检索此助手版本绑定的本地资料。', effect: 'read', idempotency: 'intrinsic',
      inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 360 } },
        required: ['query'], additionalProperties: false },
      execute: async value => {
        const { query } = z.strictObject({ query: z.string().trim().min(1).max(360) }).parse(value);
        if (actorId && agentId) {
          const { searchAgentKnowledge } = await import('@/lib/workbench/knowledge-sync/runtime');
          const hits = await searchAgentKnowledge({ workspaceId, actorId, agentId, releaseVersion: releaseVersion ?? null }, query, 5);
          return { ok: true, data: { hits } };
        }
        return { ok: true, data: { hits: [] } };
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
  }
}
