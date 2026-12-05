#!/usr/bin/env node
import './worker-environment';
import { setTimeout as delay } from 'node:timers/promises';
import { prisma } from '../../src/lib/db/client';
import { tickFlows } from '../../src/lib/workbench/flows/runtime';
import { tickAutomation } from '../../src/lib/workbench/automation/runtime';
import { tickChat } from '../../src/lib/workbench/chat/runtime';
import { tickEvaluations } from '../../src/lib/workbench/evaluations/runtime';

const lanes = { flows: tickFlows, automation: tickAutomation, chat: tickChat, evaluations: tickEvaluations };
const stop = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => stop.abort());
const once = process.argv.includes('--once');

async function poll(name: string, tick: () => Promise<unknown>) {
  let nextHeartbeat = 0;
  let pollDelayMs = 1000;
  while (!stop.signal.aborted) {
    try {
      await tick();
      if (Date.now() >= nextHeartbeat) {
        await prisma.$executeRaw`INSERT INTO workbench_worker_health (lane) VALUES (${name})
          ON CONFLICT (lane) DO UPDATE SET checked_at = clock_timestamp()`;
        nextHeartbeat = Date.now() + 10_000;
      }
      pollDelayMs = 1000;
    } catch {
      pollDelayMs = Math.min(30_000, pollDelayMs * 2);
      console.error(
        '[workbench-worker] %s could not finish a poll. Check database migrations and lane configuration.',
        name,
      );
      if (once) process.exitCode = 1;
    }
    if (once) return;
    try {
      await delay(pollDelayMs, undefined, { signal: stop.signal });
    } catch (error) {
      if (!stop.signal.aborted) throw error;
    }
  }
}
Promise.all(Object.entries(lanes).map(([name, tick]) => poll(name, tick)))
  .catch(() => {
    stop.abort();
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
