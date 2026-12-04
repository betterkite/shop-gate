import { agentRoute as endpoint, jsonBody, pageOffset } from '@/lib/workbench/agents/http';
import { suiteSchema } from '@/lib/workbench/evaluations/contracts';
import { listSuites, saveSuite } from '@/lib/workbench/evaluations/store';

export function GET(request: Request) {
  return endpoint(request, 'read', async ({ workspaceId }, query) => listSuites(workspaceId, pageOffset(query.get('offset'))));
}
export function POST(request: Request) {
  return endpoint(request, 'edit', async ({ workspaceId }) => ({
    suite: await saveSuite(workspaceId, suiteSchema.parse(await jsonBody(request))),
  }));
}
