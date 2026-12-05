import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { biAgentIdentifier } from '@/lib/bi/agent/contracts';
import { requireWorkbenchAccess, workbenchError } from '@/lib/workbench/access';
import { boardsHref } from '@/lib/workbench/boards/contracts';
import { BoardLibrary } from './BoardLibrary';

export const metadata: Metadata = { title: '经营看板 · Shop Gate' };
export const dynamic = 'force-dynamic';
const location = z.object({ workspace_id: biAgentIdentifier.optional(),
  board_id: z.string().uuid().optional(), card_id: z.string().uuid().optional() }).refine(q => !q.card_id || q.board_id);
export default async function BoardsPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const value = location.safeParse(await searchParams);
  if (!value.success) return <p className="p-6" role="alert">看板链接无效，请从经营看板重新打开。</p>;
  const q = value.data;
  let access;
  try { access = await requireWorkbenchAccess(await headers(), q.workspace_id, 'read'); }
  catch (err) {
    const response = workbenchError(err);
    if (response.status === 401) {
      const next = q.workspace_id ? boardsHref(q.workspace_id, q.board_id, q.card_id) : '/workbench/boards';
      redirect('/login?next=' + encodeURIComponent(next));
    }
    return <p className="p-6" role="alert">{(await response.json()).message}</p>;
  }
  if (!q.workspace_id) redirect(boardsHref(access.workspaceId, q.board_id, q.card_id));
  return <BoardLibrary key={[access.workspaceId, q.board_id, q.card_id].join('/')}
    ws={access.workspaceId} boardId={q.board_id} cardId={q.card_id} />;
}
