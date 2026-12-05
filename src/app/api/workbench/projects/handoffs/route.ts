import { NextRequest } from 'next/server';
import { z } from 'zod';
import { biFailure, input } from '@/lib/bi/http';
import { workbenchError } from '@/lib/workbench/access';
import { queryObject, scope, snapshotCommand } from '@/lib/workbench/projects/contracts';
import { changeHandoff, handoffDirectory, readHandoff } from '@/lib/workbench/projects/handoffs';
export const dynamic = 'force-dynamic';
const query = z.object(scope).strict();
const json = (value: unknown) => Response.json(value, { headers: { 'Cache-Control': 'private, no-store' } });
export async function GET(request: Request) {
  try {
    const q = query
      .extend({
        id: z.string().uuid().optional(),
        page: z
          .string()
          .regex(/^[1-9]\d{0,5}$/)
          .transform(Number)
          .default(1),
      })
      .parse(queryObject(new URL(request.url).searchParams));
    return json(
      q.id
        ? await readHandoff(request.headers, q.workspace_id, q.project_id, q.id)
        : await handoffDirectory(request.headers, q.workspace_id, q.project_id, q.page),
    );
  } catch (err) {
    return workbenchError(err);
  }
}
export async function POST(request: NextRequest) {
  try {
    const q = query.parse(queryObject(request.nextUrl.searchParams));
    let raw;
    try {
      raw = await input(request, 4096);
    } catch (err) {
      return biFailure(err);
    }
    return json(await changeHandoff(request.headers, q.workspace_id, q.project_id, snapshotCommand.parse(raw)));
  } catch (err) {
    return workbenchError(err);
  }
}
