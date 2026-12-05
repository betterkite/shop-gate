import { z } from 'zod';
import { identifier } from '@/lib/workbench/agents/contracts';
import { token } from '@/lib/workbench/knowledge-sync/catalog';
import { offsetOf, one, route, scoped } from '@/lib/workbench/knowledge-sync/http';
import { directoryForAgent } from '@/lib/workbench/knowledge-sync/query';

export function GET(request: Request) {
  return route(async () => {
    const { access, params } = await scoped(request, 'run');
    const agentId = identifier.parse(one(params, 'agent_id'));
    const binding = z.uuid().parse(one(params, 'binding_id'));
    const parent = token.optional().parse(one(params, 'parent', true)) ?? '';
    return directoryForAgent({ ...access, agentId }, binding, parent, offsetOf(params));
  });
}
