#!/usr/bin/env node

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const databaseUrl = process.env.PI_AGENT_TEST_DATABASE_URL?.trim();
if (!databaseUrl) {
  console.error(
    '[pi-agent-postgres] PI_AGENT_TEST_DATABASE_URL is required; use an isolated disposable PostgreSQL database.'
  );
  process.exit(1);
}

const prismaPackage = require.resolve('prisma/package.json');
const prismaBin = path.join(path.dirname(prismaPackage), 'build', 'index.js');
console.log('[pi-agent-postgres] Applying real migrations to the disposable database...');
const provision = spawnSync(
  process.execPath,
  [prismaBin, 'migrate', 'deploy'],
  {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'inherit',
  }
);
if (provision.error) {
  console.error(`[pi-agent-postgres] Failed to provision schema: ${provision.error.message}`);
  process.exit(1);
}
if (provision.signal || provision.status !== 0) {
  console.error(
    `[pi-agent-postgres] Schema provisioning failed${
      provision.signal ? ` on signal ${provision.signal}` : ` with status ${provision.status}`
    }.`
  );
  process.exit(1);
}

const vitestPackage = require.resolve('vitest/package.json');
const vitestBin = path.join(path.dirname(vitestPackage), 'vitest.mjs');
const { requiredControls, verifyRuntimeControls } = require('./runtime-control-cases');
const runtimeOnly = process.argv.includes('--run-runtime-controls');
const workbenchRoots = ['src/lib/workbench', 'src/app/api/workbench'];
const { studioBrowserSuite, verifyStudioBrowserSuite } = require('./studio-browser-suite');
const withStudioBrowser = process.argv.includes('--with-studio-browser');
const requiredWorkbenchSuites = [
  'src/app/api/workbench/studio/studio.integration.test.ts',
  'src/app/api/workbench/chat/memory/memory.integration.test.ts',
];
const testFiles = runtimeOnly ? Object.keys(requiredControls) : [
  'src/lib/agent/runtime/prisma-repository.integration.test.ts',
  'src/lib/services/pi-agent-tool-approval-store.integration.test.ts',
  'src/lib/agent/runtime/bi-scope.integration.test.ts',
  'src/lib/agent/runtime/bi-scope-migration.integration.test.ts',
  'src/lib/bi/agent/requests.integration.test.ts',
  'src/lib/bi/agent/results.integration.test.ts',
  'src/lib/bi/agent/execution.integration.test.ts',
  'src/lib/services/pi-agent-usage-reconciliation.integration.test.ts',
  'src/lib/services/pi-agent-execution-accounting.integration.test.ts',
  ...workbenchRoots.flatMap(root => fs.readdirSync(root, { recursive: true })
    .filter(file => file.endsWith('.integration.test.ts'))
    .sort()
    .map(file => path.join(root, file))),
];
if (withStudioBrowser) testFiles.push(studioBrowserSuite);
const reports = fs.mkdtempSync(path.join(os.tmpdir(), 'shopgate-agent-pg-report-'));
let exitCode = 1;
try {
  const reportPath = path.join(reports, 'result.json');
  // Serialize files so the verifier only services one suite's connections at a time.
  // Concurrency inside individual claim, lease and idempotency tests is unchanged.
  const workbenchFlags = runtimeOnly ? {} : Object.fromEntries(
    ['FLOWS', 'AUTOMATION', 'BOARDS', 'CONNECTIONS', 'LIBRARY', 'CHAT', 'CHAT_MEMORY', 'PROJECT_STUDIO', 'STUDIO']
      .map(name => ['SHOPGATE_' + name + '_TEST_POSTGRES', '1'])
  );
  // This Chromium suite uses its own document fixture. No application build or server is needed.
  if (withStudioBrowser) workbenchFlags.SHOPGATE_STUDIO_TEST_BROWSER = '1';
  const result = spawnSync(process.execPath, [vitestBin, 'run', '--no-file-parallelism', ...testFiles,
    '--reporter=default', '--reporter=json', `--outputFile=${reportPath}`], {
    cwd: process.cwd(),
    env: { ...process.env, ...workbenchFlags, DATABASE_URL: databaseUrl },
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  if (withStudioBrowser) verifyStudioBrowserSuite(report, process.cwd());
  if (runtimeOnly) verifyRuntimeControls(report, process.cwd());
  if (!runtimeOnly) {
    for (const file of requiredWorkbenchSuites) {
      const suites = report.testResults.filter(suite => path.resolve(suite.name) === path.resolve(file));
      if (suites.length !== 1 || !suites[0].assertionResults.length
          || suites[0].assertionResults.some(test => test.status !== 'passed')) {
        throw new Error('Required suite did not execute and pass: ' + file);
      }
    }
  }
  if (result.signal || result.status !== 0) {
    throw new Error(`Vitest failed: ${result.signal ?? result.status}`);
  }
  if (report.success !== true || !Number.isInteger(report.numTotalTests)
      || (runtimeOnly ? report.numTotalTests === 0 : report.numTotalTests < 88) || report.numPendingTests !== 0
      || report.numTodoTests !== 0 || report.numFailedTests !== 0
      || report.numPassedTests !== report.numTotalTests) {
    throw new Error('The required PostgreSQL checks did not all execute and pass.');
  }
  console.log(`[pi-agent-postgres] ${report.numPassedTests} tests passed on the isolated run; none skipped.`);
  exitCode = 0;
} catch (error) {
  console.error(`[pi-agent-postgres] ${error.message}`);
} finally {
  fs.rmSync(reports, { recursive: true, force: true });
}
process.exitCode = exitCode;
