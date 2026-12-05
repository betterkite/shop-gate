import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { AgentStudioError } from '@/lib/workbench/agents/contracts';
import { quotaErrorResponse } from '@/lib/quota/http';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { json, libraryError, libraryScope, readText } from '@/lib/workbench/library/http';
import { defaultsView, saveDefaults } from '@/lib/workbench/model-defaults/store';
import { modelServiceOptions } from '@/lib/workbench/model-connections/profile';
import {
  changeConnection,
  modelConnections,
  requireManager,
  requireConnectionActor,
  setting,
} from '@/lib/workbench/model-connections/store';

export async function GET(request: Request) {
  try {
    const { workspace, params } = libraryScope(request);
    const defaults = params.get('defaults') === '1';
    const choices = !defaults && params.get('choices') === '1';
    const scope = await requireWorkbenchAccess(request.headers, workspace, choices ? 'read' : 'edit');
    if (defaults) return json(await defaultsView(scope));
    if (choices) await requireConnectionActor(scope, 'read');
    else await requireManager(scope);
    return json({
      items: await modelConnections(scope.workspaceId, choices),
      ...(!choices && { models: modelServiceOptions() }),
    });
  } catch (e) {
    return libraryError(e);
  }
}
export async function POST(request: Request) {
  try {
    const { workspace, params } = libraryScope(request);
    if (invalidBrowserMutation(request)) throw new WorkbenchProblem(403, '请从当前工作台管理模型连接。');
    const scope = await requireWorkbenchAccess(request.headers, workspace, 'edit');
    if (params.get('defaults') === '1') {
      await requireManager(scope);
      return json(await saveDefaults(scope, JSON.parse(await readText(request, 'application/json', 8192))));
    }
    await requireManager(scope);
    const data = setting.parse(JSON.parse(await readText(request, 'application/json', 8192)));
    return json(await changeConnection(scope, data));
  } catch (e) {
    if (e instanceof AgentStudioError) return json({ error: e.message, final: e.operationFinal }, e.status);
    return quotaErrorResponse(e) ?? libraryError(e);
  }
}
