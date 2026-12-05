import {
  modelName,
  modelOptions,
  nativeProfile,
  type ModelOption,
  type NativeProtocol,
  type WorkbenchModel,
} from './catalog';

const modelList = {
  'openai-responses': 'SHOPGATE_WORKBENCH_OPENAI_RESPONSES_MODELS',
  'anthropic-messages': 'SHOPGATE_WORKBENCH_ANTHROPIC_MESSAGES_MODELS',
} as const;

// Only operators can enable models. Names (never credentials or endpoint overrides) go to the editor.
export function deployedModels(): ModelOption[] {
  const models = [...modelOptions];
  for (const protocol of Object.keys(modelList) as NativeProtocol[]) {
    const names = new Set((process.env[modelList[protocol]] ?? '').split(',').map((value) => value.trim()));
    for (const name of names) {
      const id: WorkbenchModel = `${protocol}:${name}`;
      if (nativeProfile(id)) models.push({ id, name: modelName(id) });
    }
  }
  return models;
}
