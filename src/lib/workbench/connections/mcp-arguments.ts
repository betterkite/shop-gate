import { z } from 'zod';

const key = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)
  .refine((s) => !['constructor', 'prototype', '__proto__'].includes(s));
export const allowedArguments = z
  .array(
    z.strictObject({
      name: key,
      type: z.enum(['string', 'integer', 'number', 'boolean']),
      required: z.boolean().default(false),
      choices: z.array(z.string().min(1).max(160)).max(32).optional(),
    }),
  )
  .max(20)
  .refine((rows) => new Set(rows.map((f) => f.name)).size === rows.length);
export type Argument = z.output<typeof allowedArguments>[number];
type JsonObject = Record<string, unknown>;
const object = (v: unknown): JsonObject =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as JsonObject) : {};

/** A declared operation can send only its operator-approved argument names and primitive types. */
export function mcpArguments(fields: Argument[], wireSchema: JsonObject, input?: string) {
  const props = object(wireSchema.properties);
  const required = wireSchema.required ?? [];
  if (
    wireSchema.type !== 'object' ||
    !Array.isArray(required) ||
    required.some((k) => !fields.some((f) => f.name === k && f.required)) ||
    fields.some((f) => object(props[f.name]).type !== f.type)
  )
    throw Error('工具参数声明已变化。');
  if (input === undefined) return;
  const data: unknown = JSON.parse(input);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('请输入参数对象。');
  const values = object(data);
  if (Object.keys(values).some((k) => !fields.some((f) => f.name === k))) throw Error('包含未授权的参数。');
  for (const field of fields) {
    const present = Object.hasOwn(values, field.name),
      v = values[field.name];
    if (!present) {
      if (field.required) throw Error('缺少必填参数。');
      continue;
    }
    if (field.type === 'integer' ? !Number.isSafeInteger(v) : typeof v !== field.type)
      throw Error('参数类型无效。');
    if (typeof v === 'number' && !Number.isFinite(v)) throw Error('数值无效。');
    if (typeof v === 'string' && (v.length > 2048 || !v.isWellFormed() || v.includes('\0')))
      throw Error('文本参数无效。');
    if (field.choices && !field.choices.some((c) => c === v)) throw Error('参数未获授权。');
    const remote = object(props[field.name]);
    if (Array.isArray(remote.enum) && !remote.enum.includes(v)) throw Error('参数不在服务商允许的范围内。');
  }
  return values;
}
