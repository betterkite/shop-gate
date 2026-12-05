import { describe, expect, it, vi } from 'vitest';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { definitionSchema, limits, scopedInput, type AgentDefinition } from './contracts';
import { executionMessages, scopedTools } from './model';
import type { PiAgentToolContext } from '@/lib/agent/types';

const search = vi.hoisted(() => vi.fn(async () => [{ id: 'note-1', version: 2, title: '补货周期', text: '三天' }]));
vi.mock('@/lib/workbench/library/runtime', () => ({ searchLibrary: search }));
const definition: AgentDefinition = { name: '补货助手', purpose: '检查范围', prompt: '标注来源',
  model: PI_AGENT_DEFAULT_MODEL, maxTurns: 2, capabilities: [] };
const toolContext = { signal: new AbortController().signal } as PiAgentToolContext;

describe('agent release boundaries', () => {
  it('accepts only known models, tools, budgets and bounded input', () => {
    expect(definitionSchema.parse(definition)).toEqual(definition);
    for (const patch of [{ model: 'https://other.invalid' }, { capabilities: ['bash'] },
      { capabilities: ['search_library', 'search_library'] }, { maxTurns: 5 }, { temperature: 1 }]) {
      expect(definitionSchema.safeParse({ ...definition, ...patch }).success).toBe(false);
    }
    expect(scopedInput.safeParse({ instruction: '读材料', context: 'x'.repeat(limits.context + 1) }).success).toBe(false);
    expect(scopedInput.safeParse({ instruction: ' ', context: '' }).success).toBe(false);
  });
  it('keeps user data in the user message and registers only released capabilities', async () => {
    const input = { instruction: '请核对', context: 'abc\n补货周期为三天' };
    const messages = executionMessages(definition, input);
    expect(messages.map(message => message.role)).toEqual(['system', 'user']);
    expect(messages[0].content).not.toContain(input.context);
    expect(JSON.parse(messages[1].content!)).toEqual({ 指令: input.instruction, 本次材料: input.context });
    expect(scopedTools(definition, input.context, 'team')).toEqual([]);
    const [find, stats, library] = scopedTools({ ...definition, capabilities: ['search_context', 'context_stats', 'search_library'] }, input.context, 'team');
    expect(await find.execute({ keyword: '周期' }, toolContext)).toMatchObject({ data: { hits: [{ line: 2, excerpt: '补货周期为三天' }] } });
    expect(await stats.execute({}, toolContext)).toMatchObject({ data: { lines: 2 } });
    expect(await library.execute({ query: '周期' }, toolContext)).toMatchObject({ data: { hits: [{ id: 'note-1', version: 2 }] } });
    expect(search).toHaveBeenCalledWith('team', '周期', 5);
    await expect(library.execute({ query: '周期', workspaceId: 'other' }, toolContext)).rejects.toThrow();
    expect(search).toHaveBeenCalledTimes(1);
  });
});
