import { z } from 'zod';
import { agentRoute, pageOffset } from '@/lib/workbench/agents/http';
import { findCompletedTurns, sampleFromTurn } from '@/lib/workbench/evaluations/chat-samples';

export function GET(request: Request) {
  return agentRoute(request, 'edit', async (scope, q) => {
    if (q.has('turn_id'))
      return sampleFromTurn(scope, z.uuid().parse(q.get('turn_id')), q.get('include_context') === '1');
    return findCompletedTurns(
      scope,
      z
        .string()
        .trim()
        .max(140)
        .parse(q.get('q') ?? ''),
      pageOffset(q.get('offset')),
    );
  });
}
