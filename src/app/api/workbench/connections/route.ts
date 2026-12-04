import { z } from 'zod';
import { bindConnection, connectionDashboard } from '@/lib/workbench/connections/store';
import { historyCursors } from '@/lib/workbench/connections/history';
import { body, reply, scoped } from './request';

export const dynamic = 'force-dynamic';

export function GET(request: Request) {
  return reply(async () => {
    const { workspaceId } = await scoped(request, 'read');
    const query = new URL(request.url).searchParams;
    return connectionDashboard(workspaceId, historyCursors({
      inbox_cursor: query.getAll('inbox_cursor'), activity_cursor: query.getAll('activity_cursor'),
    }));
  });
}
export function POST(request: Request) {
  return reply(async () => {
    const { workspaceId, actorId } = await scoped(request, 'edit');
    const { catalog_id, expected_revision } = await body(request, z.strictObject({
      catalog_id: z.string().min(1).max(64), expected_revision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    }));
    return bindConnection(workspaceId, actorId, catalog_id, expected_revision);
  });
}
