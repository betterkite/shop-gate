import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Use the pg client supplied by the pinned embedded-postgres devDependency.
const require = createRequire(import.meta.url);
const { Client } = createRequire(require.resolve('embedded-postgres'))('pg');
export async function withTestClient(url, operation) {
  // These ephemeral TCP servers run locally and do not configure TLS.
  const client = new Client({ connectionString: url, ssl: false, sslnegotiation: 'postgres', options: '-c client_encoding=UTF8' });
  await client.connect();
  try { return await operation(client); }
  finally { await client.end(); }
}

export async function startTestCluster() {
  if (process.getuid?.() === 0) throw new Error('Run PostgreSQL verification as an unprivileged user.');
  if (!['darwin', 'linux'].includes(process.platform)) throw new Error('Use the isolated Linux verifier.');
  const binaries = await import(/* @vite-ignore */ `@embedded-postgres/${process.platform}-${process.arch}`);
  let parent = tmpdir();
  // The Linux verifier mounts /tmp as tmpfs. Keep database pages and WAL on disk
  // so a full-size import does not charge its entire data directory to RAM.
  if (process.platform === 'linux' && (await statfs(parent)).type === 0x01021994) {
    parent = process.env.XDG_CACHE_HOME || path.join(homedir(), '.cache');
    await mkdir(parent, { recursive: true, mode: 0o700 });
  }
  const directory = await mkdtemp(path.join(parent, 'shopgate-ledger-test-'));
  const data = path.join(directory, 'cluster');
  const log = path.join(directory, 'postgres.log');
  const extraEnv = {};
  const env = { ...process.env };
  // libpq defaults from a developer shell must not select another cluster.
  for (const key of Object.keys(env)) if (key.startsWith('PG')) delete env[key];
  async function stop() {
    if (existsSync(path.join(data, 'postmaster.pid'))) {
      execFileSync(binaries.pg_ctl, ['-D', data, '-w', '-m', 'fast', 'stop'], { env, stdio: 'pipe' });
    }
    await rm(directory, { recursive: true, force: true });
  }
  try {
    if (process.platform === 'linux') {
      try { execFileSync('id', ['-un'], { stdio: 'pipe' }); }
      catch {
        const helper = path.join(directory, 'uid-lookup.so');
        execFileSync('cc', ['-shared', '-fPIC', '-Wall', '-Werror',
          fileURLToPath(new URL('./ledger-verifier-user.c', import.meta.url)), '-ldl', '-o', helper], { stdio: 'pipe' });
        extraEnv.LD_PRELOAD = helper;
        env.LD_PRELOAD = helper;
      }
    }
    const port = await new Promise((resolve, reject) => {
      const socket = createServer();
      socket.once('error', reject).listen(0, '127.0.0.1', () => {
        const address = socket.address();
        socket.close(error => error ? reject(error) : resolve(address.port));
      });
    });
    const url = `postgresql://ledger_test_admin@127.0.0.1:${port}/postgres`;
    execFileSync(binaries.initdb, ['-D', data, '-U', 'ledger_test_admin', '--auth=trust', '--encoding=UTF8', '--locale=C'], { env, stdio: 'pipe' });
    execFileSync(binaries.pg_ctl, ['-D', data, '-l', log, '-o',
      `-h 127.0.0.1 -p ${port} -c unix_socket_directories=''`, '-w', 'start'], { env, stdio: 'pipe' });
    // Ledger tests use local trust for their own role-switching and restart checks.
    // Before issuing fixture DSNs, require a password on every connection to the cluster.
    async function enablePasswords() {
      const password = randomUUID();
      await withTestClient(url, client => client.query(`ALTER ROLE ledger_test_admin PASSWORD '${password}'`));
      await writeFile(path.join(data, 'pg_hba.conf'), 'host all all 127.0.0.1/32 scram-sha-256\n', { mode: 0o600 });
      execFileSync(binaries.pg_ctl, ['-D', data, '-l', log, '-m', 'fast', '-w', 'restart'], { env, stdio: 'pipe' });
      const admin = new URL(url);
      admin.password = password;
      return admin.href;
    }
    return { url, data, pgCtl: binaries.pg_ctl, extraEnv, stop, enablePasswords };
  } catch (error) {
    const diagnostic = await readFile(log, 'utf8').catch(() => '');
    if (diagnostic) console.error(diagnostic.slice(-2500));
    await stop();
    throw error;
  }
}

/**
 * Each suite owns a new empty database and a non-superuser login. Standalone
 * runs create a disposable cluster; the full runner owns one cluster for all
 * suites. Never use DATABASE_URL as a fallback for a fixture.
 * @param {string[] | 'product'} migrations
 * @param {{legacy?: boolean}} options
 */
export async function openWorkbenchDatabase(migrations, { legacy = false } = {}) {
  let cluster;
  let admin = process.env.SHOPGATE_WORKBENCH_TEST_CLUSTER_URL;
  const identifier = 'wb_' + randomUUID().replaceAll('-', '');
  let createdRole = false;
  let createdDatabase = false;
  async function close() {
    try {
      if (createdRole) await withTestClient(admin, async client => {
        if (createdDatabase) await client.query(`DROP DATABASE "${identifier}" WITH (FORCE)`);
        await client.query(`DROP ROLE "${identifier}"`);
      });
    } finally { await cluster?.stop(); }
  }
  try {
    if (!admin) {
      cluster = await startTestCluster();
      admin = await cluster.enablePasswords();
    }
    const url = new URL(admin);
    if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || url.username !== 'ledger_test_admin' ||
        url.pathname !== '/postgres' || !url.password || !url.port || url.search) throw new Error('Invalid workbench fixture cluster');
    const password = randomUUID();
    await withTestClient(admin, async client => {
      const location = (await client.query('SHOW data_directory')).rows[0].data_directory;
      if (path.basename(location) !== 'cluster' || !path.basename(path.dirname(location)).startsWith('shopgate-ledger-test-')) {
        throw new Error('Expected a harness-owned PostgreSQL cluster');
      }
      await client.query(`CREATE ROLE "${identifier}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${password}'`);
      createdRole = true;
      await client.query(`CREATE DATABASE "${identifier}" OWNER "${identifier}" TEMPLATE template0`);
      createdDatabase = true;
      await client.query(`REVOKE ALL ON DATABASE "${identifier}" FROM PUBLIC`);
    });
    url.username = identifier;
    url.password = password;
    url.pathname = '/' + identifier;
    const root = path.join(process.cwd(), 'prisma', 'migrations');
    const available = (await readdir(root)).filter(name => /^\d{14}_/.test(name)).sort();
    const selected = migrations === 'product' ? available :
      [...(legacy ? available.filter(name => name < '20261204') : []), ...migrations];
    await withTestClient(url.href, async client => {
      for (const name of selected) {
        await client.query(await readFile(path.join(root, name, 'migration.sql'), 'utf8'));
      }
    });
    return { url: url.href, close };
  } catch (error) {
    await close();
    throw error;
  }
}
