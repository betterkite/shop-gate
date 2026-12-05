import { describe, expect, it, vi } from 'vitest';
import { DeepSeekProvider, DeepSeekProviderError } from '@/lib/agent/providers/deepseek';
import { OpenAICompatibleProvider } from '@/lib/agent/providers/openai-compatible';
import type { PiAgentModelEvent, PiAgentModelProvider, PiAgentModelRequest } from '@/lib/agent/types';
import { DEEPSEEK_MODEL_ID, LOCAL_QWEN_MODEL_ID } from '@/lib/constants/models';
import { AgentStudioError } from './contracts';
import { prepareStage } from './routing';
import type { StageRoute } from './stages';

const route: StageRoute = {
  stage: 'execution',
  model: DEEPSEEK_MODEL_ID,
  fallback: LOCAL_QWEN_MODEL_ID,
  retries: 1,
  maxTurns: 2,
};
const request: PiAgentModelRequest = {
  model: route.model,
  messages: [
    { role: 'system', content: '权限' },
    { role: 'system', content: '范围' },
    { role: 'user', content: '核对' },
  ],
  maxTokens: 40,
  reasoning: { enabled: true, effort: 'high' },
};
const usage = { inputTokens: 8, outputTokens: 3, totalTokens: 11 };
const hooks = () => ({ beforeAttempt: vi.fn(async () => {}), observeUsage: vi.fn(async () => {}) });
const transient = () => new DeepSeekProviderError('unavailable', { code: 'HTTP_ERROR', status: 503 });

async function collect(provider: PiAgentModelProvider, input = request) {
  const events: PiAgentModelEvent[] = [];
  for await (const event of provider.complete(input)) events.push(event);
  return events;
}

describe('released model routes', () => {
  it('retries before the stream, switches actual wire model and uses each adapter’s supported protocol', async () => {
    const sent: {
      model: string;
      messages: { role: string; content: string }[];
      thinking?: unknown;
      reasoning_effort?: string;
    }[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      sent.push(body);
      if (body.model === DEEPSEEK_MODEL_ID) return new Response('busy', { status: 503 });
      const response = {
        id: 'response',
        choices: [{ index: 0, delta: { content: '结果' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
      };
      return new Response('data: ' + JSON.stringify(response) + '\n\ndata: [DONE]\n\n');
    };
    const options = { apiKey: 'offline-fixture', fetchImpl, maxRetries: 0 };
    const meter = hooks();
    const provider = prepareStage(route, (model) =>
      model === DEEPSEEK_MODEL_ID ? new DeepSeekProvider(options) : new OpenAICompatibleProvider(options),
    ).withHooks(meter);
    expect(await collect(provider)).toContainEqual({ type: 'text_delta', delta: '结果' });
    expect(sent.map((row) => row.model)).toEqual([route.model, route.model, route.fallback]);
    expect(sent[0]).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'high' });
    expect(sent[2]).not.toHaveProperty('thinking');
    expect(sent[2]).not.toHaveProperty('reasoning_effort');
    expect(sent[2].messages[0]).toEqual({ role: 'system', content: '权限\n\n范围' });
    expect(meter.beforeAttempt).toHaveBeenCalledTimes(3);
    expect(meter.observeUsage).toHaveBeenCalledOnce();
    expect(meter.observeUsage).toHaveBeenCalledWith(
      expect.objectContaining(usage),
      expect.objectContaining({ model: route.fallback, provider: 'openai', attempt: 3 }),
    );
  });

  it.each(['partial stream', 'missing usage', 'bad request', 'quota', 'cancel'] as const)(
    'stops on %s without dispatching a backup',
    async (failure) => {
      const resolve = vi.fn(
        (): PiAgentModelProvider => ({
          name: 'fixture',
          async *complete() {
            if (failure === 'bad request')
              throw new DeepSeekProviderError('invalid', { code: 'HTTP_ERROR', status: 400 });
            yield { type: 'text_delta', delta: '半' };
            if (failure === 'partial stream') throw transient();
          },
        }),
      );
      const meter = hooks();
      if (failure === 'quota') meter.beforeAttempt.mockRejectedValueOnce(transient());
      const provider = prepareStage(route, resolve).withHooks(meter);
      await expect(
        collect(provider, { ...request, signal: failure === 'cancel' ? AbortSignal.abort() : undefined }),
      ).rejects.toThrow();
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(meter.beforeAttempt).toHaveBeenCalledTimes(failure === 'cancel' ? 0 : 1);
    },
  );

  it('can admit the backup when the primary profile is unavailable, but propagates other admission failures', async () => {
    const resolve = vi.fn((model: string): PiAgentModelProvider => {
      if (model === route.model) throw new AgentStudioError(503, '模型尚未启用');
      return {
        name: 'local',
        async *complete() {
          yield { type: 'usage', usage };
        },
      };
    });
    const meter = hooks();
    await collect(prepareStage(route, resolve).withHooks(meter));
    expect(resolve.mock.calls.flat()).toEqual([route.model, route.fallback]);
    expect(meter.observeUsage).toHaveBeenCalledWith(usage, {
      model: route.fallback,
      provider: 'local',
      attempt: 1,
    });
    expect(() =>
      prepareStage(route, () => {
        throw new AgentStudioError(403, '无权限');
      }),
    ).toThrow('无权限');
  });

  it('keeps previous tool history on the model which produced it', async () => {
    let calls = 0;
    const resolve = vi.fn(
      (): PiAgentModelProvider => ({
        name: 'fixture',
        async *complete() {
          if (++calls > 1) throw transient();
          yield { type: 'usage', usage };
        },
      }),
    );
    const provider = prepareStage({ ...route, retries: 0 }, resolve).withHooks(hooks());
    await collect(provider);
    await expect(collect(provider)).rejects.toThrow('unavailable');
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});
