import { agentRoute as endpoint, jsonBody, pageOffset } from '@/lib/workbench/agents/http';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { runSchema } from '@/lib/workbench/evaluations/contracts';
import { enqueueEvaluation, listRuns } from '@/lib/workbench/evaluations/store';

type Params = { params: Promise<{ suiteId: string }> };
export function GET(request: Request, { params }: Params) {
  return endpoint(request, 'read', async ({ workspaceId, actorId }, query) => listRuns(workspaceId, (await params).suiteId, pageOffset(query.get('offset')), query.get('skill_trials') === '1' ? actorId : undefined));
}
export function POST(request: Request, { params }: Params) {
  return endpoint(request, 'run', async scope => {
    const input = runSchema.parse(await jsonBody(request));
    if (input.skillCandidateId && invalidBrowserMutation(request))
      throw new WorkbenchProblem(403, '请从当前工作台提交候选包评测。');
    return { run: await enqueueEvaluation(scope, (await params).suiteId, input) };
  });
}
