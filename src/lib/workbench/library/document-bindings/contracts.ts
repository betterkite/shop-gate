import { z } from 'zod';

export const documentLimit = 32;
const binding = z.strictObject({
  workspaceId: z.string().regex(/^[a-zA-Z0-9_.:-]{1,120}$/),
  id: z.uuid(),
  version: z.number().int().positive().max(2147483647),
});
export const documentBindingsSchema = z
  .array(binding)
  .max(documentLimit)
  .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length, '一份资料只能绑定一个版本。');
export type DocumentBinding = z.infer<typeof binding>;
export type DocumentChoice = DocumentBinding & {
  title: string;
  kind: 'document' | 'note';
};
