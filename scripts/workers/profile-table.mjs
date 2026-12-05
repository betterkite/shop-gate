#!/usr/bin/env node
// Shared by the local worker and operator-provisioned remote environments.
import { projectFile } from './profile-files.mjs';
import { realpath } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
export function profileTable(value, maxRows = 500) {
  if (
    !Array.isArray(value?.columns) ||
    value.columns.length < 1 ||
    value.columns.length > 40 ||
    !value.columns.every((k) => typeof k === 'string' && k.trim() && k.length < 100) ||
    new Set(value.columns).size !== value.columns.length ||
    !Array.isArray(value.rows) ||
    value.rows.length > maxRows
  ) {
    throw new Error('表格格式无效');
  }
  const fields = value.columns.map((name) => ({
    name,
    filled: 0,
    empty: 0,
    numbers: 0,
    min: null,
    max: null,
  }));
  for (const row of value.rows) {
    if (!Array.isArray(row) || row.length !== fields.length) throw new Error('列数不一致');
    row.forEach((v, i) => {
      const field = fields[i];
      if (v === null || v === '') {
        field.empty++;
        return;
      }
      if (!['number', 'boolean', 'string'].includes(typeof v)) throw new Error('单元格格式无效');
      field.filled++;
      if (typeof v === 'number') {
        if (!Number.isFinite(v)) throw new Error('数字无效');
        field.numbers++;
        field.min = field.min === null ? v : Math.min(v, field.min);
        field.max = field.max === null ? v : Math.max(v, field.max);
      }
    });
  }
  return { rows: value.rows.length, columns: fields };
}

if (
  process.argv[1] &&
  pathToFileURL(await realpath(process.argv[1]).catch(() => process.argv[1])).href === import.meta.url
) {
  try {
    const parts = [];
    let bytes = 0;
    for await (const b of process.stdin) {
      bytes += b.length;
      if (bytes > 4096) throw new Error('输入超过 4 KiB');
      parts.push(b);
    }
    const input = JSON.parse(Buffer.concat(parts).toString('utf8'));
    let result;
    if (input.action === 'report_snapshot' || input.action === 'run_report') {
      const { reportFile } = await import('./profile-report.mjs');
      result = await reportFile(
        process.env.SHOPGATE_TABLE_FILES,
        process.env.SHOPGATE_REPORT_TEMPLATES,
        process.env.SHOPGATE_REPORT_WORKSPACE,
        input,
        profileTable,
      );
    } else if (input.action) {
      if (process.env.SHOPGATE_REPORT_TEMPLATES) {
        const { reportRoots } = await import('./profile-report.mjs');
        await reportRoots(process.env.SHOPGATE_TABLE_FILES, process.env.SHOPGATE_REPORT_TEMPLATES);
      }
      result = await projectFile(process.env.SHOPGATE_TABLE_FILES, input, profileTable);
    } else {
      result = profileTable(input);
    }
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch {
    process.stderr.write('无法读取表格。\n');
    process.exitCode = 1;
  }
}
