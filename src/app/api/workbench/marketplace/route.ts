import { z } from 'zod';
import { WorkbenchProblem, workbenchError, requireWorkbenchAccess, recheckWorkbenchActor } from '@/lib/workbench/access';
import { invalidBrowserMutation } from '@/lib/workbench/request-origin';
import { limitedBody } from '@/lib/workbench/connections/bounded-text';
import { readConnection } from '@/lib/workbench/connections/runtime';
import { dailyReportConnections } from '@/lib/workbench/connections/store';
import { dailyFile, businessDay, dimensions, windowInput } from '@/lib/workbench/marketplace/contracts';
import { fetchDaily } from '@/lib/workbench/marketplace/fetch';
import { marketplaceReport, storeDaily } from '@/lib/workbench/marketplace/store';

const revision = z.number().int().nonnegative();
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('import'), file: dailyFile, revision }),
  dimensions
    .extend({
      action: z.literal('fetch'),
      connection: z.uuid(),
      day: businessDay,
      revision,
      requestId: z.uuid(),
    })
    .strict(),
]);
export async function GET(req: Request) {
  try {
    const q = new URL(req.url).searchParams;
    const scope = await requireWorkbenchAccess(req.headers, q.get('workspace_id'), 'read');
    const query = windowInput.parse({
      store: q.get('store'),
      site: q.get('site'),
      days: Number(q.get('days') || 7),
      end: q.get('end') || undefined,
      page: Number(q.get('page') || 1),
    });
    return Response.json(await marketplaceReport(scope.workspaceId, query), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    return workbenchError(error);
  }
}

export async function POST(req: Request) {
  try {
    if (invalidBrowserMutation(req)) throw new WorkbenchProblem(403, '请在当前站点提交。');
    const scope = await requireWorkbenchAccess(
      req.headers,
      new URL(req.url).searchParams.get('workspace_id'),
      'edit',
    );
    if (req.headers.get('content-type')?.split(';')[0] !== 'application/json')
      throw new WorkbenchProblem(415, '请选择 JSON 日报。');
    let raw: unknown;
    try {
      raw = JSON.parse(await limitedBody(req, 8 * 1024 * 1024));
    } catch (e) {
      throw new WorkbenchProblem(
        e instanceof RangeError ? 413 : 422,
        '请使用不超过 8 MiB 的有效 JSON 日报。',
      );
    }
    const input = command.parse(raw);
    let file;
    if (input.action === 'fetch') {
      const binding = (await dailyReportConnections(scope.workspaceId)).find(
        (b) => b.id === input.connection,
      );
      if (!binding) throw new WorkbenchProblem(404, '未找到可读取 Temu 日报的授权连接。');
      const report = await fetchDaily(input, input.requestId, (query, operationId) =>
        readConnection({ ...scope, connectionId: binding.id, input: query, operationId, signal: req.signal }), req.signal);
      const live = await requireWorkbenchAccess(req.headers, scope.workspaceId, 'edit');
      if (live.actorId !== scope.actorId || live.sessionId !== scope.sessionId)
        throw new WorkbenchProblem(403, '读取期间成员会话已变更。');
      await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'run');
      if (!(await dailyReportConnections(scope.workspaceId)).some(b => b.id === binding.id))
        throw new WorkbenchProblem(409, '读取期间日报连接已停用或变更。');
      req.signal.throwIfAborted();
      file = { ...report.file, source: binding.name + ' · ' + report.file.source +
        (report.snapshot ? ' · 快照 ' + report.snapshot : '') };
    } else file = input.file;
    return Response.json({
      ...(await storeDaily(scope.workspaceId, scope.actorId, file, input.revision)),
      store: file.store,
      site: file.site,
      day: file.day,
    });
  } catch (error) {
    return workbenchError(error);
  }
}
