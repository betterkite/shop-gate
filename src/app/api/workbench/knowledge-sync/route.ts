import { identifier } from '@/lib/workbench/agents/contracts';
import {
  agentChoice,
  agentChoices,
  bindingStatus,
  bindWiki,
  revokeWiki,
} from '@/lib/workbench/knowledge-sync/bindings';
import { requireWikiManager } from '@/lib/workbench/knowledge-sync/management';
import { wikiBranches } from '@/lib/workbench/knowledge-sync/catalog';
import { offsetOf, one, readMutation, route, scoped } from '@/lib/workbench/knowledge-sync/http';
import { refreshWiki } from '@/lib/workbench/knowledge-sync/worker';

export function GET(request: Request) {
  return route(async () => {
    const { access, params } = await scoped(request, 'read');
    await requireWikiManager(access.workspaceId, access.actorId);
    const { workspaceId } = access;
    const raw = one(params, 'agent_id', true);
    const roster = await agentChoices(workspaceId, offsetOf(params));
    const agent = raw ? await agentChoice(workspaceId, identifier.parse(raw)) : roster.agents[0];
    const branches = wikiBranches(workspaceId).map(({ id, revision, label }) => ({ id, revision, label }));
    return {
      ...roster,
      agent: agent ?? null,
      branches,
      bindings: agent ? await bindingStatus(workspaceId, agent.id) : [],
    };
  });
}

export function POST(request: Request) {
  return route(async () => {
    const { access } = await scoped(request, 'read');
    await requireWikiManager(access.workspaceId, access.actorId);
    const data = await readMutation(request);
    const scope = { ...access, agentId: data.agentId };
    if (data.action === 'bind') return bindWiki(scope, data.branchId, data.revision);
    if (data.action === 'refresh') return refreshWiki(scope, data.bindingId);
    return revokeWiki(scope, data.bindingId);
  });
}
