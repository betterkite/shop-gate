// The full profile owns a single disposable PostgreSQL cluster for this command.
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestCluster, withTestClient } from './isolated-postgres.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const runtimeOnly = process.argv.includes('--run-runtime-controls');
// Clear inherited connection settings for the driver in this process as well as its children.
const environment = process.env;
for (const key of Object.keys(environment)) {
  if (key.startsWith('PG') || ['DATABASE_URL', 'PI_AGENT_TEST_DATABASE_URL', 'SHOPGATE_LEDGER_TEST_DATABASE_URL',
    'SHOPGATE_WORKBENCH_TEST_CLUSTER_URL'].includes(key)) delete environment[key];
}

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`${command} exited with ${signal ?? code}`)));
  });
}
let cluster;
try {
  cluster = await startTestCluster();
  if (!runtimeOnly) {
    execFileSync('uv', ['run', '--project', 'services/commerce-data', 'ruff', 'check', 'services/commerce-data'],
      { cwd: root, env: environment, stdio: 'inherit' });
    console.log('[ledger] Dedicated ephemeral PostgreSQL 18; daily database is not used.');
    await run('uv', ['run', '--project', 'services/commerce-data', 'pytest', '-q', 'services/commerce-data/tests'], {
      ...environment, SHOPGATE_LEDGER_TEST_DATABASE_URL: cluster.url, SHOPGATE_LEDGER_TEST_CLUSTER: cluster.data,
      SHOPGATE_LEDGER_TEST_PG_CTL: cluster.pgCtl, SHOPGATE_LEDGER_TEST_PG_ENV: JSON.stringify(cluster.extraEnv),
    });
  }
  const adminUrl = await cluster.enablePasswords();
  const agentDatabase = new URL(adminUrl);
  if (!runtimeOnly) {
    await withTestClient(adminUrl, client => client.query('CREATE DATABASE pi_agent_acceptance'));
    agentDatabase.pathname = '/pi_agent_acceptance';
  }
  const agentEnvironment = Object.fromEntries(['PATH', 'HOME', 'LD_LIBRARY_PATH', 'TMPDIR']
    .filter(key => environment[key] !== undefined).map(key => [key, environment[key]]));
  agentDatabase.searchParams.set('options', '-c timezone=Asia/Shanghai');
  console.log('[agent] Running durable runtime and approval checks on the owned PostgreSQL 18 cluster.');
  await run(process.execPath, ['scripts/checks/run-pi-agent-postgres-integration.js',
    ...(runtimeOnly ? ['--run-runtime-controls'] : [])], {
    ...agentEnvironment, ...cluster.extraEnv, NODE_ENV: 'test', PI_AGENT_TEST_DATABASE_URL: agentDatabase.href,
    ...(!runtimeOnly && { SHOPGATE_WORKBENCH_TEST_CLUSTER_URL: adminUrl }),
  });
} catch (error) {
  console.error('[ledger] Verification failed:', error.message);
  process.exitCode = 1;
} finally {
  await cluster?.stop();
}
