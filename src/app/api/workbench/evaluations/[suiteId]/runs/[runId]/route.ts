import { agentRoute as endpoint } from '@/lib/workbench/agents/http';
import { getReport } from '@/lib/workbench/evaluations/store';

export function GET(request: Request, { params }: { params: Promise<{ suiteId: string; runId: string }> }) {
  return endpoint(request, 'read', async ({ workspaceId, actorId }) => {
    const { suiteId, runId } = await params;
    return { report: await getReport(workspaceId, suiteId, runId, actorId) };
  });
}
