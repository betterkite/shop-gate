import type { PiAgentModelEvent, PiAgentModelProvider, PiAgentModelRequest } from '@/lib/agent/types';
import { limitedBody } from '@/lib/workbench/connections/bounded-text';
import { anthropicStream, responsesStream, publicSummary } from './native-stream';
import { limits } from './contracts';
import type { NativeProtocol } from './catalog';
import {
  anthropicBody,
  anthropicEvents,
  responsesBody,
  responsesEvents,
  wireResponse,
  type WireResponse,
} from './protocols';

export class NativeTransportError extends Error {
  constructor(
    readonly code: 'NETWORK_ERROR' | 'HTTP_ERROR',
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super('模型服务未接受请求。');
  }
}

const endpoints = {
  'openai-responses': 'https://api.openai.com/v1/responses',
  'anthropic-messages': 'https://api.anthropic.com/v1/messages',
} as const;

export class NativeTextProvider implements PiAgentModelProvider {
  // Signed/opaque reasoning blocks may be required alongside the tool result on the next turn.
  // This provider instance belongs to one stage; its private history never enters chat or billing.
  private readonly history = new Map<string, WireResponse[]>();

  constructor(
    readonly name: NativeProtocol,
    private readonly wireModel: string,
    private readonly key: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private body(request: PiAgentModelRequest) {
    if (request.model !== this.name + ':' + this.wireModel) throw new Error('Model route mismatch');
    const maxTokens = request.maxTokens ?? limits.outputTokens;
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > limits.outputTokens)
      throw new Error('Model output budget outside protocol bounds');
    const req = { ...request, maxTokens };
    const params =
      this.name === 'anthropic-messages'
        ? anthropicBody(req, this.wireModel, this.history)
        : responsesBody(req, this.wireModel, this.history);
    return JSON.stringify({
      ...params,
      ...(request.metadata?.privateChatStream === true && { stream: true }),
    });
  }

  inputBytes(request: PiAgentModelRequest) {
    return Buffer.byteLength(this.body(request), 'utf8');
  }

  private rememberToolTurn(raw: WireResponse) {
    const anthropic = this.name === 'anthropic-messages';
    const blocks = anthropic ? raw.content : raw.output;
    if (
      !Array.isArray(blocks) ||
      !blocks.some((b) => ['reasoning', 'thinking', 'redacted_thinking'].includes(b?.type))
    )
      return;
    const call = blocks.find((b) => b?.type === (anthropic ? 'tool_use' : 'function_call'));
    const id = anthropic ? call?.id : call?.call_id;
    if (typeof id === 'string') this.history.set(id, blocks);
  }

  async *complete(request: PiAgentModelRequest): AsyncGenerator<PiAgentModelEvent> {
    const timeout = AbortSignal.timeout(30_000);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const anthropic = this.name === 'anthropic-messages';
    const body = this.body(request);
    if (!anthropic && (request.maxTokens ?? limits.outputTokens) < 16)
      throw new Error('Responses requires 16 output tokens');
    if (Buffer.byteLength(body) > 256 * 1024) throw new Error('Model request too large');
    const streaming = request.metadata?.privateChatStream === true;
    const headers = new Headers({
      'content-type': 'application/json',
      accept: streaming ? 'text/event-stream' : 'application/json',
    });
    if (anthropic) {
      headers.set('x-api-key', this.key);
      headers.set('anthropic-version', '2023-06-01');
    } else headers.set('authorization', 'Bearer ' + this.key);
    let response: Response;
    try {
      response = await this.fetchImpl(endpoints[this.name], {
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        headers,
        signal,
        body,
      });
    } catch {
      signal.throwIfAborted();
      throw new NativeTransportError('NETWORK_ERROR');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const retry = response.headers.get('retry-after');
      const wait =
        retry === null
          ? undefined
          : /^\d+$/.test(retry)
            ? Number(retry) * 1000
            : Date.parse(retry) - Date.now();
      throw new NativeTransportError(
        'HTTP_ERROR',
        response.status,
        wait !== undefined && Number.isFinite(wait) ? Math.max(0, wait) : undefined,
      );
    }
    const observed = async (raw: WireResponse) => {
      this.rememberToolTurn(raw);
      const report = request.metadata?.publicSummary;
      if (streaming && !anthropic && typeof report === 'function') {
        const summary = publicSummary(raw);
        if (summary) await report(summary);
      }
    };
    if (
      streaming &&
      response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/event-stream'
    ) {
      yield* anthropic ? anthropicStream(response, observed) : responsesStream(response, observed);
      return;
    }
    const raw = wireResponse.parse(JSON.parse(await limitedBody(response, 256 * 1024)));
    signal.throwIfAborted();
    yield* anthropic ? anthropicEvents(raw) : responsesEvents(raw);
    await observed(raw);
  }
}
