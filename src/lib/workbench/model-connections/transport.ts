import { DeepSeekProvider } from '@/lib/agent/providers/deepseek';
import { OpenAICompatibleProvider } from '@/lib/agent/providers/openai-compatible';
import { NativeTextProvider } from '@/lib/workbench/agents/native-provider';
import { limits } from '@/lib/workbench/agents/contracts';
import type { PiAgentModelProvider, PiAgentModelRequest } from '@/lib/agent/types';
import type { modelProfile } from './profile';

export function connectionTransport(
  profile: ReturnType<typeof modelProfile>,
  key: string,
  request: typeof fetch,
): PiAgentModelProvider & { inputBytes?(request: PiAgentModelRequest): number; costInputBytes?(request: PiAgentModelRequest): number } {
  const fetchImpl: typeof fetch = (url, init) =>
    request(url, { ...init, redirect: 'error', cache: 'no-store' });
  if (profile.protocol !== 'chat-completions')
    return new NativeTextProvider(profile.protocol, profile.wireModel, key, fetchImpl);
  const options = {
    apiKey: key,
    baseUrl: profile.baseUrl,
    maxRetries: 0,
    maxTextChars: limits.output,
    maxToolCalls: 2,
    maxToolArgumentChars: limits.imageToolArgumentChars,
    maxReasoningChars: 8000,
    fetchImpl,
  };
  return profile.provider === 'deepseek'
    ? new DeepSeekProvider(options)
    : new OpenAICompatibleProvider(options);
}
