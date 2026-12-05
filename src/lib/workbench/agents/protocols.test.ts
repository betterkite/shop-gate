import { describe, expect, it, vi } from 'vitest';
import type { PiAgentModelEvent, PiAgentModelRequest } from '@/lib/agent/types';
import type { NativeProtocol } from './catalog';
import { deployedModels } from './deployed-models';
import { NativeTextProvider, NativeTransportError } from './native-provider';
import { anthropicEvents, responsesEvents } from './protocols';

const call = { id: 'call-1', name: 'context_stats', arguments: '{}' };
const base: PiAgentModelRequest = {
  model: '',
  messages: [
    { role: 'system', content: '系统一' },
    { role: 'system', content: '系统二' },
    { role: 'user', content: '计数' },
  ],
  tools: [{ name: call.name, description: '统计', inputSchema: { type: 'object', properties: {} } }],
  toolChoice: 'auto',
  maxTokens: 32,
  temperature: 0.2,
};
const responses = {
  status: 'completed',
  id: 'resp-1',
  model: 'fixture',
  usage: {
    input_tokens: 11,
    output_tokens: 4,
    total_tokens: 15,
    input_tokens_details: { cached_tokens: 3 },
    output_tokens_details: { reasoning_tokens: 1 },
  },
  output: [{ type: 'function_call', call_id: call.id, name: call.name, arguments: call.arguments }],
};
const anthropic = {
  type: 'message',
  role: 'assistant',
  id: 'msg-1',
  model: 'fixture',
  stop_reason: 'tool_use',
  usage: { input_tokens: 6, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 },
  content: [{ type: 'tool_use', id: call.id, name: call.name, input: {} }],
};

async function read(provider: NativeTextProvider, request: PiAgentModelRequest) {
  const result: PiAgentModelEvent[] = [];
  for await (const event of provider.complete(request)) result.push(event);
  return result;
}

