import { z } from 'zod';
import { projectId, receiptId, workspaceId } from '../projects/contracts';

export const maxFiles = 24;
export const maxFileBytes = 96 * 1024;
export const maxBundleBytes = 384 * 1024;
export const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

export function validPath(path: string) {
  if (path.length > 180 || path !== path.normalize('NFC') || !/\.(html|css|js|json|csv)$/i.test(path))
    return false;
  const parts = path.split('/');
  return (
    parts.length <= 8 &&
    parts.every(
      (part) =>
        /^[\p{L}\p{N}_-][\p{L}\p{M}\p{N}_. -]{0,79}$/u.test(part) &&
        !/[ .]$/.test(part) &&
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) &&
        !/^(node_modules|credentials\.json|secrets?\.json|docker-config\.json|service[-_]account\.json)$/i.test(
          part,
        ),
    )
  );
}
export const filePath = z.string().refine(validPath, '文件路径或类型不受支持。');
export const file = z.strictObject({
  path: filePath,
  content: z
    .string()
    .max(maxFileBytes)
    .refine((s) => s.isWellFormed() && !s.includes('\0') && byteLength(s) <= maxFileBytes),
});
export const bundleSchema = z
  .strictObject({
    entry: filePath.regex(/\.html$/i),
    files: z.array(file).min(1).max(maxFiles),
  })
  .superRefine((bundle, ctx) => {
    const paths = new Set(bundle.files.map((f) => f.path.toLowerCase()));
    if (
      paths.size !== bundle.files.length ||
      [...paths].some((p) => {
        const parts = p.split('/');
        return parts.some((_, i) => i > 0 && paths.has(parts.slice(0, i).join('/')));
      })
    )
      ctx.addIssue({ code: 'custom', message: '文件路径冲突。' });
    if (!bundle.files.some((f) => f.path === bundle.entry))
      ctx.addIssue({ code: 'custom', message: '请选择一个已有的 HTML 入口。' });
    if (bundle.files.reduce((n, f) => n + byteLength(f.content), 0) > maxBundleBytes)
      ctx.addIssue({ code: 'custom', message: '文件总大小超限。' });
  });
export type Bundle = z.infer<typeof bundleSchema>;
export type StudioFile = Bundle['files'][number];
export const templateNames = { blank: '空白页', dashboard: '数据看板', landing: '落地页' };
export const template = z.enum(['blank', 'dashboard', 'landing']);
export const title = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((s) => s.isWellFormed() && !/[\u0000-\u001f]/u.test(s));
export const version = z.number().int().positive().max(2147483646);
export const versionParam = z
  .string()
  .regex(/^[1-9]\d{0,9}$/)
  .transform(Number)
  .pipe(version);
const targets = z
  .array(filePath)
  .min(1)
  .max(maxFiles)
  .refine((paths) => new Set(paths.map((p) => p.toLowerCase())).size === paths.length);
const id = z.uuid();
export const sourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('template'), template, project_id: projectId.optional() }),
  z.strictObject({ kind: z.literal('project'), project_id: projectId, paths: targets }),
  z.strictObject({
    kind: z.literal('result'),
    project_id: projectId,
    revision: receiptId,
    indices: z
      .array(z.number().int().min(0).max(4095))
      .min(1)
      .max(maxFiles)
      .refine((a) => new Set(a).size === a.length),
  }),
]);
export type Source = z.infer<typeof sourceSchema>;
export const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('create'), id, title, source: sourceSchema }),
  z.strictObject({ action: z.literal('save'), id, base: version, title, bundle: bundleSchema }),
  z.strictObject({ action: z.literal('restore'), id, base: version, version }),
  z.strictObject({
    action: z.literal('import'),
    id,
    base: version,
    source: sourceSchema.refine((s) => s.kind !== 'template'),
  }),
  z.strictObject({ action: z.literal('create-project'), id, requestId: z.uuid() }),
  z.strictObject({ action: z.literal('link'), id, project_id: projectId }),
  z.strictObject({ action: z.literal('publish'), id, version, previous: z.uuid().nullable() }),
  z.strictObject({ action: z.literal('revoke'), id, share: z.uuid() }),
]);
export const scopeQuery = z.strictObject({ workspace_id: workspaceId });
export const readQuery = z
  .strictObject({
    workspace_id: workspaceId,
    id: id.optional(),
    share: id.optional(),
    version: versionParam.optional(),
    offset: z
      .string()
      .regex(/^(0|[1-9]\d{0,6})$/)
      .transform(Number)
      .default(0),
  })
  .refine((q) => !(q.share && (q.id || q.version)) && (!q.version || q.id));
export type Scope = { workspaceId: string; actorId: string };
export interface Draft {
  id: string;
  title: string;
  head: number;
  projectId: string | null;
  source: Source;
  share: string | null;
  published: number | null;
}
export interface Snapshot {
  version: number;
  title: string;
  bundle: Bundle;
  source: Source;
  createdAt: Date;
  restoredFrom: number | null;
}
export interface VersionInfo {
  version: number;
  title: string;
  createdAt: Date | string;
  restoredFrom: number | null;
}
export const studioUrl = (ws: string, params: Record<string, string> = {}) =>
  '/workbench/studio?' + new URLSearchParams({ workspace_id: ws, ...params });
