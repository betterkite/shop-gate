import { z } from 'zod';
import { file, filePath, maxFiles, version } from './contracts';
import { modelPinSchema } from '../model-connections/contracts';
import type { WorkbenchModel } from '../agents/catalog';
import type { RateBook } from '../governance/store';

export const buildCommand = z.strictObject({
  appId: z.uuid(),
  requestId: z.uuid(),
  base: version,
  instruction: z.string().trim().min(1).max(32000),
  paths: z
    .array(filePath)
    .max(maxFiles)
    .refine((paths) => new Set(paths).size === paths.length),
  model: modelPinSchema.nullable(),
});
export type BuildCommand = z.infer<typeof buildCommand>;
export const buildOutput = z.strictObject({ files: z.array(file).min(1).max(maxFiles) });
export const buildKind = 'shopgate.studio-build';
export const buildEnvelope = z.strictObject({
  kind: z.literal(buildKind),
  schemaVersion: z.literal(1),
  requestId: z.uuid(),
});
export interface BuildUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
}
export type Rates = RateBook[string];
export interface BuildReceipt {
  requestId: string;
  base: number;
  projectId: string;
  workspaceId: string;
  actorId: string;
  createdAt: string;
  instruction: string;
  state: string;
  failure: string | null;
  resultVersion: number | null;
  advancedHead: boolean | null;
  requestedModel: WorkbenchModel;
  reportedModel: string | null;
  wireModel: string;
  protocol: string;
  model: BuildCommand['model'];
  usage: BuildUsage | null;
  usageFinal: boolean;
  rate: Rates | null;
  estimatedYuan: number | null;
}

export function priceReceipt(
  row: Pick<BuildReceipt, 'requestedModel' | 'reportedModel' | 'wireModel' | 'protocol' | 'usage'>,
  book: RateBook,
) {
  const { reportedModel, requestedModel, protocol, wireModel, usage } = row;
  const keys = reportedModel
    ? [
        ...(reportedModel === wireModel ? [requestedModel] : []),
        protocol + ':' + reportedModel,
        reportedModel,
      ]
    : [];
  const key = keys.find((k) => Object.hasOwn(book, k));
  const rate = key ? book[key] : null;
  if (
    !rate ||
    !usage ||
    (usage.cachedInputTokens == null && rate.input !== rate.cached) ||
    (usage.cacheWriteInputTokens ?? 0) > 0
  )
    return { rate, estimatedYuan: null };
  const hits = usage.cachedInputTokens ?? 0;
  return {
    rate,
    estimatedYuan:
      ((usage.inputTokens - hits) * rate.input + hits * rate.cached + usage.outputTokens * rate.output) /
      1_000_000,
  };
}