describe('native workbench text protocols with in-memory transport', () => {
  it.each(['openai-responses', 'anthropic-messages'] as const)(
    'round trips tools, text, parameters and cache metering over %s',
    async (protocol) => {
      const captured: RequestInit[] = [];
      const urls: string[] = [];
      const isAnthropic = protocol === 'anthropic-messages';
      const provider = new NativeTextProvider(protocol, 'fixture', 'fixture-only', async (url, options) => {
        captured.push(options!);
        urls.push(String(url));
        if (captured.length === 1) return Response.json(isAnthropic ? anthropic : responses);
        return Response.json(
          isAnthropic
            ? { ...anthropic, stop_reason: 'end_turn', content: [{ type: 'text', text: '共两行' }] }
            : {
                ...responses,
                output: [
                  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '共两行' }] },
                ],
              },
        );
      });
      const request = { ...base, model: protocol + ':fixture' };
      const events = await read(provider, request);
      expect(events).toContainEqual({
        type: 'tool_call_delta',
        index: 0,
        id: call.id,
        nameDelta: call.name,
        argumentsDelta: '{}',
      });
      expect(events).toContainEqual({ type: 'finish', reason: 'tool_calls' });
      expect(events.find((e) => e.type === 'usage')).toMatchObject({
        usage: {
          inputTokens: 11,
          outputTokens: 4,
          totalTokens: 15,
          cachedInputTokens: 3,
          cacheMissInputTokens: 8,
        },
      });
      const followUp = await read(provider, {
        ...request,
        messages: [
          ...request.messages,
          { role: 'assistant', content: null, toolCalls: [call] },
          { role: 'tool', toolCallId: call.id, content: '{"lines":2}' },
        ],
      });
      expect(followUp).toContainEqual({ type: 'text_delta', delta: '共两行' });
      expect(followUp).toContainEqual({ type: 'finish', reason: 'stop' });
      const body = JSON.parse(String(captured[1].body));
      const headers = new Headers(captured[0].headers);
      expect(body.model).toBe('fixture');
      expect(body.temperature).toBe(0.2);
      expect(captured[0].signal).toBeInstanceOf(AbortSignal);
      expect(captured[0].redirect).toBe('error');
      if (isAnthropic) {
        expect(urls[0]).toBe('https://api.anthropic.com/v1/messages');
        expect(headers.get('anthropic-version')).toBe('2023-06-01');
        expect(headers.get('x-api-key')).toBe('fixture-only');
        expect(headers.has('authorization')).toBe(false);
        expect(body.system).toBe('系统一\n\n系统二');
        expect(body.max_tokens).toBe(32);
        expect(body.tools[0]).toHaveProperty('input_schema');
        expect(body.messages.slice(-2)).toEqual([
          { role: 'assistant', content: [{ type: 'tool_use', id: call.id, name: call.name, input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: '{"lines":2}' }] },
        ]);
      } else {
        expect(urls[0]).toBe('https://api.openai.com/v1/responses');
        expect(headers.get('authorization')).toBe('Bearer fixture-only');
        expect(headers.has('x-api-key')).toBe(false);
        expect(body.instructions).toBe('系统一\n\n系统二');
        expect(body.store).toBe(false);
        expect(body.max_output_tokens).toBe(32);
        expect(body.tools[0]).toMatchObject({ type: 'function', name: call.name, strict: false });
        expect(body.input.slice(-2)).toEqual([
          { type: 'function_call', call_id: call.id, name: call.name, arguments: '{}' },
          { type: 'function_call_output', call_id: call.id, output: '{"lines":2}' },
        ]);
      }
    },
  );

  it.each(['openai-responses', 'anthropic-messages'] as const)(
    'keeps %s private reasoning on the original model for tool continuation',
    async (protocol) => {
      const native = protocol === 'anthropic-messages';
      const opaque = native
        ? { type: 'thinking', thinking: 'private reasoning', signature: 'opaque-signature' }
        : { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque-signature' };
      const fixture = native
        ? { ...anthropic, content: [opaque, ...anthropic.content] }
        : { ...responses, output: [opaque, ...responses.output] };
      const bodies: string[] = [];
      const provider = new NativeTextProvider(protocol, 'fixture', 'offline', async (_url, options) => {
        bodies.push(String(options?.body));
        return Response.json(fixture);
      });
      const request: PiAgentModelRequest = {
        ...base,
        model: protocol + ':fixture',
        temperature: undefined,
        reasoning: { enabled: true, effort: 'medium' },
      };
      const events = await read(provider, request);
      expect(JSON.stringify(events)).not.toContain('opaque-signature');
      const second = {
        ...request,
        messages: [
          ...request.messages,
          { role: 'assistant' as const, content: null, toolCalls: [call] },
          { role: 'tool' as const, toolCallId: call.id, content: '{}' },
        ],
      };
      const bytes = provider.inputBytes(second);
      await read(provider, second);
      expect(bodies[1]).toContain('opaque-signature');
      expect(bytes).toBe(Buffer.byteLength(bodies[1]));
      expect(JSON.parse(bodies[0])).toMatchObject(
        native
          ? { thinking: { type: 'adaptive' }, output_config: { effort: 'medium' } }
          : { reasoning: { effort: 'medium' }, include: ['reasoning.encrypted_content'] },
      );
    },
  );

  it('reports chargeable usage on incomplete output and rejects inconsistent counts or invalid tool data', () => {
    expect(
      [
        ...responsesEvents({
          ...responses,
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
        }),
      ].at(-1),
    ).toEqual({ type: 'finish', reason: 'length' });
    expect(() => [
      ...responsesEvents({ ...responses, usage: { ...responses.usage, total_tokens: 1 } }),
    ]).toThrow();
    expect(() => [
      ...responsesEvents({ ...responses, output: [{ ...responses.output[0], arguments: '[]' }] }),
    ]).toThrow();
    expect(() => [...anthropicEvents({ ...anthropic, usage: null })]).toThrow();
    expect(() => [
      ...anthropicEvents({ ...anthropic, content: Array(3).fill(anthropic.content[0]) }),
    ]).toThrow();
  });

  it('bounds response size, propagates cancellation, and keeps upstream error content out of transport errors', async () => {
    const protocol: NativeProtocol = 'openai-responses';
    const request = { ...base, model: protocol + ':fixture' };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('x'.repeat(256 * 1024 + 1)))
      .mockResolvedValueOnce(
        new Response('private diagnostic', { status: 429, headers: { 'retry-after': '3' } }),
      );
    const provider = new NativeTextProvider(protocol, 'fixture', 'fixture-only', fetchImpl);
    await expect(read(provider, { ...request, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(read(provider, request)).rejects.toThrow(/上限/);
    const rejected = read(provider, request);
    await expect(rejected).rejects.toBeInstanceOf(NativeTransportError);
    await expect(rejected).rejects.toMatchObject({ status: 429, retryAfterMs: 3000 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('lists only deployment-declared native model IDs and preserves exact protocol-qualified names', () => {
    vi.stubEnv('SHOPGATE_WORKBENCH_OPENAI_RESPONSES_MODELS', ' fixture,fixture,https://foreign.invalid');
    vi.stubEnv('SHOPGATE_WORKBENCH_ANTHROPIC_MESSAGES_MODELS', 'fixture');
    try {
      expect(
        deployedModels()
          .filter((m) => m.id.includes(':fixture'))
          .map((m) => m.id),
      ).toEqual(['openai-responses:fixture', 'anthropic-messages:fixture']);
      expect(deployedModels().some((m) => m.id.includes('https:'))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
