import { z } from 'zod';
import { endpoint } from '@/lib/workbench/flows/http';
import { getJob } from '@/lib/workbench/flows/jobs';

export function GET(request: Request, context: { params: Promise<{ jobId: string }> }) {
  return endpoint(request, 'read', async (actor) =>
    getJob(actor, z.uuid().parse((await context.params).jobId)),
  );
}
