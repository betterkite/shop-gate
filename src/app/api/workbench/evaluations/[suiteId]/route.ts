import { z } from 'zod';
import { versionNumber } from '@/lib/workbench/agents/contracts';
import { agentRoute as endpoint, jsonBody } from '@/lib/workbench/agents/http';
import { suiteSchema } from '@/lib/workbench/evaluations/contracts';
import { getSuite, saveSuite } from '@/lib/workbench/evaluations/store';

type Params = { params: Promise<{ suiteId: string }> };
export function GET(request: Request, { params }: Params) {
  return endpoint(request, 'read', async ({ workspaceId }) => ({ suite: await getSuite(workspaceId, (await params).suiteId) }));
}
export function PATCH(request: Request, { params }: Params) {
  return endpoint(request, 'edit', async ({ workspaceId }) => {
    const body = z.strictObject({ definition: suiteSchema, revision: versionNumber }).parse(await jsonBody(request));
    return { suite: await saveSuite(workspaceId, body.definition, { id: (await params).suiteId, revision: body.revision }) };
  });
}
