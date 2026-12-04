import { z } from 'zod';
import { requireWorkbenchAccess, workbenchError, WorkbenchProblem } from '@/lib/workbench/access';
import { AgentStudioError } from '@/lib/workbench/agents/contracts';
import { jsonBody, pageOffset } from '@/lib/workbench/agents/http';
import { listAgentReleases } from '@/lib/workbench/agents/registry';
import { FlowError } from '@/lib/workbench/flows/design';
import { mutation } from '@/lib/workbench/chat/contracts';
import {
  cancelTurn,
  convertTurn,
  getChat,
  listChats,
  listFlowChoices,
  pageSize,
  submitTurn,
  transcript,
} from '@/lib/workbench/chat/store';

export const dynamic = 'force-dynamic';
const privateHeaders = { 'Cache-Control': 'private, no-store' };
function scope(req: Request, mode: 'read' | 'run') {
  const ids = new URL(req.url).searchParams.getAll('workspace_id');
  if (ids.length !== 1 || !ids[0]) throw new WorkbenchProblem(400, '请指定工作空间。');
  return requireWorkbenchAccess(req.headers, ids[0], mode);
}
function failure(err: unknown) {
  return workbenchError(
    err instanceof AgentStudioError || err instanceof FlowError
      ? new WorkbenchProblem(err.status, err.message)
      : err,
  );
}

export async function GET(req: Request) {
  try {
    const s = await scope(req, 'read');
    const q = new URL(req.url).searchParams;
    const view = z
      .enum(['history', 'chat', 'export', 'agents', 'flows'])
      .parse(q.get('view') ?? (q.has('chat_id') ? 'chat' : 'history'));
    const offset = pageOffset(q.get('offset'));
    if (view === 'export') {
      const id = z.uuid().parse(q.get('chat_id'));
      return new Response(await transcript(s, id), {
        headers: {
          ...privateHeaders,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="shopgate-chat-' + id + '.json"',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    let data;
    if (view === 'chat') {
      const before = q.has('before')
        ? z.coerce.number().int().positive().max(2147483647).parse(q.get('before'))
        : undefined;
      data = await getChat(s, z.uuid().parse(q.get('chat_id')), before);
    } else if (view === 'agents') {
      const releases = await listAgentReleases(s.workspaceId, undefined, offset, pageSize + 1);
      data = { rows: releases.slice(0, pageSize), hasMore: releases.length > pageSize };
    } else if (view === 'flows') data = await listFlowChoices(s.workspaceId, offset);
    else data = await listChats(s, offset);
    return Response.json(data, { headers: privateHeaders });
  } catch (err) {
    return failure(err);
  }
}

export async function POST(req: Request) {
  try {
    const s = await scope(req, 'run');
    const data = mutation.parse(await jsonBody(req));
    const result =
      data.action === 'convert'
        ? await convertTurn(s, data)
        : data.action === 'cancel'
          ? await cancelTurn(s, data.chat_id, data.turn_id)
          : await submitTurn(s, data);
    return Response.json(result, { headers: privateHeaders });
  } catch (err) {
    return failure(err);
  }
}
