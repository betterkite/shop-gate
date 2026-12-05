import { setTimeout as delay } from 'node:timers/promises';
import { DeepSeekProviderError } from '@/lib/agent/providers/deepseek';
import { OpenAICompatibleProviderError } from '@/lib/agent/providers/openai-compatible';
import type {
  PiAgentModelEvent,
  PiAgentModelProvider,
  PiAgentModelRequest,
  PiAgentTokenUsage,
} from '@/lib/agent/types';
import { AgentStudioError, type AgentDefinition } from './contracts';
import { NativeTransportError } from './native-provider';
import type { StageRoute } from './stages';

type Model = AgentDefinition['model'];
type ConnectionSnapshot = import('@/lib/workbench/model-connections/contracts').PublicModelSnapshot;
type RoutedProvider = PiAgentModelProvider & {
  publicSnapshot?: ConnectionSnapshot;
  costInputBytes?: (request: PiAgentModelRequest) => number;
  inputBytes?: (request: PiAgentModelRequest) => number;
};
type ProviderFactory = (model: Model) => RoutedProvider;
export type Attempt = {
  model: Model;
  provider: string;
  attempt: number;
  reportedModel?: string;
  publicSnapshot?: ConnectionSnapshot;
};
type Hooks = {
  prepareRequest?: (request: PiAgentModelRequest, attempt: Attempt) => Promise<PiAgentModelRequest>;
  beforeAttempt: (
    request: PiAgentModelRequest,
    attempt: Attempt,
    inputBytes?: number,
    costInputBytes?: () => number,
  ) => Promise<AbortSignal | void>;
  afterAttempt?: (usage: PiAgentTokenUsage, attempt: Attempt) => Promise<void>;
  observeUsage: (usage: PiAgentTokenUsage, attempt: Attempt) => Promise<void>;
};

function transient(
  error: unknown,
): error is DeepSeekProviderError | OpenAICompatibleProviderError | NativeTransportError {
  if (
    !(
      error instanceof DeepSeekProviderError ||
      error instanceof OpenAICompatibleProviderError ||
      error instanceof NativeTransportError
    )
  )
    return false;
  return (
    error.code === 'NETWORK_ERROR' ||
    (error.code === 'HTTP_ERROR' && [408, 425, 429, 500, 502, 503, 504].includes(error.status ?? 0))
  );
}

// Resolve the primary before quota admission. A completed operation bypasses provider resolution entirely.
export function prepareStage(route: StageRoute, getProvider: ProviderFactory) {
  let model = route.model;
  let provider: RoutedProvider;
  try {
    provider = getProvider(model);
  } catch (error) {
    if (!(error instanceof AgentStudioError && error.status === 503 && route.fallback)) throw error;
    model = route.fallback;
    provider = getProvider(model);
  }
  let hasHistory = false;
  function withHooks(hooks: Hooks): PiAgentModelProvider {
    return {
      name: provider.name,
      async *complete(request): AsyncGenerator<PiAgentModelEvent> {
        let retry = 0;
        let attempt = 0;
        for (;;) {
          request.signal?.throwIfAborted();
          const attribution: Attempt = {
            model,
            provider: provider.name,
            attempt: ++attempt,
            ...(provider.publicSnapshot && { publicSnapshot: provider.publicSnapshot }),
          };
          const routed = { ...request, model };
          const actualRequest = hooks.prepareRequest ? await hooks.prepareRequest(routed, attribution) : routed;
          const leaseSignal = await hooks.beforeAttempt(
            actualRequest,
            attribution,
            provider.inputBytes?.(actualRequest),
            provider.costInputBytes && (() => provider.costInputBytes!(actualRequest)),
          );
          if (leaseSignal)
            actualRequest.signal = request.signal
              ? AbortSignal.any([leaseSignal, request.signal])
              : leaseSignal;
          actualRequest.signal?.throwIfAborted();
          let started = false;
          let measured: PiAgentTokenUsage | undefined;
          try {
            for await (const event of provider.complete(actualRequest)) {
              // After any response event, replay could mix two answers or repeat a tool call.
              started = true;
              if (event.type === 'response_start' && /^[A-Za-z0-9_.:/-]{1,191}$/.test(event.model))
                attribution.reportedModel = event.model;
              if (event.type === 'usage') {
                measured = event.usage;
                await hooks.observeUsage(event.usage, attribution);
              }
              yield event;
            }
            if (!measured) throw new Error('Provider omitted token usage');
            await hooks.afterAttempt?.(measured, attribution);
            hasHistory = true;
            return;
          } catch (error) {
            actualRequest.signal?.throwIfAborted();
            if (started || !transient(error)) throw error;
            if (model === route.model && retry < route.retries) {
              retry++;
              const retryAfter = error.retryAfterMs ?? 0;
              // The operation deadline cancels this wait along with all other stage work.
              if (retryAfter > 60_000) throw error;
              await delay(Math.max(200 * retry, retryAfter), undefined, { signal: request.signal });
              continue;
            }
            // Never transfer an earlier model's reasoning or tool-call history to another profile.
            if (hasHistory || model === route.fallback || !route.fallback) throw error;
            model = route.fallback;
            provider = getProvider(model);
          }
        }
      },
    };
  }
  return { route, withHooks };
}
