import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { delimited, loadBytes } from './profile-files.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const decode = (bytes) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const id = /^[a-z][a-z0-9-]{0,54}$/;
const column = /^[\p{L}_][\p{L}\p{N}_ -]{0,47}$/u;
const hex = /^[a-f0-9]{64}$/;
function check(ok) {
  if (!ok) throw Error('报表模板、输入或快照无效。');
}
function keys(obj, names) {
  return (
    obj &&
    typeof obj === 'object' &&
    !Array.isArray(obj) &&
    Object.keys(obj).length === names.length &&
    names.every((k) => Object.hasOwn(obj, k))
  );
}
function columns(value, max) {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= max &&
    value.every((v) => typeof v === 'string' && column.test(v) && v.trim() === v)
  );
}
function separate(a, b) {
  const rel = path.relative(a, b);
  return rel === '..' || rel.startsWith('..' + path.sep);
}
function millionths(value) {
  check(typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 9e9);
  const fixed = value.toFixed(6);
  check(Number(fixed) === value);
  return BigInt(fixed.replace('.', ''));
}

export async function reportRoots(dataDir, templateDir) {
  check(dataDir && templateDir && path.isAbsolute(dataDir) && path.isAbsolute(templateDir));
  const roots = await Promise.all([realpath(dataDir), realpath(templateDir)]);
  check(separate(roots[0], roots[1]) && separate(roots[1], roots[0]));
  return roots;
}
export async function reportFile(dataDir, templateDir, workspace, cmd, profile) {
  check(workspace && workspace === cmd.workspaceId);
  const run = cmd.action === 'run_report';
  check(
    (run || cmd.action === 'report_snapshot') &&
      keys(cmd, [
        'action',
        'template',
        'file',
        'workspaceId',
        'templateSha256',
        ...(run ? ['sourceSha256'] : []),
      ]),
  );
  check(
    typeof cmd.template === 'string' &&
      id.test(cmd.template) &&
      typeof cmd.workspaceId === 'string' &&
      /^[a-zA-Z0-9_.:-]{1,120}$/.test(cmd.workspaceId) &&
      hex.test(cmd.templateSha256) &&
      (!run || hex.test(cmd.sourceSha256)),
  );
  check(typeof cmd.file === 'string' && /\.(csv|json)$/i.test(cmd.file));
  const [dataRoot, templateRoot] = await reportRoots(dataDir, templateDir);
  const bytes = await loadBytes(templateRoot, cmd.template + '.json', 8192);
  check(hash(bytes) === cmd.templateSha256);
  const spec = JSON.parse(decode(bytes));
  check(
    keys(spec, ['version', 'id', 'workspaceId', 'groupBy', 'sum', 'sort', 'limit']) &&
      spec.version === 1 &&
      spec.id === cmd.template &&
      spec.workspaceId === cmd.workspaceId &&
      columns(spec.groupBy, 3) &&
      columns(spec.sum, 4),
  );
  const names = [...spec.groupBy, ...spec.sum];
  check(
    new Set(names).size === names.length &&
      keys(spec.sort, ['column', 'direction']) &&
      spec.sum.includes(spec.sort.column) &&
      ['asc', 'desc'].includes(spec.sort.direction) &&
      Number.isInteger(spec.limit) &&
      spec.limit >= 1 &&
      spec.limit <= 32,
  );
  const data = await loadBytes(dataRoot, cmd.file);
  const sourceSha256 = hash(data);
  check(!run || sourceSha256 === cmd.sourceSha256);
  const text = decode(data);
  const table = /\.csv$/i.test(cmd.file) ? delimited(text, ',') : JSON.parse(text);
  check(keys(table, ['columns', 'rows']));
  profile(table, 10000);
  check(columns(table.columns, 40) && names.every((c) => table.columns.includes(c)));
  const snapshot = {
    template: cmd.template,
    file: cmd.file,
    templateSha256: cmd.templateSha256,
    sourceSha256,
    sourceRows: table.rows.length,
    columns: names,
  };
  if (!run) return snapshot;
  const dims = spec.groupBy.map((c) => table.columns.indexOf(c)),
    sums = spec.sum.map((c) => table.columns.indexOf(c));
  const groups = new Map();
  for (const row of table.rows) {
    const labels = dims.map((i) => row[i]);
    check(labels.every((x) => typeof x !== 'string' || (x.length <= 64 && !/[\x00-\x1f\x7f]/u.test(x))));
    const key = JSON.stringify(labels);
    let group = groups.get(key);
    if (!group) {
      check(groups.size < 512);
      group = { key, labels, totals: sums.map(() => 0n) };
      groups.set(key, group);
    }
    sums.forEach((i, j) => {
      if (row[i] !== null && row[i] !== '') group.totals[j] += millionths(row[i]);
    });
  }
  const sort = spec.sum.indexOf(spec.sort.column),
    direction = spec.sort.direction === 'asc' ? 1 : -1;
  const ordered = Array.from(groups.values()).sort((a, b) =>
    a.totals[sort] === b.totals[sort]
      ? a.key < b.key
        ? -1
        : a.key > b.key
          ? 1
          : 0
      : a.totals[sort] < b.totals[sort]
        ? -direction
        : direction,
  );
  const rows = ordered.slice(0, spec.limit).map((g) => [
    ...g.labels,
    ...g.totals.map((v) => {
      check(v <= 9007199254740991n && v >= -9007199254740991n);
      const n = Number(v) / 1e6;
      check(millionths(n) === v);
      return n;
    }),
  ]);
  const result = { ...snapshot, rows };
  check(Buffer.byteLength(JSON.stringify(result)) < 15000);
  return { ...result, resultSha256: hash(JSON.stringify(result)) };
}
