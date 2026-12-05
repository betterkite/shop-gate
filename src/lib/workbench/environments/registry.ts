import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Target } from '../connections/catalog';

const id = z.string().regex(/^[a-z][a-z0-9-]{0,54}$/);
const label = z.string().trim().min(1).max(80);
const file = z
  .string()
  .regex(/^\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+$/)
  .max(512)
  .refine((s) => !s.split('/').some((x) => x === '..' || x === '.'));
const report = z.strictObject({ id, sha256: z.string().regex(/^[0-9a-f]{64}$/) });
const reports = z
  .array(report)
  .min(1)
  .max(16)
  .refine((rows) => new Set(rows.map((r) => r.id)).size === rows.length)
  .optional();
const common = { id, label, reports, identityLabel: z.string().trim().min(1).max(64).regex(/^[\p{L}\p{N} _.-]+$/u).optional(), workspaceIds: z.array(z.string().min(1).max(120)).min(1).max(128) };
const host = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/);
const dns = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
// Per-command lease stays within the fixed helper and connector deadlines.
const leaseSeconds = z.number().int().min(1).max(12).optional();
const config = z.discriminatedUnion('kind', [
  z.strictObject({
    ...common,
    kind: z.literal('local'),
    leaseSeconds,
    readDirectory: file.optional(),
    reportDirectory: file.optional(),
  }),
  z.strictObject({
    ...common,
    kind: z.literal('ssh'),
    leaseSeconds,
    projectFiles: z.boolean().optional(),
    host,
    user: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
    port: z.number().int().min(1).max(65535).default(22),
    identityFile: file,
    knownHostsFile: file,
  }),
  z.strictObject({
    ...common,
    kind: z.literal('k3s'),
    leaseSeconds,
    projectFiles: z.boolean().optional(),
    kubeconfig: file,
    binary: file,
    namespace: dns,
    pod: dns,
    container: dns,
  }),
]);
export type Runner = z.output<typeof config>;
export const hasProjectFiles = (r: Runner) =>
  r.kind === 'local' ? Boolean(r.readDirectory) : Boolean(r.projectFiles);
const items = z
  .array(config)
  .max(64)
  .refine((rows) => new Set(rows.map((r) => r.id)).size === rows.length);
const overlaps = (a: string, b: string) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
function sharedMount(a: Runner, b: Runner) {
  if (a.kind === 'local' && b.kind === 'local') {
    const roots = [a.readDirectory, a.reportDirectory].filter((s): s is string => !!s);
    return [b.readDirectory, b.reportDirectory].some(
      (dir) => dir && roots.some((root) => overlaps(root, dir)),
    );
  }
  if (a.kind === 'ssh' && b.kind === 'ssh')
    return a.host.toLowerCase() === b.host.toLowerCase() && a.user === b.user && a.port === b.port;
  return (
    a.kind === 'k3s' &&
    b.kind === 'k3s' &&
    a.kubeconfig === b.kubeconfig &&
    a.namespace === b.namespace &&
    a.pod === b.pod &&
    a.container === b.container
  );
}
export function runnerCatalog(ws: string, raw?: string): Target[] {
  if (!raw) return [];
  if (raw.length > 64000) throw Error('运行环境配置过大。');
  const rows = items.parse(JSON.parse(raw));
  if (rows.some((r) => hasProjectFiles(r) && r.workspaceIds.length !== 1))
    throw Error('文件环境须绑定一个工作空间。');
  for (const r of rows) {
    if (
      r.reports &&
      (!hasProjectFiles(r) || r.workspaceIds.length !== 1 || (r.kind === 'local' && !r.reportDirectory))
    )
      throw Error('报表环境需要单空间文件挂载与模板目录。');
    if (!r.reports) continue;
    if (
      r.kind === 'local' &&
      r.reportDirectory &&
      r.readDirectory &&
      overlaps(r.reportDirectory, r.readDirectory)
    )
      throw Error('模板和数据需要独立目录。');
    if (
      rows.some(
        (other) =>
          other !== r &&
          hasProjectFiles(other) &&
          !other.workspaceIds.includes(r.workspaceIds[0]) &&
          sharedMount(r, other),
      )
    )
      throw Error('报表挂载或远端执行身份不能跨工作区共用。');
  }
  return rows
    .filter((r) => r.workspaceIds.includes(ws))
    .map((r) => ({
      item: {
        id: 'runtime:' + r.id,
        label: r.label,
        ...(r.identityLabel && {identityLabel:r.identityLabel}),
        capability: 'read',
        method: 'profile_table',
        ready: true,
        adapter: 'table-runner',
        ...(r.reports && {
          arguments: [
            {
              name: 'action',
              type: 'string' as const,
              required: true,
              choices: ['list', 'read', 'profile_file', 'list_reports', 'report_snapshot', 'run_report'],
            },
            {
              name: 'template',
              type: 'string' as const,
              required: false,
              choices: r.reports.map((t) => t.id),
            },
            { name: 'file', type: 'string' as const, required: false },
            { name: 'templateSha256', type: 'string' as const, required: false },
            { name: 'sourceSha256', type: 'string' as const, required: false },
          ],
        }),
      },
      revision: createHash('sha256').update(JSON.stringify(r)).digest('hex'),
      runner: r,
    }));
}
