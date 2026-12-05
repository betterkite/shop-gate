import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { create } from 'tar';
import { afterAll, beforeAll, expect, it } from 'vitest';

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const builderRequire = createRequire(require.resolve('app-builder-lib/package.json'));
const rebuildRequire = createRequire(builderRequire.resolve('@electron/rebuild'));
const gyp = rebuildRequire.resolve('node-gyp/bin/node-gyp.js');
const version = '22.19.0';
const release = 'node-v' + version;
const filename = release + '-headers.tar.gz';
const header = path.join('include', 'node', 'demo.h');
let root: string;
let server: Server;
let mirror: string;
const requests: string[] = [];

function installHeaders(cache: string, url: string, flags: string[] = []) {
  return run(process.execPath, [
    gyp, 'install', '--target=' + version, '--devdir=' + cache, '--dist-url=' + url, ...flags,
  ], {
    env: {
      NODE_ENV: 'test',
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
      HOME: root, USERPROFILE: root, TMPDIR: root, TMP: root, TEMP: root, NO_PROXY: '127.0.0.1',
    },
  });
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'shopgate-desktop-headers-'));
  await mkdir(path.join(root, release, 'include', 'node'), { recursive: true });
  await writeFile(path.join(root, release, header), '/* Shop Gate test header */\n');
  await writeFile(path.join(root, release, 'notes.txt'), 'archive metadata');
  await create({ cwd: root, gzip: true, file: path.join(root, filename) }, [release]);

  const files = new Map([[filename, await readFile(path.join(root, filename))]]);
  if (process.platform === 'win32') {
    const arch = process.arch === 'ia32' ? 'x86' : process.arch;
    files.set('win-' + arch + '/node.lib', Buffer.from('test import library'));
  }
  const checksums = Array.from(files, ([name, data]) =>
    createHash('sha256').update(data).digest('hex') + '  ' + name,
  );
  files.set('SHASUMS256.txt', Buffer.from(checksums.join('\n') + '\n'));
  const prefix = '/v' + version + '/';
  const routes = new Map<string, Buffer>();
  for (const [name, data] of files) {
    routes.set(prefix + name, data);
    routes.set('/broken' + prefix + name, data);
  }
  const wrongChecksums = checksums.map(line => line.endsWith(filename) ? '0'.repeat(64) + '  ' + filename : line);
  routes.set('/broken' + prefix + 'SHASUMS256.txt', Buffer.from(wrongChecksums.join('\n') + '\n'));
  server = createServer((req, res) => {
    const url = req.url ?? '/';
    requests.push(url);
    const data = routes.get(url);
    res.writeHead(data ? 200 : 404).end(data);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  mirror = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});

afterAll(async () => {
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  if (root) await rm(root, { recursive: true, force: true });
});

it('extracts a desktop tool archive through electron-builder', async () => {
  const { extractArchive } = builderRequire('./out/util/electronGet.js');
  const destination = path.join(root, 'desktop-tool');
  await extractArchive(path.join(root, filename), destination);
  expect(await readFile(path.join(destination, header), 'utf8')).toContain('test header');
});

it.each(['file', 'download'])('installs node-gyp headers from %s', async (source) => {
  const cache = path.join(root, source);
  const flags = source === 'file' ? ['--tarball=' + path.join(root, filename)] : [];
  const start = requests.length;
  await installHeaders(cache, mirror, flags);
  const installed = path.join(cache, version);
  expect(await readFile(path.join(installed, header), 'utf8')).toContain('test header');
  await expect(access(path.join(installed, 'notes.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  const fetched = requests.slice(start);
  expect(fetched.includes('/v' + version + '/' + filename)).toBe(source === 'download');
  if (source === 'download') expect(fetched).toContain('/v' + version + '/SHASUMS256.txt');
}, 30_000);

it('rejects downloaded headers when the published checksum differs', async () => {
  const cache = path.join(root, 'bad-checksum');
  await expect(installHeaders(cache, mirror + '/broken')).rejects.toMatchObject({
    stderr: expect.stringMatching(/local checksum .* not match remote/),
  });
  await expect(access(path.join(cache, version, header))).rejects.toMatchObject({ code: 'ENOENT' });
}, 30_000);
