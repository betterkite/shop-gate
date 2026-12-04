import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { withRunDirectory } from './isolation.mjs';

async function callerDirectory(t) {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), 'qa125-lifecycle-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  return parent;
}

for (const outcome of ['pass', 'child failure', 'setup error']) {
  test(outcome + ' cleans the private checkout and keeps caller files and a redacted summary', async t => {
    const directory = await callerDirectory(t);
    const sentinel = path.join(directory, 'checkout');
    await writeFile(sentinel, 'caller owned');
    let sandbox;
    const secret = 'synthetic-private-value';
    const run = withRunDirectory({ directory }, async root => {
      sandbox = root;
      await mkdir(path.join(root, 'checkout', 'node_modules'), { recursive: true });
      await mkdir(path.join(root, 'postgres'));
      await writeFile(path.join(root, 'visual-login.json'), secret);
      await symlink(sentinel, path.join(root, 'caller-link'));
      await writeFile(path.join(directory, 'created-during-run'), 'preserve');
      if (outcome === 'setup error') throw Error('setup failed');
      await writeFile(path.join(root, 'evidence.json'), JSON.stringify({
        passed: outcome === 'pass', stages: { [secret]: secret, verifyReceiptAfterReload: { inboxMessages: 1, receipt: secret } },
        failure: { message: secret },
      }));
      return outcome === 'pass' ? 0 : 3;
    });
    if (outcome === 'setup error') await assert.rejects(run, /setup failed/);
    else assert.equal(await run, outcome === 'pass' ? 0 : 3);
    const file = path.basename(sandbox) + '.summary.json';
    assert.deepEqual((await readdir(directory)).sort(), ['checkout', 'created-during-run', file].sort());
    assert.equal(await readFile(sentinel, 'utf8'), 'caller owned');
    const result = await readFile(path.join(directory, file), 'utf8');
    assert(!result.includes(secret));
    assert.equal(JSON.parse(result).passed, outcome === 'pass');
    assert.equal(JSON.parse(result).exitCode, outcome === 'pass' ? 0 : outcome === 'child failure' ? 3 : 1);
  });
}

test('an implicit run removes its sandbox and retains only its summary', async t => {
  let sandbox;
  await withRunDirectory({}, async root => { sandbox = root; return 1; });
  t.after(() => rm(sandbox + '.summary.json', { force: true }));
  await assert.rejects(readdir(sandbox), { code: 'ENOENT' });
  assert.equal(JSON.parse(await readFile(sandbox + '.summary.json', 'utf8')).exitCode, 1);
});

test('retained runs keep their supplied directory and refuse a previously populated one', async t => {
  const directory = await callerDirectory(t);
  await withRunDirectory({ directory, keep: true }, async root => {
    assert.equal(root, directory);
    await writeFile(path.join(root, 'fixture.json'), 'keep');
    return 1;
  });
  await assert.rejects(withRunDirectory({ directory, keep: true }, () => assert.fail('must not start')), /empty/);
  assert.equal(await readFile(path.join(directory, 'fixture.json'), 'utf8'), 'keep');
});

test('parallel runs under a supplied parent clean only their own sandbox', async t => {
  const directory = await callerDirectory(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = withRunDirectory({ directory }, async root => {
    await writeFile(path.join(root, 'in-use'), 'first run');
    started.resolve(root);
    await release.promise;
    return 0;
  });
  const root = await started.promise;
  try {
    await withRunDirectory({ directory }, async second => {
      assert.notEqual(second, root);
      return 1;
    });
    assert.equal(await readFile(path.join(root, 'in-use'), 'utf8'), 'first run');
  } finally {
    release.resolve();
    await first;
  }
  assert.equal((await readdir(directory)).filter(file => file.endsWith('.summary.json')).length, 2);
});

test('cleanup refuses a caller directory substituted at the generated path', async t => {
  const directory = await callerDirectory(t);
  let replaced;
  await assert.rejects(withRunDirectory({ directory }, async root => {
    await rename(root, path.join(directory, 'moved-run'));
    await mkdir(root);
    replaced = path.join(root, 'caller-file');
    await writeFile(replaced, 'caller owned');
    return 0;
  }), /private run directory was replaced/);
  assert.equal(await readFile(replaced, 'utf8'), 'caller owned');
});
