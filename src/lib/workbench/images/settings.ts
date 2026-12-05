import { WorkbenchProblem } from '@/lib/workbench/access';

export type ImageSettings = {
  provider: 'gateway-v1' | 'openai-images';
  binding: string;
  model: string;
  estimateCents: number;
  capCents: number;
  workspaceMonthCents: number;
  actorMonthCents: number;
};
type Env = Readonly<Record<string, string | undefined>>;
const unavailable = () => new WorkbenchProblem(503, '本工作区的商品图服务尚未启用或配置不完整。');

// Aliases are nonsecret operator configuration. Require a unique alias per workspace.
// A model, form or shared link cannot supply an environment key, credential or URL.
export function imageSettings(workspaceId: string, env: Env = process.env): ImageSettings {
  let bindings: unknown;
  try {
    bindings = JSON.parse(env.SHOPGATE_IMAGE_BINDINGS ?? '{}');
  } catch {
    throw unavailable();
  }
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) throw unavailable();
  const entries = Object.entries(bindings);
  const binding: unknown = entries.find(([id]) => id === workspaceId)?.[1];
  if (
    typeof binding !== 'string' ||
    !/^[A-Z][A-Z0-9_]{0,39}$/.test(binding) ||
    entries.filter(([, value]) => value === binding).length !== 1
  )
    throw unavailable();
  const prefix = 'SHOPGATE_IMAGE_' + binding + '_';
  const provider = env[prefix + 'SERVICE'];
  const model = env[prefix + 'MODEL'];
  if (
    (provider !== 'openai-images' && provider !== 'gateway-v1') ||
    !model ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(model)
  )
    throw unavailable();
  if (provider === 'openai-images' && !/^gpt-image-[a-zA-Z0-9.-]+$/.test(model)) throw unavailable();
  function cents(key: string) {
    const raw = env[prefix + key];
    if (!raw || !/^[0-9]{1,9}$/.test(raw)) throw unavailable();
    return Number(raw);
  }
  const estimateCents = cents('ESTIMATE_CENTS'),
    capCents = cents('MAX_CENTS');
  if (capCents < 1 || capCents < estimateCents) throw unavailable();
  return {
    provider,
    binding,
    model,
    estimateCents,
    capCents,
    workspaceMonthCents: cents('WORKSPACE_MONTH_CENTS'),
    actorMonthCents: cents('USER_MONTH_CENTS'),
  };
}
export function imageCredential(config: ImageSettings, env: Env = process.env) {
  const token = env['SHOPGATE_IMAGE_' + config.binding + '_SERVICE_TOKEN'];
  if (!token || !/^[\x21-\x7e]{1,4096}$/u.test(token)) throw unavailable();
  return token;
}
