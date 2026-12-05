import { z } from 'zod';
import { agentRoute, jsonBody } from '@/lib/workbench/agents/http';
import { recheckWorkbenchActor, workbenchError, WorkbenchProblem } from '@/lib/workbench/access';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { changeChat, control } from '@/lib/workbench/chat/controls';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  if (invalidBrowserMutation(request)) return workbenchError(new WorkbenchProblem(403, '请在当前站点提交。'));
  return agentRoute(request, 'read', async (scope, params) => {
    const command = control.parse(await jsonBody(request));
    if (command.action === 'share' && command.enable)
      await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'deliver');
    if (command.action !== 'share' && command.action !== 'withdraw')
      await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'run');
    return changeChat(scope, z.uuid().parse(params.get('chat_id')), command);
  });
}
