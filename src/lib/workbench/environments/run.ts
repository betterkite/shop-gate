import { spawn } from 'node:child_process';
import path from 'node:path';
import { z } from 'zod';
import { hasProjectFiles, type Runner } from './registry';

import { reportCatalogCommand, snapshotCommand, runReportCommand, reportResponse } from './reports';

const value = z.union([z.string().max(2048), z.number().finite(), z.boolean(), z.null()]);
const table = z
  .strictObject({
    columns: z.array(z.string().trim().min(1).max(99)).min(1).max(40),
    rows: z.array(z.array(value).max(40)).max(500),
  })
  .refine(
    (t) => new Set(t.columns).size === t.columns.length && t.rows.every((r) => r.length === t.columns.length),
  );
const stats = z.strictObject({
  rows: z.number().int().nonnegative(),
  columns: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(99),
        filled: z.number().int().nonnegative(),
        empty: z.number().int().nonnegative(),
        numbers: z.number().int().nonnegative(),
        min: z.number().nullable(),
        max: z.number().nullable(),
      }),
    )
    .max(40),
});
const filename = z
  .string()
  .min(1)
  .max(160)
  .regex(/^(?!\.)[^/\\\x00-\x1f]+\.(csv|tsv|txt|md|json)$/i);
export const fileCommand = z.discriminatedUnion('action', [
  reportCatalogCommand,
  snapshotCommand,
  runReportCommand,
  z.strictObject({ action: z.literal('list'), after: filename.optional() }),
  z.strictObject({
    action: z.literal('read'),
    file: filename,
    offset: z
      .number()
      .int()
      .min(0)
      .max(2 * 1024 * 1024)
      .optional(),
  }),
  z.strictObject({ action: z.literal('profile_file'), file: filename }),
]);
const files = z.strictObject({ files: z.array(filename).max(50), next: filename.nullable() });
const content = z.strictObject({
  file: filename,
  text: z.string().max(1800),
  next: z.number().int().nonnegative().nullable(),
});
const remoteTool = '/usr/local/bin/shopgate-profile-table';
export function invocation(r: Runner) {
  if (r.kind === 'local')
    return { bin: process.execPath, args: [path.resolve('scripts/workers/profile-table.mjs')] };
  if (r.kind === 'ssh')
    return {
      bin: '/usr/bin/ssh',
      args: [
        '-T',
        '-F',
        '/dev/null',
        '-o',
        'BatchMode=yes',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        'ClearAllForwardings=yes',
        '-o',
        'ConnectTimeout=4',
        '-o',
        'UserKnownHostsFile=' + r.knownHostsFile,
        '-i',
        r.identityFile,
        '-p',
        String(r.port),
        r.user + '@' + r.host,
        remoteTool,
      ],
    };
  return {
    bin: r.binary,
    args: [
      '--kubeconfig',
      r.kubeconfig,
      '--request-timeout=8s',
      '--namespace',
      r.namespace,
      'exec',
      '-i',
      r.pod,
      '-c',
      r.container,
      '--',
      remoteTool,
    ],
  };
}

export async function runTable(r: Runner, raw: string, signal: AbortSignal) {
  const input: unknown = JSON.parse(raw);
  const command =
    input && typeof input === 'object' && 'action' in input ? fileCommand.parse(input) : undefined;
  if (command && !hasProjectFiles(r)) throw Error('本环境未启用项目文件。');
  if (command?.action === 'list_reports')
    return JSON.stringify({ templates: r.workspaceIds.length === 1 ? (r.reports ?? []) : [] });
  const report =
    command?.action === 'run_report' || command?.action === 'report_snapshot' ? command : undefined;
  const registration = report && r.reports?.find((item) => item.id === report.template);
  if (
    report &&
    (!registration ||
      r.workspaceIds.length !== 1 ||
      (report.action === 'run_report' && report.templateSha256 !== registration.sha256))
  )
    throw Error('报表未注册或快照已过期。');
  const payload =
    report && registration
      ? { ...report, workspaceId: r.workspaceIds[0], templateSha256: registration.sha256 }
      : (command ?? table.parse(input));
  const { bin, args } = invocation(r);
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        NODE_ENV: 'production',
        PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
        LANG: 'C',
        ...(r.kind === 'local' &&
          r.reportDirectory && {
            SHOPGATE_REPORT_TEMPLATES: r.reportDirectory,
            SHOPGATE_REPORT_WORKSPACE: r.workspaceIds[0],
          }),
        ...(r.kind === 'local' && r.readDirectory && { SHOPGATE_TABLE_FILES: r.readDirectory }),
      },
      shell: false,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    const abort = () => child.kill('SIGKILL');
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(9000)]);
    deadline.addEventListener('abort', abort, { once: true });
    if (deadline.aborted) abort();
    child.once('error', () => reject(Error('运行环境无法启动。')));
    child.stdin.on('error', () => {
      /* close reports a refused or interrupted command */
    });
    child.stdout.on('data', (b: Buffer) => {
      size += b.length;
      if (size > 16000) abort();
      else chunks.push(b);
    });
    child.once('close', (code) => {
      deadline.removeEventListener('abort', abort);
      if (code !== 0 || deadline.aborted || size > 16000) {
        reject(Error('环境执行未完成。'));
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (report && registration) {
          resolve(JSON.stringify(reportResponse(parsed, report, registration.sha256)));
          return;
        }
        if (command?.action === 'list') {
          resolve(JSON.stringify(files.parse(parsed)));
          return;
        }
        if (command?.action === 'read') {
          const out = content.parse(parsed);
          if (
            out.file !== command.file ||
            (out.next !== null && out.next !== (command.offset ?? 0) + out.text.length)
          )
            throw Error();
          resolve(JSON.stringify(out));
          return;
        }
        const result = stats.parse(parsed);
        if (
          result.rows > 10000 ||
          !result.columns.length ||
          result.columns.some(
            (col) =>
              col.empty + col.filled !== result.rows ||
              col.numbers > col.filled ||
              (col.numbers === 0
                ? col.min !== null || col.max !== null
                : col.min === null || col.max === null || col.min > col.max),
          )
        )
          throw Error();
        if (command?.action === 'profile_file') {
          resolve(JSON.stringify(result));
          return;
        }
        if (!('rows' in payload)) throw Error();
        if (
          result.rows !== payload.rows.length ||
          result.columns.length !== payload.columns.length ||
          result.columns.some((col, i) => col.name !== payload.columns[i])
        )
          throw Error();
        resolve(JSON.stringify(result));
      } catch {
        reject(Error('运行环境返回的列统计无效。'));
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}
