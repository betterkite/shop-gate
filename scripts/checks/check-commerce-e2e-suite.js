#!/usr/bin/env node

const { execFileSync } = require('node:child_process');
const path = require('node:path');

execFileSync(process.execPath, [path.join(__dirname, 'check-retail-e2e-benchmark.js')], { stdio: 'inherit' });
if (process.argv.includes('--run-runtime-controls')) {
  console.log('[runtime-controls] Starting Agent repair, cancellation and recovery checks on temporary PostgreSQL.');
  execFileSync(process.execPath, [path.join(__dirname, 'run-ledger-backend-tests.mjs'), '--run-runtime-controls'], { stdio: 'inherit' });
}
