// npm run test:workbench:browser runs in a new private directory and keeps a sibling *.summary.json.
// --directory selects its parent. With --keep or --serve-only, the supplied empty directory
// itself holds the live environment, credentials and full inspection evidence.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, realpath, cp, copyFile, lstat, readFile, writeFile } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import { withRunDirectory } from './isolation.mjs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const { values } = parseArgs({ options: {
  dependencies: { type: 'string' }, directory: { type: 'string' }, port: { type: 'string' }, keep: { type: 'boolean' }, 'serve-only': { type: 'boolean' },
  'omit-response-id': { type: 'boolean' },
} });
const source = await realpath(process.cwd());
assert(existsSync(path.join(source, 'prisma/migrations/20261204010400_workbench_automation/migration.sql')), 'Run from the product checkout');
const chrome = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium', '/usr/bin/google-chrome'].find(candidate => existsSync(candidate));
assert(chrome, 'Install Playwright Chromium or a local Chrome browser before running acceptance');
const port = Number(values.port ?? 0);
assert(Number.isInteger(port) && port >= 0 && port <= 65535);
// A local checkout may still contain dependencies from an earlier revision. Accept a clean
// installation of this exact lockfile, and verify the packages actually installed there.
const dependencyRoot = await realpath(values.dependencies ?? source);
const sourceLock = await readFile(path.join(source, 'package-lock.json'), 'utf8');
assert.equal(await readFile(path.join(dependencyRoot, 'package-lock.json'), 'utf8'), sourceLock, 'Dependency checkout has a different package lock');
const expectedPackages = JSON.parse(sourceLock).packages;
const installed = JSON.parse(await readFile(path.join(dependencyRoot, 'node_modules/.package-lock.json'), 'utf8')).packages;
for (const [location, pkg] of Object.entries(installed)) {
  if (!location) continue;
  const expected = expectedPackages[location];
  assert(expected && expected.version === pkg.version && expected.integrity === pkg.integrity,
    'Installed dependency differs from package-lock.json: ' + location + '. Run npm ci or supply --dependencies with a clean installation.');
}
const cancellation = new AbortController();
const interrupted = () => cancellation.abort();
for (const name of ['SIGTERM', 'SIGINT']) process.on(name, interrupted);

async function run(root) {
  const { signal } = cancellation;
  const app = path.join(root, 'checkout');
  await mkdir(app);
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '--',
    'src', 'config', 'prisma', 'scripts', 'public', '*.config.js', '*.config.mjs', 'tailwind.config.ts',
    'tsconfig.json', 'vitest.config.ts', 'next-env.d.ts', 'package.json', 'package-lock.json', 'components.json',
  ], { encoding: 'utf8' }).split('\0').filter(Boolean);
  // Product imports the versioned, shipped skills directly from these tracked assets.
  files.push(...execFileSync('git', ['ls-files', '-z', '--', '.pi/skills', '.pi/skill-packages',
    '.pi/skills.registry.json', '.pi/skills.lock.json', '.pi/skills.changelog.json'],
  { encoding: 'utf8' }).split('\0').filter(Boolean));
  const hash = createHash('sha256');
  let copiedFiles = 0;
  for (const file of files.sort()) {
    if (file.split('/').some(part => /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|node_modules|\.git)$|\.(?:pem|key)$/.test(part))) continue;
    signal.throwIfAborted();
    if (!(await lstat(file)).isFile()) continue;
    await mkdir(path.dirname(path.join(app, file)), { recursive: true });
    await copyFile(file, path.join(app, file), constants.COPYFILE_FICLONE);
    hash.update(file + '\0').update(createHash('sha256').update(await readFile(path.join(app, file))).digest());
    copiedFiles++;
  }
  console.log('Isolated checkout:', app);
  const modules = path.join(app, 'node_modules');
  if (process.platform === 'darwin') {
    execFileSync('cp', ['-cR', path.join(dependencyRoot, 'node_modules'), modules]);
  } else {
    await cp(path.join(dependencyRoot,'node_modules'), modules, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
  }
  await mkdir(path.join(root, 'home'), { mode: 0o700 });
  await mkdir(path.join(root, 'scratch'), { mode: 0o700 });
  const env = {
    PATH: [path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(path.delimiter),
    HOME: path.join(root, 'home'), TMPDIR: path.join(root, 'scratch'), LANG: 'en_US.UTF-8',
    NEXT_TELEMETRY_DISABLED: '1', npm_config_offline: 'true', NO_UPDATE_NOTIFIER: '1',
    CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: '1', QA125_CHROMIUM: chrome,
  };
  await writeFile(path.join(root, 'snapshot.json'), JSON.stringify({
    revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    branch: execFileSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).trim(), copiedFiles, sourceSha256: hash.digest('hex'), responseIds: values['omit-response-id'] ? 'omitted' : 'present',
  }, null, 2), { mode: 0o600 });
  signal.throwIfAborted();
  const child = spawn(process.execPath, ['scripts/checks/workbench-acceptance/host.mjs', String(port),
    ...(values.keep || values['serve-only'] ? ['--keep'] : []), ...(values['serve-only'] ? ['--serve-only'] : []),
    ...(values['omit-response-id'] ? ['--omit-response-id'] : [])],
  { cwd: app, env, stdio: 'inherit' });
  const stop = () => child.kill('SIGTERM');
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve(signal.aborted ? 1 : (code ?? 1)));
    });
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

try {
  process.exitCode = await withRunDirectory({ directory: values.directory, keep: values.keep || values['serve-only'] }, run);
} finally {
  for (const name of ['SIGTERM', 'SIGINT']) process.off(name, interrupted);
}
