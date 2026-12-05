import { describe, expect, it } from 'vitest';
import { DEEPSEEK_MODEL_ID, LOCAL_QWEN_MODEL_ID } from '@/lib/constants/models';
import { configurationSnapshot, copyName, importDefinition } from './configuration';
import { definitionSchema, limits, type AgentDefinition } from './contracts';
import { AgentMeter } from './meter';
import { stageRoutes } from './stages';

const old: AgentDefinition = {
  name: '核对',
  purpose: '列出证据',
  prompt: '注明材料来源',
  model: LOCAL_QWEN_MODEL_ID,
  capabilities: ['search_context'],
  maxTurns: 2,
};
const configured: AgentDefinition = {
  ...old,
  maxTurns: 4,
  capabilities: ['search_web', 'prepare_product_image', 'marketplace_report'],
  stages: {
    planning: { model: DEEPSEEK_MODEL_ID, reasoningEffort: 'low' },
    execution: { fallback: DEEPSEEK_MODEL_ID, retries: 2, temperature: 0, maxOutputTokens: 120 },
    acceptance: { model: LOCAL_QWEN_MODEL_ID, retries: 1 },
  },
  budget: { inputTokens: 4800, outputTokens: 800 },
};

describe('assistant snapshots', () => {
  it('keeps old releases executable and round trips stage, tool and budget settings without workspace identity', () => {
    expect(importDefinition(old)).toEqual(old);
    expect(stageRoutes(old)).toEqual([{ stage: 'execution', model: old.model, retries: 0, maxTurns: 2 }]);
    const exported = configurationSnapshot(configured);
    expect(importDefinition(JSON.parse(JSON.stringify(exported)))).toEqual(configured);
    expect(Object.keys(exported).sort()).toEqual(['definition', 'format', 'schemaVersion']);
    expect(stageRoutes(configured).map((route) => [route.stage, route.maxTurns, route.retries])).toEqual([
      ['planning', 1, 0],
      ['execution', 2, 2],
      ['acceptance', 1, 1],
    ]);
    expect(() => importDefinition({ ...exported, schemaVersion: 2 })).toThrow();
    expect(() => importDefinition({ ...exported, workspaceId: 'foreign' })).toThrow();
    expect(copyName('🐳'.repeat(40)).isWellFormed()).toBe(true);
    expect(copyName('🐳'.repeat(40)).length).toBeLessThanOrEqual(limits.name);
  });

  it('round trips pinned skills, scoped model connections and private chat permissions', () => {
    const definition: AgentDefinition = {
      ...configured,
      capabilities: ['request_clarification'],
      skills: [{ id: 'skill-inventory', version: 2, digest: 'a'.repeat(64) }],
      modelConnections: [
        { id: '9d1e8587-caba-4782-8430-f746bf014a8d', revision: 3, model: configured.model },
      ],
    };
    expect(importDefinition(configurationSnapshot(definition))).toEqual(definition);
    expect(importDefinition(old)).not.toHaveProperty('skills');
    expect(
      definitionSchema.safeParse({ ...definition, skillTrial: { runId: 'client', ordinal: 1 } }).success,
    ).toBe(false);
  });

  it('validates the complete configuration before publication or transfer', () => {
    for (const patch of [
      { maxTurns: 2 },
      { budget: { inputTokens: 100, outputTokens: 2 } },
      { stages: { acceptance: { model: 'unknown' } } },
      { stages: { execution: { fallback: old.model } } },
      { stages: { planning: { model: old.model, retries: 3 } } },
      { stages: { execution: { reasoningEffort: 'medium' } } },
      { model: 'openai-responses:fixture', stages: { execution: { maxOutputTokens: 15 } } },
      {
        model: 'anthropic-messages:fixture',
        stages: { execution: { reasoningEffort: 'medium', temperature: 0.7 } },
      },
      { stages: { execution: { baseUrl: 'https://other.invalid' } } },
      { capabilities: ['search_web', 'search_web'] },
    ])
      expect(definitionSchema.safeParse({ ...configured, ...patch }).success).toBe(false);
  });

  it('retains measured cache zero but omits synthetic cache misses from billing metadata', () => {
    const meter = new AgentMeter({ inputTokens: 1000, outputTokens: 100 });
    const request = { model: old.model, messages: [], maxTokens: 10 };
    const attempt = { model: old.model, provider: 'openai', attempt: 1 };
    const usage = {
      inputTokens: 7,
      outputTokens: 1,
      totalTokens: 8,
      cachedInputTokens: 0,
      cacheMissInputTokens: 7,
    };
    meter.begin(request, 'execution', 1, attempt);
    meter.observe({ ...usage, usageSource: 'cache_estimated' });
    expect(meter.calls[0]).not.toHaveProperty('cachedInputTokens');
    meter.begin(request, 'execution', 2, attempt);
    meter.observe(usage);
    expect(meter.calls[1]).toHaveProperty('cachedInputTokens', 0);
  });

  it('shares input and output caps across stages and counts cumulative usage frames once per attempt', () => {
    const model = old.model;
    const request = { messages: [], tools: [], model, maxTokens: 5 };
    const attempt = { model, provider: 'offline', attempt: 1 };
    const meter = new AgentMeter({ inputTokens: 70, outputTokens: 10 });
    expect(meter.stageOutputLimit(2)).toBe(5);
    meter.begin(request, 'planning', 1, attempt);
    const report = { inputTokens: 5, outputTokens: 3, totalTokens: 8 };
    meter.observe(report);
    meter.observe(report);
    expect(meter.total).toBe(8n);
    expect(meter.stageOutputLimit(1)).toBe(7);
    expect(() => meter.begin({ ...request, maxTokens: 8 }, 'execution', 1, attempt)).toThrow(/上限/);
    meter.begin(request, 'execution', 1, attempt);
    meter.observe(report);
    expect(meter.total).toBe(16n);
    expect(() => meter.begin({ ...request, maxTokens: 1 }, 'execution', 2, attempt)).toThrow(/上限/);
  });
});
