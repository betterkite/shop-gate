import { prisma } from '@/lib/db/client';
import { requireWorkbenchAccess } from '@/lib/workbench/access';
import { actionSchema, endpoint, scopedBody, type PlanRoute } from '@/lib/workbench/automation/http';
import { changeSchedule, history, retryRun, runNow } from '@/lib/workbench/automation/store';
import { AutomationProblem } from '@/lib/workbench/automation/types';

export function GET(request: Request, context: PlanRoute) {
  return endpoint(request, 'read', async actor => {
    const { planId } = await context.params;
    return history(prisma, actor.workspaceId, planId, new URL(request.url).searchParams.get('before'));
  });
}

export function POST(request: Request, context: PlanRoute) {
  return endpoint(request, 'read', async actor => {
    const data = actionSchema.parse(await scopedBody(request, actor.workspaceId));
    const { planId } = await context.params;
    const scheduleAction = data.action !== 'run' && data.action !== 'retry';
    await requireWorkbenchAccess(request.headers, actor.workspaceId, scheduleAction ? 'edit' : 'run');
    const now = new Date();
    if (data.action === 'pause') return { plan: await changeSchedule(prisma, actor, planId, 'pause', now) };
    if (scheduleAction) await requireWorkbenchAccess(request.headers, actor.workspaceId, 'run');
    const [plan] = await prisma.$queryRaw<{ connection_id: string | null }[]>`SELECT connection_id
      FROM workbench_automation_plans WHERE workspace_id = ${actor.workspaceId} AND id = ${planId}`;
    if (!plan) throw new AutomationProblem(404, '未找到计划');
    if (plan.connection_id) await requireWorkbenchAccess(request.headers, actor.workspaceId, 'deliver');
    if (data.action === 'run') return { run: await runNow(prisma, actor, planId, data.request_id, now) };
    if (data.action === 'retry') {
      await retryRun(prisma, actor, planId, data.run_id, data.revision, now, data.confirmed_undelivered);
      return { success: true };
    }
    return { plan: await changeSchedule(prisma, actor, planId, data.action, now,
      data.action === 'reschedule' ? data.schedule : undefined) };
  });
}
