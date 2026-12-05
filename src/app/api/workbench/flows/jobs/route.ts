import { body, endpoint } from '@/lib/workbench/flows/http';
import { jobRequest, submitJob } from '@/lib/workbench/flows/jobs';

export function POST(request: Request) {
  return endpoint(
    request,
    'run',
    async (actor) => {
      const job = await submitJob(actor, jobRequest.parse(await body(request)));
      const location =
        '/api/workbench/flows/jobs/' +
        job.id +
        '?' +
        new URLSearchParams({ workspace_id: actor.workspaceId });
      return { ...job, statusUrl: location };
    },
    202,
  );
}
