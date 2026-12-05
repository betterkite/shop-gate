import { describe, expect, it, vi } from 'vitest';
import type { PiAgentEvent } from '@/lib/agent/types';
import { cardSchema, decision, type ChatEvent } from './contracts';
import { stageProjection, toolSources } from './projection';

const base = { runId: 'fixture', eventId: 'event', sequence: 1, timestamp: 0, turn: 1 };
const planId = '9d1e8587-caba-4782-8430-f746bf014a8d';

describe('private event projections', () => {
  it('preserves split Unicode across deltas and keeps arguments and assistant internals out of the replay', async () => {
    const saved: ChatEvent[] = [];
    const projection = stageProjection('planning', 'team', async (e) => {
      saved.push(e);
    });
    await projection.handle({ ...base, type: 'text_delta', delta: '步骤\uD83D' });
    await projection.handle({ ...base, type: 'text_delta', delta: '\uDC33' });
    await projection.handle({
      ...base,
      type: 'tool_call_delta',
      index: 0,
      argumentsDelta: 'PRIVATE_ARGUMENTS',
    });
    await projection.flush();
    expect(saved).toEqual([{ type: 'thought', stage: 'planning', turn: 1, text: '步骤🐳' }]);
  });
  it('retains only public counters for context compaction', async () => {
    const sink = vi.fn(async (_: ChatEvent) => {});
    const projection = stageProjection('execution', 'team', sink);
    const counts = {
      originalInputTokens: 1400,
      preparedInputTokens: 760,
      inputBudgetTokens: 900,
      removedReasoningMessages: 0,
      summarizedToolResults: 2,
      droppedGroups: 1,
    };
    const extras: Record<string, unknown> = {
      prompt: 'PRIVATE_INPUT',
      contextCapsule: { sha256: 'PRIVATE_HASH' },
    };
    await projection.handle({ ...base, type: 'context_compacted', ...counts, ...extras });
    expect(sink.mock.calls).toEqual([
      [{ type: 'context_compacted', stage: 'execution', turn: 1, ...counts }],
    ]);
  });
  it('records the authorized image route and reconstructs links from host tool output', () => {
    expect(
      toolSources(
        'prepare_product_image',
        { planId, confirmationUrl: 'https://example.invalid/untrusted' },
        'team',
      )[0].href,
    ).toBe('/workbench/images?workspace_id=team&plan_id=' + planId);
    expect(
      toolSources(
        'search_web',
        {
          sources: [
            { title: '非法', url: 'javascript:alert(1)' },
            { title: '来源', url: 'https://example.invalid/a', excerpt: '公开资料' },
          ],
        },
        'team',
      ),
    ).toEqual([
      {
        title: '来源',
        reference: 'https://example.invalid/a',
        href: 'https://example.invalid/a',
        excerpt: '公开资料',
        digestOf: 'excerpt',
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    ]);
    const wiki = {
      title: '原文',
      reference: 'wiki:b:n',
      url: 'https://example.invalid/wiki',
      contentSha256: 'a'.repeat(64),
      text: '章节',
    };
    expect(toolSources('search_library', { hits: [wiki] }, 'team')[0]).toMatchObject({
      href: wiki.url,
      sha256: wiki.contentSha256,
      digestOf: 'content',
    });
    expect(toolSources('context_stats', { sources: [wiki] }, 'team')).toEqual([]);
  });
  it('allows up to three bounded structured fields and emits a card only after successful execution', async () => {
    const card = { question: '哪家店铺？', fields: [{ label: '站点', options: ['英国', '德国'] }] };
    expect(
      cardSchema.safeParse({ ...card, fields: [{ label: '站点', options: ['英国', '英国'] }] }).success,
    ).toBe(false);
    expect(decision.safeParse({ action: 'reply', cardId: '1', values: ['a'.repeat(401)] }).success).toBe(
      false,
    );
    const sink = vi.fn(async (_: ChatEvent) => {});
    const projection = stageProjection('execution', 'team', sink);
    const event: PiAgentEvent = {
      ...base,
      type: 'tool_completed',
      toolCall: { id: 'call', name: 'request_clarification', arguments: '{}' },
      operationId: 'fixture',
      effect: 'pure',
      idempotency: 'intrinsic',
      result: { ok: true, data: card },
      terminal: true,
      durationMs: 1,
    };
    await projection.handle(event);
    expect(sink).toHaveBeenCalledWith({ type: 'clarification', card });
  });
});
