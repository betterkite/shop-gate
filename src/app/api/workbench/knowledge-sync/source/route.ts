import { z } from 'zod';
import { identifier } from '@/lib/workbench/agents/contracts';
import { token } from '@/lib/workbench/knowledge-sync/catalog';
import { one, route, scoped } from '@/lib/workbench/knowledge-sync/http';
import { readAgentKnowledgeSource } from '@/lib/workbench/knowledge-sync/query';

export function GET(request: Request) {
  return route(async () => {
    const { access, params } = await scoped(request, 'run');
    const agentId = identifier.parse(one(params, 'agent_id'));
    return readAgentKnowledgeSource(
      { ...access, agentId },
      z.uuid().parse(one(params, 'binding_id')),
      token.parse(one(params, 'node')),
    );
  });
}
