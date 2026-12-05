import { z } from 'zod';
import { endpoint, scopedBody } from '@/lib/workbench/automation/http';
import { handleTodo } from '@/lib/workbench/hooks/store';

export function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return endpoint(request, 'read', async (actor) => {
    z.strictObject({}).parse(await scopedBody(request, actor.workspaceId));
    return handleTodo(actor, (await params).id);
  });
}
