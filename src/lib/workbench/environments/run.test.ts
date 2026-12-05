import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { catalogFor } from '../connections/catalog';
import { readRemote } from '../connections/adapters';
import { invocation, runTable } from './run';
import type { Runner } from './registry';

const local = { id: 'sample', label: '本机表格检查', workspaceIds: ['shop'], kind: 'local' } as const;
describe('managed table runtimes', () => {
  it('actually runs a local process and returns row and column statistics', async () => {
    const env = { SHOPGATE_WORKBENCH_RUNNERS: JSON.stringify([local]) };
    expect(catalogFor('other', env).some((r) => r.runner)).toBe(false);
    const target = catalogFor('shop', env).find((r) => r.runner)!;
    const text = await readRemote(
      target,
      JSON.stringify({
        columns: ['件数', '商品'],
        rows: [
          [3, '纸巾'],
          [6, null],
        ],
      }),
      AbortSignal.timeout(4000),
      fetch,
    );
    expect(JSON.parse(text)).toEqual({
      rows: 2,
      columns: [
        { name: '件数', filled: 2, empty: 0, numbers: 2, min: 3, max: 6 },
        { name: '商品', filled: 1, empty: 1, numbers: 0, min: null, max: null },
      ],
    });
    await expect(
      runTable(target.runner!, JSON.stringify({ columns: ['a'], rows: [[1, 2]] }), AbortSignal.timeout(1000)),
    ).rejects.toThrow();
  });
  it('reads only allowed files on the workspace mount and paginates filenames', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shopgate-tables-'));
    const runner: Runner = { ...local, workspaceIds: ['shop'], readDirectory: root };
    const invoke = (input: unknown) =>
      runTable(runner, JSON.stringify(input), AbortSignal.timeout(4000)).then((text) => JSON.parse(text));
    try {
      await writeFile(join(root, 'sales.csv'), '商品,件数\n雨伞,5\n手套,7\n');
      await writeFile(join(root, '.private.csv'), '隐藏文件');
      await symlink(join(root, 'sales.csv'), join(root, 'link.csv'));
      for (let i = 0; i < 51; i++)
        await writeFile(join(root, 'p' + String(i).padStart(2, '0') + '.txt'), '文件');
      const first = await invoke({ action: 'list' });
      expect(first.files).toHaveLength(50);
      expect(await invoke({ action: 'list', after: first.next })).toEqual({
        files: ['p50.txt', 'sales.csv'],
        next: null,
      });
      const preview = await invoke({ action: 'read', file: 'sales.csv' });
      expect(preview.text).toContain('手套,7');
      const profile = await invoke({ action: 'profile_file', file: 'sales.csv' });
      expect(profile.rows).toBe(2);
      expect(profile.columns[1]).toMatchObject({ name: '件数', min: 5, max: 7 });
      for (const file of ['link.csv', '.private.csv', '../sales.csv'])
        await expect(invoke({ action: 'read', file })).rejects.toThrow();
      await expect(
        runTable(
          { ...runner, readDirectory: undefined },
          JSON.stringify({ action: 'list' }),
          AbortSignal.timeout(1000),
        ),
      ).rejects.toThrow('未启用项目文件');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('pins the remote SSH or K3s helper to the operator configuration', () => {
    const common = { id: 'r', label: '检查表格', workspaceIds: ['shop'] };
    const ssh: Runner = {
      ...common,
      kind: 'ssh',
      host: 'ops.example.invalid',
      user: 'shopgate',
      port: 22,
      identityFile: '/run/shopgate/id',
      knownHostsFile: '/run/shopgate/hosts',
    };
    const k3s: Runner = {
      ...common,
      kind: 'k3s',
      binary: '/usr/local/bin/kubectl',
      kubeconfig: '/run/shopgate/config',
      namespace: 'shop',
      pod: 'data',
      container: 'reader',
    };
    expect(invocation(ssh).args).toContain('StrictHostKeyChecking=yes');
    expect(invocation(ssh).args.at(-1)).toBe('/usr/local/bin/shopgate-profile-table');
    expect(invocation(k3s).args.slice(-6)).toEqual([
      '-i',
      'data',
      '-c',
      'reader',
      '--',
      '/usr/local/bin/shopgate-profile-table',
    ]);
    expect(() =>
      catalogFor('shop', {
        SHOPGATE_WORKBENCH_RUNNERS: JSON.stringify([{ ...ssh, host: '-oForwardAgent=yes' }]),
      }),
    ).toThrow();
  });
});
