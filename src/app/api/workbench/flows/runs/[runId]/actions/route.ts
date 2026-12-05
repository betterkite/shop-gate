import { z } from 'zod';
import { cancelRun, reviewNode } from '@/lib/workbench/flows/execution';
import { parse, ref, validText } from '@/lib/workbench/flows/design';
import { body, endpoint, type RunRoute } from '@/lib/workbench/flows/http';
import { rerunFlow } from '@/lib/workbench/flows/store';

const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('cancel') }),
  z.object({ action: z.literal('rerun'), idempotencyKey: ref }),
  z.object({ action: z.enum(['approve','reject']), nodeId: ref, note: z.string().trim().max(1000).refine(validText).default('') }),
]);

export function POST(request: Request, context: RunRoute) {
  return endpoint(request, 'run', async actor => {
    const data = parse(action, await body(request));
    const { runId } = await context.params;
    if (data.action === 'rerun') return rerunFlow(actor, runId, data.idempotencyKey);
    if (data.action === 'cancel') await cancelRun(actor, runId);
    else await reviewNode(actor, runId, data.nodeId, data.action === 'approve', data.note);
    return { id: runId };
  });
}
