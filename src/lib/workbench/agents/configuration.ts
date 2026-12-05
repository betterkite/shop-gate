import { z } from 'zod';
import { definitionSchema, limits, type AgentDefinition } from './contracts';

const snapshotSchema = z.strictObject({
  format: z.literal('shop-gate.agent'),
  schemaVersion: z.literal(1),
  definition: definitionSchema,
});

export function configurationSnapshot(definition: AgentDefinition) {
  return snapshotSchema.parse({ format: 'shop-gate.agent', schemaVersion: 1, definition });
}

export function importDefinition(raw: unknown): AgentDefinition {
  // A bare definition is the format returned by the original draft and release APIs.
  if (typeof raw === 'object' && raw !== null && ('schemaVersion' in raw || 'format' in raw)) {
    return snapshotSchema.parse(raw).definition;
  }
  return definitionSchema.parse(raw);
}

export function copyName(name: string) {
  const suffix = '（副本）';
  // Truncate on Unicode code-point boundaries while respecting the storage contract's UTF-16 limit.
  let result = '';
  for (const character of name) {
    if (result.length + character.length + suffix.length > limits.name) break;
    result += character;
  }
  return result + suffix;
}
