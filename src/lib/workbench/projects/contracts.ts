import { z } from 'zod';

export const workspaceId = z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/);
export const projectId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/);
export const receiptId = z.string().regex(/^receipt_[0-9a-f-]{36}$/i);
export const scope = { workspace_id: workspaceId, project_id: projectId };
const pageNumber = z
  .string()
  .regex(/^[1-9]\d{0,5}$/)
  .transform(Number)
  .default(1);
export const locationSchema = z
  .object({
    workspace_id: workspaceId.optional(),
    project_id: projectId.optional(),
    page: pageNumber,
    revision: receiptId.optional(),
    handoff: z.string().uuid().optional(),
    tab: z.enum(['results', 'editor', 'handoffs']).default('results'),
    q: z.string().trim().max(120).default(''),
  })
  .strict()
  .refine((v) => v.project_id || (!v.revision && !v.handoff && v.tab === 'results'));
export const artifactQuery = z
  .object({
    ...scope,
    revision: receiptId,
    index: z
      .string()
      .regex(/^(0|[1-9]\d{0,3})$/)
      .transform(Number),
  })
  .strict();
export const previewQuery = z.object({ ...scope, revision: receiptId }).strict();
export function studioHref(ws: string, project?: string, rest: Record<string, string> = {}) {
  return (
    '/workbench/projects?' +
    new URLSearchParams({ workspace_id: ws, ...(project && { project_id: project }), ...rest })
  );
}
export function queryObject(search: URLSearchParams) {
  if (new Set(search.keys()).size !== search.size) throw new SyntaxError('Duplicate parameter');
  return Object.fromEntries(search);
}
export const snapshotCommand = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('create'),
      id: z.string().uuid(),
      item_id: z.string().uuid(),
      version: z.number().int().positive(),
      recipient: workspaceId,
      days: z.union([z.literal(1), z.literal(7), z.literal(30)]),
    })
    .strict(),
  z.object({ action: z.literal('revoke'), id: z.string().uuid() }).strict(),
]);
export const phaseLabels: Record<string, string> = {
  idle: '空闲',
  stopped: '已停止',
  error: '发生错误',
  failed: '失败',
  cancelled: '已取消',
  completed: '已完成',
  running: '运行中',
  pending: '待处理',
  processing: '处理中',
  active: '执行中',
  candidate_complete: '待验收',
  verifying: '验收中',
  repair_required: '待修复',
  repairing: '修复中',
  initializing: '初始化中',
};
export const phaseLabel = (value: string) => phaseLabels[value] ?? '状态待确认';
