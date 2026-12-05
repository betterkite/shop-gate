#!/usr/bin/env node
import './worker-environment';
import { setTimeout as delay } from 'node:timers/promises';
import { prisma } from '../../src/lib/db/client';
import { tickFlows } from '../../src/lib/workbench/flows/runtime';
import { tickAutomation } from '../../src/lib/workbench/automation/runtime';
import { tickContinuations } from '../../src/lib/workbench/chat/store';
import { tickChat } from '../../src/lib/workbench/chat/runtime';
import { tickEvaluations } from '../../src/lib/workbench/evaluations/runtime';

import { reapEnvironmentInstances } from '../../src/lib/workbench/environments/instances';
import { tickKnowledgeSync } from '../../src/lib/workbench/knowledge-sync/worker';
import { tickImageReconciliation } from '../../src/lib/workbench/images/worker';
import { tickInbound } from '../../src/lib/workbench/inbound/runtime';

import { tickHooks } from '../../src/lib/workbench/hooks/runtime';
import { tickChatRetention } from '../../src/lib/workbench/governance/retention';

import { vapidConfig } from '../../src/lib/workbench/push/transport';
import { tickDeviceNotifications } from '../../src/lib/workbench/push/store';

const lanes = {
  ...(vapidConfig() && { deviceNotifications: tickDeviceNotifications }),
  flows: tickFlows,
  automation: tickAutomation,
  evaluations: tickEvaluations,
  chat: async () => {
    await tickContinuations();
    return tickChat();
  },
  hooks: tickHooks,
  retention: tickChatRetention,
  environments: reapEnvironmentInstances,
  knowledge: tickKnowledgeSync,
  images: tickImageReconciliation,
  inbound: tickInbound,
};
const stop = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => stop.abort());
const once = process.argv.includes('--once');

const scanIntervals: Readonly<Record<string, number>> = {
  retention: 60_000,
  knowledge: 30_000,
  environments: 5_000,
  deviceNotifications: 5_000,
};

async function poll(name: string, tick: () => Promise<unknown>) {
  let nextHeartbeat = 0;
  let nextScan = 0;
  const interval = scanIntervals[name] ?? 0;
  let pollDelayMs = 1000;
  while (!stop.signal.aborted) {
    try {
      if (Date.now() >= nextScan) {
        await tick();
        nextScan = Date.now() + interval;
      }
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
