import { prisma } from '@/lib/db/client';
import { requireWorkbenchAccess } from '@/lib/workbench/access';
import { listConnectionChoices } from '@/lib/workbench/connections/store';
import { endpoint, index, scopedBody, planSchema } from '@/lib/workbench/automation/http';
import { createPlan } from '@/lib/workbench/automation/store';
import { AutomationProblem } from '@/lib/workbench/automation/types';

export function GET(request: Request) {
  return endpoint(request, 'read', index);
}

export function POST(request: Request) {
  return endpoint(request, 'edit', async actor => {
    const data = planSchema.parse(await scopedBody(request, actor.workspaceId));
    await requireWorkbenchAccess(request.headers, actor.workspaceId, 'run');
    if (data.connection_id) {
      await requireWorkbenchAccess(request.headers, actor.workspaceId, 'deliver');
      const choices = await listConnectionChoices(actor.workspaceId, 'deliver');
      if (!choices.some(choice => choice.id === data.connection_id)) {
        throw new AutomationProblem(422, '请选择当前工作空间可用的投递连接');
      }
    }
    return { plan: await createPlan(prisma, actor, data, new Date(), data.request_id) };
  });
}
