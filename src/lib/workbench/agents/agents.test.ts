import { describe, expect, it, vi } from 'vitest';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { definitionSchema, limits, scopedInput, type AgentDefinition } from './contracts';
import { executionMessages, scopedTools } from './model';
import type { PiAgentToolContext } from '@/lib/agent/types';

const search = vi.hoisted(() => vi.fn(async () => [{ id: 'note-1', version: 2, title: '补货周期', text: '三天' }]));
vi.mock('@/lib/workbench/library/runtime', () => ({ searchLibrary: search }));
const knowledgeSearch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/workbench/knowledge-sync/runtime', () => ({ searchAgentKnowledge: knowledgeSearch }));
const imagePlan = vi.hoisted(() => vi.fn(() => ({ name: 'prepare_product_image' })));
vi.mock('@/lib/workbench/images/tool', () => ({ makeImagePlanTool: imagePlan }));
const marketplace = vi.hoisted(() => vi.fn(() => ({ name: 'marketplace_report' })));
vi.mock('@/lib/workbench/marketplace/tool', () => ({ makeMarketplaceTool: marketplace }));
const webTool = vi.hoisted(() => vi.fn(() => ({ name: 'search_web' })));
vi.mock('@/lib/workbench/research/tool', () => ({ makeWebResearchTool: webTool }));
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
  it('searches Wiki and reads the chosen reference using the same server-bound actor and agent', async () => {
    const ref = 'wiki:binding-1:page_2';
    const doc = { kind: 'wiki', reference: ref, title: '补货', text: '三天', url: 'https://wiki.example.invalid/doc' };
    knowledgeSearch.mockResolvedValueOnce([{ ...doc, text: '' }]).mockResolvedValueOnce([doc]);
    const [library] = scopedTools({ ...definition, capabilities: ['search_library'] }, '', 'team', 'actor', 'agent', 3);
    expect(await library.execute({ query: '补货' }, toolContext)).toMatchObject({ data: { hits: [{ reference: ref }] } });
    expect(await library.execute({ query: ref }, toolContext)).toMatchObject({ data: { hits: [doc] } });
    for (const [i, query] of ['补货', ref].entries())
      expect(knowledgeSearch).toHaveBeenNthCalledWith(i + 1, { workspaceId: 'team', actorId: 'actor', agentId: 'agent', releaseVersion: 3 }, query, 5);
    await expect(library.execute({ query: ref, agentId: 'other' }, toolContext)).rejects.toThrow();
    expect(search).not.toHaveBeenCalled();
  });

  it('binds marketplace reporting to the selected Temu capability and never enriches legacy releases', async () => {
    const { agentTemplate, temuOperations } = await import('./templates');
    expect(agentTemplate('temu-operations')).toBe(temuOperations);
    expect(definitionSchema.parse(agentTemplate('temu-product-images')).capabilities).toEqual(['prepare_product_image']);
    expect(agentTemplate('unknown')).toBeUndefined();
    expect(definitionSchema.parse(temuOperations).capabilities).toEqual(['marketplace_report']);
    expect(scopedTools(temuOperations, '', 'team')).toEqual([]);
    expect(scopedTools(definition, '', 'team', 'actor')).toEqual([]);
    expect(marketplace).not.toHaveBeenCalled();
    expect(scopedTools(temuOperations, '', 'team', 'actor')).toEqual([{ name: 'marketplace_report' }]);
    expect(marketplace).toHaveBeenCalledWith('team', 'actor');
  });

  it('offers image quoting to the bound actor only when explicitly released', () => {
    const enabled: AgentDefinition = { ...definition, capabilities: ['prepare_product_image'] };
    expect(scopedTools(enabled, '', 'team')).toEqual([]);
    expect(scopedTools(definition, '', 'team', 'member')).toEqual([]);
    expect(imagePlan).not.toHaveBeenCalled();
    expect(scopedTools(enabled, '', 'team', 'member')).toEqual([{ name: 'prepare_product_image' }]);
    expect(imagePlan).toHaveBeenCalledWith('team', 'member');
  });

  it('constructs the web tool only for an enabled capability and a server-bound actor', () => {
    const enabled: AgentDefinition = { ...definition, capabilities: ['search_web'] };
    expect(scopedTools(enabled, '', 'team')).toEqual([]);
    expect(scopedTools(definition, '', 'team', 'member')).toEqual([]);
    expect(webTool).not.toHaveBeenCalled();
    expect(scopedTools(enabled, '', 'team', 'member')).toEqual([{ name: 'search_web' }]);
    expect(webTool).toHaveBeenCalledWith('team', 'member');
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
    expect(await library.execute({ query: '周期' }, toolContext)).toMatchObject({ data: { hits: [] } });
    await expect(library.execute({ query: '周期', workspaceId: 'other' }, toolContext)).rejects.toThrow();
    expect(search).not.toHaveBeenCalled();
  });
});
