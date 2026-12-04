import { body, endpoint, type FlowRoute } from '@/lib/workbench/flows/http';
import { parse, positiveVersion } from '@/lib/workbench/flows/design';
import { getRelease, publishFlow } from '@/lib/workbench/flows/store';

export function POST(request: Request, context: FlowRoute) {
  return endpoint(request, 'edit', async actor => publishFlow(actor, (await context.params).flowId, (await body(request)).revision));
}


export function GET(request: Request, context: FlowRoute) {
  return endpoint(request, 'read', async actor => getRelease(actor.workspaceId, (await context.params).flowId,
    parse(positiveVersion, Number(new URL(request.url).searchParams.get('version')))));
}
