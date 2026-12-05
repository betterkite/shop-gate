import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runnerCatalog, type Runner } from './registry';
import { runTable } from './run';
import { reportResponse, type ReportSnapshot } from './reports';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const template = {
  id: 'store-sales',
  version: 1,
  workspaceId: 'shop',
  groupBy: ['门店'],
  sum: ['收入'],
  sort: { column: '收入', direction: 'desc' },
  limit: 2,
};
const csv = '门店,收入\n东店,10.20\n西店,20\n东店,9.81\n南店,3\n';
describe('workspace business reports through the fixed local helper', () => {
  let root: string, data: string, templates: string, runner: Runner;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'shopgate-report-'));
    data = join(root, 'data');
    templates = join(root, 'templates');
    await Promise.all([mkdir(data), mkdir(templates)]);
    await writeFile(join(data, 'orders.csv'), csv);
    await writeFile(join(templates, template.id + '.json'), JSON.stringify(template));
    runner = {
      id: 'reports',
      label: '门店报表',
      kind: 'local',
      workspaceIds: ['shop'],
      readDirectory: data,
      reportDirectory: templates,
      reports: [{ id: template.id, sha256: sha(JSON.stringify(template)) }],
    };
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const invoke = async (command: unknown, r = runner) =>
    JSON.parse(await runTable(r, JSON.stringify(command), AbortSignal.timeout(6000)));
  const preview = (file = 'orders.csv') =>
    invoke({ action: 'report_snapshot', template: template.id, file }) as Promise<ReportSnapshot>;
  const execute = (s: ReportSnapshot) => ({
    action: 'run_report' as const,
    file: s.file,
    template: s.template,
    templateSha256: s.templateSha256,
    sourceSha256: s.sourceSha256,
  });
  it('pins the raw CSV bytes, sums decimals, sorts and limits results, then rejects modified bytes', async () => {
    expect((await invoke({ action: 'list_reports' })).templates).toEqual(runner.reports);
    const s = await preview();
    expect(s).toMatchObject({ sourceRows: 4, sourceSha256: sha(csv), columns: ['门店', '收入'] });
    const result = await invoke(execute(s));
    expect(result.rows).toEqual([
      ['东店', 20.01],
      ['西店', 20],
    ]);
    const { resultSha256, ...body } = result;
    expect(resultSha256).toBe(sha(JSON.stringify(body)));
    expect(() => reportResponse({ ...result, rows: [['伪造', 9]] }, execute(s), s.templateSha256)).toThrow();
    await writeFile(join(data, 'orders.csv'), csv + '西店,1\n');
    await expect(invoke(execute(s))).rejects.toThrow();
  });
  it('executes JSON tables and fails closed on changes to the registered template', async () => {
    await writeFile(
      join(data, 'stock.json'),
      JSON.stringify({
        columns: ['门店', '收入'],
        rows: [
          ['甲', 0.1],
          ['甲', 0.2],
        ],
      }),
    );
    const s = await preview('stock.json');
    expect((await invoke(execute(s))).rows).toEqual([['甲', 0.3]]);
    await writeFile(join(templates, template.id + '.json'), JSON.stringify({ ...template, limit: 1 }));
    await expect(invoke(execute(s))).rejects.toThrow();
  });
  it('isolates workspace, template, filenames and mutable command fields', async () => {
    expect(runnerCatalog('other', JSON.stringify([runner]))).toEqual([]);
    expect(() =>
      runnerCatalog('shop', JSON.stringify([{ ...runner, workspaceIds: ['shop', 'other'] }])),
    ).toThrow();
    expect(() =>
      runnerCatalog('shop', JSON.stringify([runner, { ...runner, id: 'another', workspaceIds: ['other'] }])),
    ).toThrow();
    const cmd = { action: 'report_snapshot', template: template.id, file: 'orders.csv' };
    await expect(invoke(cmd, { ...runner, workspaceIds: ['other'] })).rejects.toThrow();
    for (const override of [
      { template: 'undeployed' },
      { file: '../orders.csv' },
      { file: 'https://example.invalid/a.csv' },
      { sort: 'asc' },
      { workspaceId: 'other' },
      { action: 'exec' },
    ])
      await expect(invoke({ ...cmd, ...override })).rejects.toThrow();
    await symlink(join(data, 'orders.csv'), join(data, 'link.csv'));
    await expect(preview('link.csv')).rejects.toThrow();
    const link = join(root, 'report-alias');
    await symlink(data, link);
    await expect(
      invoke(cmd, { ...runner, kind: 'local', readDirectory: data, reportDirectory: link }),
    ).rejects.toThrow();
  });
  it('rejects invalid templates, untrusted columns, excessive groups and oversized data', async () => {
    const s = await preview();
    await writeFile(join(data, 'orders.csv'), '门店,其他\n甲,1\n');
    await expect(preview()).rejects.toThrow();
    await writeFile(
      join(data, 'orders.csv'),
      '门店,收入\n' + Array.from({ length: 513 }, (_, i) => i + ',1').join('\n'),
    );
    await expect(invoke(execute(await preview()))).rejects.toThrow();
    await writeFile(join(data, 'orders.csv'), 'x'.repeat(2 * 1024 * 1024 + 1));
    await expect(preview()).rejects.toThrow();
    await writeFile(join(data, 'orders.csv'), csv);
    for (const spec of [
      { ...template, select: 'expression' },
      { ...template, sort: { column: 'missing', direction: 'desc' } },
      { ...template, limit: 33 },
      { ...template, groupBy: ['收入'] },
    ]) {
      const text = JSON.stringify(spec);
      await writeFile(join(templates, template.id + '.json'), text);
      await expect(
        invoke(
          { action: 'report_snapshot', file: s.file, template: s.template },
          { ...runner, reports: [{ id: s.template, sha256: sha(text) }] },
        ),
      ).rejects.toThrow();
    }
  });
});
