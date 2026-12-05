import { z } from 'zod';
import { body, endpoint } from '@/lib/workbench/flows/http';
import { attachCanvasReceipt, canvasRequest } from '@/lib/workbench/flows/jobs';

export function POST(request: Request, context: { params: Promise<{ jobId: string }> }) {
  return endpoint(request, 'run', async (actor) =>
    attachCanvasReceipt(
      actor,
      z.uuid().parse((await context.params).jobId),
      canvasRequest.parse(await body(request)),
    ),
  );
}
