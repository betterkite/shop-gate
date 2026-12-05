import { PI_AGENT_MODEL_DEFINITIONS, type PiAgentModelId } from '@/lib/constants/models';

export type NativeProtocol = 'openai-responses' | 'anthropic-messages';
export type WorkbenchModel = PiAgentModelId | `${NativeProtocol}:${string}`;
export type ModelOption = { id: WorkbenchModel; name: string };
export const modelOptions: ModelOption[] = PI_AGENT_MODEL_DEFINITIONS.map(({ id, name }) => ({ id, name }));
export const protocolNames = {
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
} as const;

export function nativeProfile(model: unknown) {
  if (typeof model !== 'string') return;
  const match = /^(openai-responses|anthropic-messages):([A-Za-z0-9][A-Za-z0-9._-]{0,95})$/.exec(model);
  if (match) return { protocol: match[1] as NativeProtocol, wireModel: match[2] };
}

export function minOutputTokens(model?: WorkbenchModel, fallback?: WorkbenchModel) {
  return [model, fallback].some((id) => nativeProfile(id)?.protocol === 'openai-responses') ? 16 : 1;
}

export function supportsReasoning(model: WorkbenchModel) {
  return (
    !!nativeProfile(model) ||
    PI_AGENT_MODEL_DEFINITIONS.some((p) => p.id === model && p.provider === 'deepseek')
  );
}

export function modelName(id: WorkbenchModel) {
  const profile = nativeProfile(id);
  return profile
    ? protocolNames[profile.protocol] + ' · ' + profile.wireModel
    : (modelOptions.find((m) => m.id === id)?.name ?? id);
}
