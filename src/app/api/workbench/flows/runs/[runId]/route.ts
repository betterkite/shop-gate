import { endpoint, type RunRoute } from '@/lib/workbench/flows/http';
import { FlowError } from '@/lib/workbench/flows/design';
import { getNodeSession } from '@/lib/workbench/flows/node-session';
import { getRun } from '@/lib/workbench/flows/store';

export function GET(request: Request, context: RunRoute) {
  return endpoint(request, 'read', async actor => {
    const { runId } = await context.params;
    const nodes = new URL(request.url).searchParams.getAll('node_id');
    if (!nodes.length) return getRun(actor.workspaceId, runId);
    if (nodes.length !== 1 || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(nodes[0])) throw new FlowError('节点编号无效');
    return getNodeSession(actor, runId, nodes[0]);
  });
}
