import { endpoint, scopedBody } from '@/lib/workbench/automation/http';
import { toggle } from '@/lib/workbench/hooks/contracts';
import { setHookEnabled } from '@/lib/workbench/hooks/store';

export function PATCH(request: Request, { params }: { params: Promise<{ hookId: string }> }) {
  return endpoint(request, 'edit', async (actor) => {
    const input = toggle.parse(await scopedBody(request, actor.workspaceId));
    return setHookEnabled(actor, (await params).hookId, input.enabled, input.confirmDelivery);
  });
}
