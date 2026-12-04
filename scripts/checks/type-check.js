#!/usr/bin/env node

const { spawn } = require('child_process');
const { compilerNodeOptions } = require('../shared/build-memory');
const path = require('path');
const { withNextArtifactLock } = require('../shared/next-artifact-lock');

const rootDir = path.join(__dirname, '..', '..');

function run(command, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [require.resolve(command), ...args], {
      cwd: rootDir,
      stdio: 'inherit',
      env: {
        ...process.env,
        ...env,
      },
    });

    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${command} ${args.join(' ')} exited with code ${code ?? 'null'}, signal ${signal ?? 'null'}`));
    });
  });
}

async function main() {
  await withNextArtifactLock(rootDir, 'type-check', async () => {
    await run('next/dist/bin/next', ['typegen']);
    // Next dev owns .next/dev/types and may rewrite those files while tsc is
    // reading them. Typegen emits the stable route contract under .next/types,
    // so the deterministic check deliberately excludes the live dev tree.
    await run('typescript/bin/tsc', ['--noEmit', '--project', 'tsconfig.typecheck.json'], {
      NODE_OPTIONS: compilerNodeOptions(process.env.NODE_OPTIONS, 4096),
    });
  });
}

main().catch((error) => {
  console.error('[type-check] Failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
