import { PI_AGENT_MODEL_DEFINITIONS } from '@/lib/constants/models';
import { getProjectLlmConfig } from '@/lib/config/llm';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { nativeProfile, type WorkbenchModel } from '@/lib/workbench/agents/catalog';
import type { ModelServiceOption } from './contracts';
import { deployedModels } from '@/lib/workbench/agents/deployed-models';

export function modelProfile(model: WorkbenchModel) {
  if (!deployedModels().some((option) => option.id === model) || !getProjectLlmConfig().agent.enabled)
    throw new WorkbenchProblem(409, '此模型尚未在部署中启用。');
  const native = nativeProfile(model);
  if (native) {
    const anthropic = native.protocol === 'anthropic-messages';
    const baseUrl = anthropic ? 'https://api.anthropic.com/v1' : 'https://api.openai.com/v1';
    return {
      ...native,
      provider: anthropic ? 'anthropic' : 'openai',
      service: anthropic ? 'anthropic' : 'openai',
      baseUrl,
      catalogUrl: baseUrl + '/models/' + encodeURIComponent(native.wireModel),
      single: true,
    };
  }
  const config = getProjectLlmConfig(model);
  if (!config.agent.enabled) throw new WorkbenchProblem(409, '此模型尚未在部署中启用。');
  return {
    protocol: 'chat-completions' as const,
    wireModel: config.model,
    provider: config.provider,
    service: PI_AGENT_MODEL_DEFINITIONS.find((m) => m.id === model)!.runtime,
    baseUrl: config.baseUrl,
    catalogUrl: config.baseUrl + '/models',
    single: false,
  };
}

export function modelServiceOptions(): ModelServiceOption[] {
  return deployedModels().flatMap((option) => {
    try {
      const { service, protocol, wireModel } = modelProfile(option.id);
      return [{ ...option, service, protocol, wireModel }];
    } catch (error) {
      if (error instanceof WorkbenchProblem && error.status === 409) return [];
      throw error;
    }
  });
}
