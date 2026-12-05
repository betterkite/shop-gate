import { describe, expect, it, vi } from 'vitest';
import type { PiAgentModelEvent } from '@/lib/agent/types';
import { NativeTextProvider } from './native-provider';
import type { NativeProtocol } from './catalog';

function transport(packets: unknown[]) {
  const bytes = new TextEncoder().encode(
    packets.map((p) => 'data: ' + JSON.stringify(p) + '\r\n\r\n').join(''),
  );
  return vi.fn<typeof fetch>(
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
            c.close();
          },
        }),
        { headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
      ),
  );
}
function model(protocol: NativeProtocol, packets: unknown[]) {
  const fetchImpl = transport(packets);
  const publicSummary = vi.fn();
  const provider = new NativeTextProvider(protocol, 'fixture', 'fixture-only', fetchImpl);
  const events = provider.complete({
    model: protocol + ':fixture',
    messages: [{ role: 'user', content: '核对' }],
    maxTokens: 64,
    reasoning: { enabled: true, effort: 'medium' },
    metadata: { privateChatStream: true, publicSummary },
  });
  return { events, publicSummary, fetchImpl };
}
async function collect(events: AsyncIterable<PiAgentModelEvent>) {
  const result: PiAgentModelEvent[] = [];
  for await (const e of events) result.push(e);
  return result;
}

const response = {
  id: 'resp-fixture',
  model: 'wire',
  status: 'completed',
  usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10, input_tokens_details: { cached_tokens: 0 } },
  output: [
    {
      type: 'reasoning',
      encrypted_content: 'PRIVATE',
      summary: [{ type: 'summary_text', text: '检查库存' }],
    },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已核对' }] },
  ],
};
const start = { type: 'response.created', response: { id: response.id, model: 'wire' } };
const message = {
  id: 'msg-fixture',
  model: 'wire',
  type: 'message',
  role: 'assistant',
  usage: { input_tokens: 3, cache_read_input_tokens: 2, output_tokens: 0 },
};
const block = (index: number, content_block: object) => ({
  type: 'content_block_start',
  index,
  content_block,
});
const delta = (index: number, d: object) => ({ type: 'content_block_delta', index, delta: d });
const stop = (index: number) => ({ type: 'content_block_stop', index });

describe('bounded native private-chat streams', () => {
  it('streams Responses text before completion, reconciles the tail, and exposes only the public summary', async () => {
    const { events, publicSummary, fetchImpl } = model('openai-responses', [
      start,
      { type: 'response.output_text.delta', delta: '已' },
      { type: 'response.output_text.delta', delta: '核' },
      { type: 'response.completed', response },
    ]);
    const out = await collect(events);
    expect(out.filter((e) => e.type === 'text_delta').map((e) => e.delta)).toEqual(['已', '核', '对']);
    expect(out).toContainEqual({
      type: 'usage',
      usage: {
        inputTokens: 7,
        outputTokens: 3,
        totalTokens: 10,
        cachedInputTokens: 0,
        cacheMissInputTokens: 7,
      },
    });
    expect(publicSummary.mock.calls).toEqual([['检查库存']]);
    expect(JSON.stringify(out)).not.toContain('PRIVATE');
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toMatchObject({
      stream: true,
      reasoning: { effort: 'medium', summary: 'auto' },
    });
  });

  it('assembles split Anthropic tool JSON, records cumulative usage, and keeps signed thinking private', async () => {
    const { events, publicSummary } = model('anthropic-messages', [
      { type: 'message_start', message },
      block(0, { type: 'thinking', thinking: '', signature: '' }),
      delta(0, { type: 'thinking_delta', thinking: 'PRIVATE' }),
      delta(0, { type: 'signature_delta', signature: 'SIGNATURE' }),
      stop(0),
      block(1, { type: 'text', text: '' }),
      delta(1, { type: 'text_delta', text: '查' }),
      delta(1, { type: 'text_delta', text: '找' }),
      stop(1),
      block(2, { type: 'tool_use', id: 'call-1', name: 'search_context', input: {} }),
      delta(2, { type: 'input_json_delta', partial_json: '{"keyword":' }),
      delta(2, { type: 'input_json_delta', partial_json: '"库存"}' }),
      stop(2),
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ]);
    const out = await collect(events);
    expect(out.filter((e) => e.type === 'text_delta').map((e) => e.delta)).toEqual(['查', '找']);
    expect(out).toContainEqual({
      type: 'tool_call_delta',
      index: 0,
      id: 'call-1',
      nameDelta: 'search_context',
      argumentsDelta: '{"keyword":"库存"}',
    });
    expect(out.filter((e) => e.type === 'usage').at(-1)).toMatchObject({
      usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10, cachedInputTokens: 2 },
    });
    expect(publicSummary).not.toHaveBeenCalled();
    expect(JSON.stringify(out)).not.toMatch(/PRIVATE|SIGNATURE/);
  });

  it('rejects truncation, changed text and an unclosed tool block before any tool is executable', async () => {
    await expect(collect(model('openai-responses', [start]).events)).rejects.toThrow('before completion');
    await expect(
      collect(
        model('openai-responses', [
          start,
          { type: 'response.output_text.delta', delta: '错' },
          { type: 'response.completed', response },
        ]).events,
      ),
    ).rejects.toThrow('text changed');
    await expect(
      collect(
        model('anthropic-messages', [
          { type: 'message_start', message },
          block(0, { type: 'tool_use', input: {} }),
          { type: 'message_stop' },
        ]).events,
      ),
    ).rejects.toThrow('Incomplete');
  });
});
