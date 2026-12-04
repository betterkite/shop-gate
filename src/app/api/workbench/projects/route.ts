import { workbenchError } from '@/lib/workbench/access';
import { locationSchema, queryObject } from '@/lib/workbench/projects/contracts';
import { projectDirectory } from '@/lib/workbench/projects/access';
import { projectResults } from '@/lib/workbench/projects/results';

export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  try {
    const q = locationSchema.parse(queryObject(new URL(request.url).searchParams));
    if (!q.workspace_id) throw new SyntaxError();
    const data = q.project_id
      ? await projectResults(request.headers, q.workspace_id, q.project_id, q.page, q.revision)
      : await projectDirectory(request.headers, q.workspace_id, q.q, q.page);
    return Response.json(data, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    return workbenchError(err);
  }
}
