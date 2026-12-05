import { z } from 'zod';
import { identifier } from '@/lib/workbench/agents/contracts';
import { one, route, scoped } from '@/lib/workbench/knowledge-sync/http';
import { searchAgentKnowledge } from '@/lib/workbench/knowledge-sync/query';

export function GET(request: Request) {
  return route(async () => {
    const { access, params } = await scoped(request, 'run');
    const agentId = identifier.parse(one(params, 'agent_id'));
    return {
      hits: await searchAgentKnowledge(
        { ...access, agentId },
        z.string().trim().min(1).max(512).parse(one(params, 'q')),
      ),
    };
  });
}
