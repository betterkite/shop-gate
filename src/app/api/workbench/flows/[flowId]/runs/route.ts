import { parse, triggerSchema } from '@/lib/workbench/flows/design';
import { body, endpoint, type FlowRoute } from '@/lib/workbench/flows/http';
import { enqueueFlow } from '@/lib/workbench/flows/store';

export function POST(request: Request, context: FlowRoute) {
  return endpoint(request, 'run', async actor => {
    const data = await body(request);
    return enqueueFlow(parse(triggerSchema, {
      workspaceId: actor.workspaceId, actorId: actor.actorId, flowId: (await context.params).flowId,
      version: data.version, input: data.input, idempotencyKey: data.idempotencyKey,
    }));
  });
}
