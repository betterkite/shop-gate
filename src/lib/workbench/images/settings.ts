import { z } from 'zod';
import { imageChoice, type ImageChoice, type ImageOffer, type ImageQuality } from '../model-defaults/contracts';
import { WorkbenchProblem } from '@/lib/workbench/access';

export type ImageSettings = {
  provider: 'gateway-v1' | 'openai-images';
  binding: string;
  model: string;
  estimateCents: number;
  capCents: number;
  workspaceMonthCents: number;
  actorMonthCents: number;
  quality?: ImageQuality;
  defaultsRevision?: number;
  offers?: ImageOffer[];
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

// Dispatch and quote creation consult the offer catalog. Receipt lookup uses only the original binding.
export function imageOfferSettings(workspaceId: string, env: Env = process.env): ImageSettings {
  const config = imageSettings(workspaceId, env);
  const { binding, model, provider } = config;
  const raw = env['SHOPGATE_IMAGE_' + binding + '_OPTIONS'];
  if (raw === undefined) return config;
  if (Buffer.byteLength(raw) > 8192) throw unavailable();
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw unavailable();
  }
  const centsField = z.number().int().min(0).max(999_999_999);
  const parsed = z.array(imageChoice.pick({ model: true, quality: true }).extend({
    estimateCents: centsField, capCents: centsField.positive(),
  })).max(32).safeParse(data);
  if (!parsed.success) throw unavailable();
  const offers = parsed.data.map<ImageOffer>((item) => ({ ...item, provider, binding }));
  const seen = new Set([JSON.stringify([model, defaultQuality(config)])]);
  for (const offer of offers) {
    const key = JSON.stringify([offer.model, offer.quality]);
    if (seen.has(key) || offer.capCents < offer.estimateCents ||
      (provider === 'openai-images' && (!/^gpt-image-[a-zA-Z0-9.-]+$/.test(offer.model) || offer.quality === 'provider')) ||
      (provider === 'gateway-v1' && offer.quality !== 'provider')) throw unavailable();
    seen.add(key);
  }
  return { ...config, offers };
}

export function defaultQuality(config: Pick<ImageSettings, 'provider' | 'quality'>): ImageQuality {
  return config.quality ?? (config.provider === 'openai-images' ? 'low' : 'provider');
}

export function imageOffers(config: ImageSettings): ImageOffer[] {
  const { binding, provider, model, estimateCents, capCents } = config;
  return [{ binding, provider, model, estimateCents, capCents, quality: defaultQuality(config) }, ...(config.offers ?? [])];
}

export function selectImageOffer(config: ImageSettings, choice: ImageChoice) {
  const offer = imageOffers(config).find((item) => item.binding === choice.binding &&
    item.provider === choice.provider && item.model === choice.model && item.quality === choice.quality);
  if (!offer) throw new WorkbenchProblem(409, '所选生图模型或画质已不在当前空间的许可清单内。');
  return { ...config, ...offer };
}
export function imageCredential(config: ImageSettings, env: Env = process.env) {
  const token = env['SHOPGATE_IMAGE_' + config.binding + '_SERVICE_TOKEN'];
  if (!token || !/^[\x21-\x7e]{1,4096}$/u.test(token)) throw unavailable();
  return token;
}
