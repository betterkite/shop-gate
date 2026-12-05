import { NextRequest } from 'next/server';
import { z } from 'zod';
import { biAgentIdentifier } from '@/lib/bi/agent/contracts';
import { recheckBiAgentSession } from '@/lib/bi/agent/authorization';
import { biFailure, input } from '@/lib/bi/http';
import { requireWorkbenchAccess, workbenchError, WorkbenchProblem, type WorkbenchAccess } from '@/lib/workbench/access';
import { boardMutation } from '@/lib/workbench/boards/contracts';
import { changeBoard, listBoards, readBoard, readCard } from '@/lib/workbench/boards/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const id = z.string().uuid();
const scope = { workspace_id: biAgentIdentifier };
const reads = z.union([
  z.object(scope).strict(),
  z.object({ ...scope, board_id: id }).strict(),
  z.object({ ...scope, board_id: id, card_id: id,
    page: z.string().regex(/^[1-9]\d{0,6}$/).transform(Number).default(1),
    page_size: z.enum(['20', '100']).default('20'),
    search: z.string().trim().max(150).refine(s => !s.includes('\0') && s.isWellFormed()).default(''),
  }).strict(),
]);
function query(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  if (new Set(params.keys()).size !== params.size) throw new WorkbenchProblem(422, '链接中有重复参数。');
  return Object.fromEntries(params);
}
async function checkEvidenceAccess(a: WorkbenchAccess) {
  const bi = await recheckBiAgentSession(a.sessionId, a.workspaceId, 'read');
  if (bi.actorId !== a.actorId || bi.workspaceId !== a.workspaceId) throw new WorkbenchProblem(403, '经营依据访问权限已变化。');
}
function json(data: unknown) {
  return Response.json({ success: true, data }, { headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
}
export async function GET(request: NextRequest) {
  try {
    const q = reads.parse(query(request));
    const a = await requireWorkbenchAccess(request.headers, q.workspace_id, 'read');
    await checkEvidenceAccess(a);
    if ('card_id' in q) {
      const result = await readCard(a, q.board_id, q.card_id, q.page, q.page_size === '100' ? 100 : 20, q.search);
      await checkEvidenceAccess(a);
      return json(result);
    }
    if ('board_id' in q) return json(await readBoard(a, q.board_id));
    let canEdit = true;
    try { await requireWorkbenchAccess(request.headers, q.workspace_id, 'edit'); }
    catch (err) { if (workbenchError(err).status !== 403) throw err; canEdit = false; }
    return json({ workspace_id: a.workspaceId, boards: await listBoards(a), can_edit: canEdit });
  } catch (error) { return workbenchError(error); }
}
export async function POST(request: NextRequest) {
  try {
    const q = z.object(scope).strict().parse(query(request));
    const a = await requireWorkbenchAccess(request.headers, q.workspace_id, 'edit');
    await checkEvidenceAccess(a);
    let body;
    try { body = await input(request, 8192); } catch (error) { return biFailure(error); }
    return json(await changeBoard(a, boardMutation.parse(body)));
  } catch (error) { return workbenchError(error); }
}
