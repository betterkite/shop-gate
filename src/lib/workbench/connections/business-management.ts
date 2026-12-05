import { projectRoleForUser } from '@/lib/auth/authorization';
import { recheckWorkbenchActor, WorkbenchProblem } from '../access';
export type BusinessScope = { workspaceId: string; actorId: string };
export { businessAdapter } from './types';

export async function requireBusinessManager(s: BusinessScope) {
  await recheckWorkbenchActor(s.workspaceId, s.actorId, 'edit');
  if (
    s.workspaceId === 'account:' + s.actorId ||
    (await projectRoleForUser(s.actorId, s.workspaceId)) === 'owner'
  )
    return;
  throw new WorkbenchProblem(403, '请由当前空间负责人管理经营工具。');
}

export async function canManageBusiness(s: BusinessScope) {
  try {
    await requireBusinessManager(s);
    return true;
  } catch (e) {
    if (e instanceof WorkbenchProblem && [403, 404].includes(e.status)) return false;
    throw e;
  }
}
