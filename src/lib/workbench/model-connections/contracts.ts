import { z } from 'zod';
import {
  modelOptions,
  nativeProfile,
  type WorkbenchModel,
  type ModelOption,
} from '@/lib/workbench/agents/catalog';

export const allowedModel = z.custom<WorkbenchModel>(
  (value) => modelOptions.some((m) => m.id === value) || !!nativeProfile(value),
);
export const modelPinSchema = z.strictObject({
  id: z.uuid(),
  revision: z.number().int().positive(),
  model: allowedModel,
});
export const modelPinsSchema = z
  .array(modelPinSchema)
  .max(6)
  .refine((pins) => new Set(pins.map((p) => p.model)).size === pins.length);
export type ModelPin = z.infer<typeof modelPinSchema>;
export type PublicModelSnapshot = {
  connectionId: string;
  revision: number;
  protocol: string;
  wireModel: string;
  service?: string;
  workspaceId?: string;
};
export type ModelConnectionView = ModelPin & {
  state: 'untested' | 'verified' | 'disabled';
  protocol: string;
  wireModel: string;
  checkedAt: string | null;
  service?: string;
  lastTest?: {
    protocol: string;
    wireModel: string;
    reportedModel: string;
    tokens: number;
    checkedAt: string;
  } | null;
  testRelease?: { agentId: string; version: number; name: string } | null;
};

export type ModelServiceOption = ModelOption & { service: string; protocol: string; wireModel: string };
