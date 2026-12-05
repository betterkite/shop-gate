import { z } from 'zod';
import { setConnectionEnabled } from '@/lib/workbench/connections/store';
import { body, reply, scoped, type BindingContext } from '../request';

export function PATCH(request: Request, context: BindingContext) {
  return reply(async () => {
    const { workspaceId, actorId } = await scoped(request, 'edit');
    const { enabled } = await body(request, z.strictObject({ enabled: z.boolean() }));
    return setConnectionEnabled(workspaceId, (await context.params).id, enabled, actorId);
  });
}
