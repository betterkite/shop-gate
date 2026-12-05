import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { json, libraryError, libraryScope } from '@/lib/workbench/library/http';
import { pageOffset } from '@/lib/workbench/library/validation';
import { readArchive } from '@/lib/workbench/library/skill-loading/archive';
import { listCandidates, registerCandidate } from '@/lib/workbench/library/skill-loading/candidates';

export async function GET(request: Request) {
  try {
    const { workspace, params } = libraryScope(request);
    const scope = await requireWorkbenchAccess(request.headers, workspace, 'edit');
    return json(await listCandidates(scope, pageOffset(params.get('offset'))));
  } catch (e) {
    return libraryError(e);
  }
}
export async function POST(request: Request) {
  try {
    const { workspace } = libraryScope(request);
    if (invalidBrowserMutation(request)) throw new WorkbenchProblem(403, '请从当前工作台提交候选包。');
    const scope = await requireWorkbenchAccess(request.headers, workspace, 'edit');
    return json(await registerCandidate(scope, await readArchive(request)));
  } catch (e) {
    return libraryError(e);
  }
}
