import { z } from 'zod';
import { allowedModel, modelPinSchema } from '@/lib/workbench/model-connections/contracts';

export const compression = z.enum(['off', 'balanced', 'early']);
export const compressionLabels = {
  off: '关闭上下文压缩',
  balanced: '常规压缩（最多 16,384 个输入 Token）',
  early: '提前压缩（最多 8,192 个输入 Token）',
} as const;
export const qualityLabels = { provider: '网关默认', low: '低', medium: '中', high: '高' } as const;
export const imageChoice = z.strictObject({
  binding: z.string().regex(/^[A-Z][A-Z0-9_]{0,39}$/),
  provider: z.enum(['gateway-v1', 'openai-images']),
  model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/),
  quality: z.enum(['provider', 'low', 'medium', 'high']),
});
export const textChoice = z.union([modelPinSchema, z.strictObject({ model: allowedModel })]);
export const defaultsSchema = z.strictObject({
  revision: z.number().int().min(0).max(2147483647),
  text: textChoice.nullable(),
  compression,
  image: imageChoice.nullable(),
});
export type WorkspaceDefaults = z.infer<typeof defaultsSchema>;
export type TextChoice = z.infer<typeof textChoice>;
export type ImageChoice = z.infer<typeof imageChoice>;
export type ImageQuality = ImageChoice['quality'];
export type ImageOffer = ImageChoice & { estimateCents: number; capCents: number };
export type DefaultsView = {
  current: WorkspaceDefaults;
  textOptions: { value: TextChoice; label: string }[];
  imageOptions: ImageOffer[];
  imageStatus?: string;
};
