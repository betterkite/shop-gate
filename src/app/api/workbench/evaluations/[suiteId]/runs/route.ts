import { agentRoute as endpoint, jsonBody, pageOffset } from '@/lib/workbench/agents/http';
import { runSchema } from '@/lib/workbench/evaluations/contracts';
import { enqueueEvaluation, listRuns } from '@/lib/workbench/evaluations/store';

type Params = { params: Promise<{ suiteId: string }> };
export function GET(request: Request, { params }: Params) {
  return endpoint(request, 'read', async ({ workspaceId }, query) => listRuns(workspaceId, (await params).suiteId, pageOffset(query.get('offset'))));
}
export function POST(request: Request, { params }: Params) {
  return endpoint(request, 'run', async scope => ({
    run: await enqueueEvaluation(scope, (await params).suiteId, runSchema.parse(await jsonBody(request))),
  }));
}
