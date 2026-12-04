import { workbenchError } from '@/lib/workbench/access';
import { artifactQuery, queryObject } from '@/lib/workbench/projects/contracts';
import { readArtifact } from '@/lib/workbench/projects/results';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  try {
    const q = artifactQuery.parse(queryObject(new URL(request.url).searchParams));
    const file = await readArtifact(request.headers, q.workspace_id, q.project_id, q.revision, q.index);
    return Response.json(file, {
      headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  } catch (err) {
    return workbenchError(err);
  }
}
