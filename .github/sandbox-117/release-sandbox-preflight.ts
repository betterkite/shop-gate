import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { buildGeneratedProjectEnv, wrapGeneratedProjectCommand } from '../../src/lib/security/generated-project-sandbox';

const run = promisify(execFile);

async function preview(socketPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = http.get({socketPath, path: '/'}, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('error', reject);
      response.on('end', () => response.statusCode === 200 ? resolve(body) : reject(new Error('HTTP ' + response.statusCode)));
    });
    request.on('error', reject);
    request.setTimeout(1500, () => request.destroy(new Error('preview timeout')));
  });
}

async function main() {
  assert(!process.env.DEEPSEEK_API_KEY, 'Preflight must run without a model credential');
  assert(process.env.SHOPGATE_GENERATED_SANDBOX !== '0' && process.env.SHOPGATE_ALLOW_UNSANDBOXED_GENERATED_CODE !== '1',
    'Preflight requires the production sandbox');
  const root = await realpath(process.cwd());
  const sha = (await run('git', ['rev-parse', 'HEAD'])).stdout.trim();
  if (process.env.GITHUB_SHA) assert.equal(sha, process.env.GITHUB_SHA, 'Checkout differs from workflow revision');
  const workspace = await mkdtemp(path.join(root, 'tmp', 'sandbox-preflight-'));
  let sockets: string | undefined;
  try {
    const modules = await realpath(path.join(root, 'node_modules'));
    const next = path.join(modules, 'next/dist/bin/next');
    const nonce = 'shopgate-probe-' + randomUUID();
    await mkdir(path.join(workspace, 'pages'));
    await symlink(modules, path.join(workspace, 'node_modules'), 'dir');
    await writeFile(path.join(workspace, 'package.json'), JSON.stringify({name:'sandbox-smoke', private:true}));
    await writeFile(path.join(workspace, 'next.config.js'), 'module.exports = {experimental: {cpus: 1}};');
    await writeFile(path.join(workspace, 'pages/index.js'), 'export default function Page(){return <main>' + nonce + '</main>}');
    const build = await wrapGeneratedProjectCommand(workspace, 'node', [next, 'build', '--webpack']);
    assert.equal(build.command, 'unshare');
    const env = buildGeneratedProjectEnv(workspace, { NODE_ENV: 'production' });
    await run(build.command, build.args, {cwd:workspace, env, timeout:180000, maxBuffer:4*1024*1024});
    assert((await readFile(path.join(workspace,'.next/BUILD_ID'), 'utf8')).trim());
    await mkdir('/tmp/qp-preview', {recursive:true});
    sockets = await mkdtemp('/tmp/qp-preview/sg-preflight-');
    const socketPath = path.join(sockets, 'preview.sock');
    const previewEnv = buildGeneratedProjectEnv(workspace, {
      NODE_ENV:'production', SHOPGATE_SANDBOX_PREVIEW_PORT:'4100', SHOPGATE_SANDBOX_PREVIEW_SOCKET:socketPath,
      SHOPGATE_SANDBOX_COMMERCE_PORT:'4101', SHOPGATE_SANDBOX_COMMERCE_SOCKET:path.join(sockets, 'commerce.sock'),
    });
    const start = await wrapGeneratedProjectCommand(workspace, 'node', [next,'start','--hostname','127.0.0.1','--port','4100']);
    assert.equal(start.command, 'unshare');
    const server = spawn(start.command, start.args, { cwd:workspace, env:previewEnv, detached:true, stdio:'inherit' });
    let closed = false;
    const exited = new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.once('exit', () => { closed = true; resolve(); });
    });
    try {
      await Promise.race([exited.then(() => {throw new Error('Preview exited before the HTTP check');}), (async () => {
        for (let attempt=0; attempt<60 && !closed; attempt++) {
          const html = await preview(socketPath).catch(() => '');
          if (html.includes(nonce)) return;
          await sleep(500);
        }
        throw new Error('Preview never served the fixture over the sandbox bridge');
      })()]);
      console.log(JSON.stringify({sha, build:true, previewHttp200:true, fixtureMatched:true,
        runnerOS:process.env.RUNNER_OS, runnerArch:process.env.RUNNER_ARCH, image:process.env.ImageVersion}));
    } finally {
      if (!closed && server.pid) {
        try { process.kill(-server.pid, 'SIGTERM'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
        await Promise.race([exited,sleep(3000)]);
        if (!closed) {
          try { process.kill(-server.pid, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
          await exited;
        }
      }
    }
  } finally {
    if (sockets) await rm(sockets, {recursive:true, force:true});
    await rm(workspace,{recursive:true,force:true});
  }
}
main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
