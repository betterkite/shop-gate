import { z } from 'zod';
import { requireWorkbenchAccess, workbenchError, WorkbenchProblem, type WorkbenchMode } from '@/lib/workbench/access';
import { quotaErrorResponse } from '@/lib/quota/http';
import { AgentStudioError, identifier, pageSize, type AgentScope } from './contracts';

export type AgentParams = { params: Promise<{ agentId: string }> };
export type VersionParams = { params: Promise<{ agentId: string; version: string }> };
export async function agentRoute(request: Request, mode: WorkbenchMode, action: (scope: AgentScope, query: URLSearchParams) => Promise<object>) {
  try {
    const query = new URL(request.url).searchParams;
    if (query.getAll('workspace_id').length !== 1) throw new AgentStudioError(400, '请指定一个工作空间。');
    const workspaceId = identifier.parse(query.get('workspace_id'));
    const scope = await requireWorkbenchAccess(request.headers, workspaceId, mode);
    const data = await action(scope, query);
    if (data instanceof Response) return data;
    return Response.json({ workspace_id: scope.workspaceId, ...data }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof AgentStudioError) {
      const response = workbenchError(new WorkbenchProblem(error.status, error.message));
      if (error.operationFinal) response.headers.set('X-Agent-Operation', 'final');
      return response;
    }
    return quotaErrorResponse(error) ?? workbenchError(error);
  }
}

export async function jsonBody(request: Request): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new AgentStudioError(415, '请提交 JSON 请求内容。');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new AgentStudioError(400, '请提交 JSON 请求内容。');
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 128 * 1024) {
        await reader.cancel();
        throw new AgentStudioError(413, '提交内容过大。');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function pageOffset(raw: string | null) {
  return z.coerce.number().int().min(0).max(2_147_483_647).parse(raw ?? 0);
}
export function pageOf<T>(records: T[], offset: number) {
  return { items: records.slice(0, pageSize), nextOffset: records.length > pageSize ? offset + pageSize : null };
}
