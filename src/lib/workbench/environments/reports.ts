import { createHash } from 'node:crypto';
import { z } from 'zod';

const template = z.string().regex(/^[a-z][a-z0-9-]{0,54}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const file = z
  .string()
  .min(1)
  .max(160)
  .regex(/^(?!\.)[^/\\\x00-\x1f\x7f]+\.(csv|json)$/i);
export const reportCatalogCommand = z.strictObject({ action: z.literal('list_reports') });
export const snapshotCommand = z.strictObject({ action: z.literal('report_snapshot'), template, file });
export const runReportCommand = z.strictObject({
  action: z.literal('run_report'),
  template,
  file,
  templateSha256: digest,
  sourceSha256: digest,
});
const snapshot = z.strictObject({
  template,
  file,
  templateSha256: digest,
  sourceSha256: digest,
  sourceRows: z.number().int().min(0).max(10000),
  columns: z
    .array(z.string().regex(/^[\p{L}_][\p{L}\p{N}_ -]{0,47}$/u))
    .min(2)
    .max(7)
    .refine((cols) => new Set(cols).size === cols.length),
});
const result = snapshot.extend({
  rows: z
    .array(
      z
        .array(z.union([z.string().max(64), z.number().finite(), z.boolean(), z.null()]))
        .min(2)
        .max(7),
    )
    .max(32),
  resultSha256: digest,
});
export type ReportSnapshot = z.infer<typeof snapshot>;
export type ReportResult = z.infer<typeof result>;
type Request = z.infer<typeof snapshotCommand> | z.infer<typeof runReportCommand>;

export function reportResponse(raw: unknown, cmd: Request, templateSha256: string) {
  const aggregate = cmd.action === 'run_report' ? result.parse(raw) : undefined;
  const out = aggregate ?? snapshot.parse(raw);
  if (out.file !== cmd.file || out.template !== cmd.template || out.templateSha256 !== templateSha256)
    throw Error('报表快照不匹配。');
  if (!aggregate) return out;
  if (
    cmd.action !== 'run_report' ||
    out.sourceSha256 !== cmd.sourceSha256 ||
    aggregate.rows.length > out.sourceRows ||
    aggregate.rows.some((row) => row.length !== out.columns.length)
  )
    throw Error('报表结果无效。');
  const { resultSha256, ...contents } = aggregate;
  const expected = createHash('sha256').update(JSON.stringify(contents)).digest('hex');
  if (expected !== resultSha256) throw Error('报表结果摘要不匹配。');
  return aggregate;
}
