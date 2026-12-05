import { projectRoleForUser } from '@/lib/auth/authorization';
import { recheckWorkbenchActor } from '@/lib/workbench/access';
import { FlowError } from './design';
import { currentServiceGrant, type ServiceGrant } from './service-auth';
import type { RunRow } from './store';

export async function requireServiceMember(grant: ServiceGrant) {
  const role = await projectRoleForUser(grant.actorId, grant.workspaceId);
  if (role !== 'owner' && role !== 'editor') throw new FlowError('流程服务成员缺少团队执行权限', 403);
  await recheckWorkbenchActor(grant.workspaceId, grant.actorId, 'run');
}

export async function checkServiceRun(
  run: Pick<RunRow, 'workspaceId' | 'actorId' | 'flowId' | 'version'>,
  binding: string,
) {
  let grant: ServiceGrant;
  try {
    grant = currentServiceGrant(binding);
  } catch {
    throw new FlowError('此作业的服务授权已停用或变更', 403);
  }
  if (
    grant.workspaceId !== run.workspaceId ||
    grant.actorId !== run.actorId ||
    grant.flowId !== run.flowId ||
    grant.version !== run.version
  )
    throw new FlowError('作业与服务授权不一致', 403);
  await requireServiceMember(grant);
}
