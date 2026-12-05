import { z } from 'zod';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { json, libraryError, libraryScope, readText } from '@/lib/workbench/library/http';
import { pageOffset } from '@/lib/workbench/library/validation';
import {
  grantSkill,
  importSkill,
  listSkillShares,
  revokeSkill,
} from '@/lib/workbench/library/skill-sharing/store';

const command = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('share'),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    target: z.string().regex(/^[a-zA-Z0-9_.:-]{1,120}$/),
    skillId: z.string().regex(/^skill-[a-z0-9][a-z0-9-]{0,80}$/),
    version: z.number().int().positive().max(2147483647),
  }),
  z.strictObject({ action: z.literal('import'), id: z.uuid(), digest: z.string().regex(/^[0-9a-f]{64}$/) }),
  z.strictObject({ action: z.literal('revoke'), id: z.uuid() }),
]);

export async function GET(request: Request) {
  try {
    const { workspace, params } = libraryScope(request);
    const { workspaceId } = await requireWorkbenchAccess(request.headers, workspace, 'edit');
    const direction = z.enum(['incoming', 'outgoing']).parse(params.get('direction') ?? 'incoming');
    return json(await listSkillShares(workspaceId, direction, pageOffset(params.get('offset'))));
  } catch (error) {
    return libraryError(error);
  }
}
export async function POST(request: Request) {
  try {
    const { workspace } = libraryScope(request);
    if (invalidBrowserMutation(request)) throw new WorkbenchProblem(403, '请从当前工作台提交操作。');
    const scope = await requireWorkbenchAccess(request.headers, workspace, 'edit');
    const data = command.parse(JSON.parse(await readText(request, 'application/json', 8192)));
    if (data.action === 'share') {
      await requireWorkbenchAccess(request.headers, workspace, 'deliver');
      return json(await grantSkill(scope, data.target, data.skillId, data.version, data.digest));
    }
    if (data.action === 'import') return json(await importSkill(scope, data.id, data.digest));
    return json(await revokeSkill(scope, data.id));
  } catch (error) {
    return libraryError(error);
  }
}
