import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const stages = ['assignViewerInBrowser', 'bindConnectors', 'publishAgent', 'publishFlow', 'scheduleByBrowser',
  'durableTrigger', 'awaitHuman', 'refuseUnauthorized', 'approveInBrowser', 'verifyReceiptAfterReload',
  'chatViaLoopback', 'mountedFiles', 'marketplaceReport', 'appStudio', 'workspaceSettingsAndNodeHistory', 'responsiveNavigation'];

async function readJson(root, file, fallback) {
  try { return JSON.parse(await readFile(path.join(root, file), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return fallback;
    throw error;
  }
}

async function writeSummary(root, exitCode) {
  const evidence = await readJson(root, 'evidence.json', {});
  const navigation = await readJson(root, 'navigation.json', []);
  const snapshot = await readJson(root, 'snapshot.json', {});
  // Only fixed stage names, counts and snapshot hashes leave the disposable directory.
  const completed = evidence?.stages ?? {};
  const summary = {
    passed: exitCode === 0 && evidence?.passed === true,
    exitCode,
    sourceSha256: /^[a-f0-9]{64}$/.test(snapshot?.sourceSha256) ? snapshot.sourceSha256 : null,
    completedStages: stages.filter(name => Object.hasOwn(completed, name)),
    inboxMessages: Number.isSafeInteger(completed.verifyReceiptAfterReload?.inboxMessages)
      ? completed.verifyReceiptAfterReload.inboxMessages : null,
    navigationViews: Array.isArray(navigation) ? navigation.length : 0,
    navigationFailures: Array.isArray(navigation) ? navigation.filter(row => row?.error).length : 0,
  };
  const file = root + '.summary.json';
  await writeFile(file, JSON.stringify(summary, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log('Acceptance summary:', file);
}

export async function withRunDirectory({ directory, keep }, execute) {
  const parent = await realpath(directory ?? tmpdir());
  if (directory && keep) {
    assert.deepEqual(await readdir(parent), [], 'A retained run requires an empty supplied directory');
    return execute(parent);
  }
  // The caller owns the parent, including files added there during the run.
  const root = await mkdtemp(path.join(parent, 'shop-gate-125-'));
  if (keep) return execute(root);
  const identity = await lstat(root, { bigint: true });
  let code = 1;
  try {
    code = await execute(root);
    return code;
  } finally {
    const current = await lstat(root, { bigint: true });
    assert(current.isDirectory() && current.ino === identity.ino && current.dev === identity.dev,
      'Refusing cleanup because the private run directory was replaced');
    try { await writeSummary(root, code); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  }
}
