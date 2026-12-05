import { prisma } from '@/lib/db/client';
import { recheckWorkbenchActor } from '@/lib/workbench/access';
import { deliverConnection } from '@/lib/workbench/connections/runtime';
import { enqueueFlow, getFlowOutcome } from '@/lib/workbench/flows/runtime';
import { tickWithServices } from './worker';

export function tickAutomation(): Promise<number> {
  return tickWithServices(prisma, {
    now: () => new Date(), recheck: recheckWorkbenchActor,
    enqueue: enqueueFlow, outcome: getFlowOutcome, deliver: deliverConnection,
  });
}
