import { z } from 'zod';

export const skillPinSchema = z.strictObject({
  id: z.string().regex(/^(?:skill-[a-z0-9][a-z0-9-]{0,80}|shared-skill-[a-f0-9-]{36})$/),
  version: z.number().int().positive().max(2147483647),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});
export const skillPinsSchema = z
  .array(skillPinSchema)
  .max(3)
  .refine((pins) => new Set(pins.map((p) => p.id)).size === pins.length);
export type SkillPin = z.infer<typeof skillPinSchema>;
export type LoadedSkill = SkillPin & { skillId: string; versionLabel: string };
export type SkillTrialContext = { runId: string; ordinal: number };
export type SkillCandidate = { id: string; skillId: string; digest: string };
