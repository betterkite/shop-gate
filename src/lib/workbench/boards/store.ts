import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '@/lib/workbench/access';
import type { BiAgentAuthority } from '@/lib/bi/agent/authorization';
import { biAgentAnswerSchema } from '@/lib/bi/agent/result-contracts';
import { ledgerRowSchema } from '@/lib/bi/overview-contracts';
import { hashPiAgentProvenance } from '@/lib/services/pi-agent-provenance';
import { cardSchema, type Board, type BoardMutation, type Card } from './contracts';

type Access = BiAgentAuthority;
type Tx = Prisma.TransactionClient;
const missing = () => new WorkbenchProblem(404, '找不到这份看板或依据，或当前账号无权查看。');
const conflict = () => new WorkbenchProblem(409, '依据或看板布局已变化，请刷新后重试。');

function boardAccess(a: Access) {
  return Prisma.sql`b.workspace_id = ${a.workspaceId} AND (b.owner_id = ${a.actorId} OR b.visibility = 'workspace')`;
}
export function listBoards(a: Access, db: Tx = prisma) {
  return db.$queryRaw<Board[]>`SELECT id, title, visibility FROM workbench_boards b
    WHERE ${boardAccess(a)} ORDER BY created_at DESC, id`;
}
async function boardById(a: Access, id: string, db: Tx, lock = false) {
  const [board] = await db.$queryRaw<Board[]>`SELECT id, title, visibility FROM workbench_boards b
    WHERE ${boardAccess(a)} AND b.id = ${id} ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
  if (!board) throw missing();
  return board;
}

// Both saves and subsequent reads resolve the BI source. A retained card ID or
// board membership alone cannot substitute for a completed, private answer.
const evidence = Prisma.sql`FROM bi_agent_results r
  JOIN agent_runs run ON run.id = r.run_id
  JOIN bi_agent_answers ans ON ans.run_id = run.id
  JOIN bi_agent_requests q ON q.id = run.bi_request_id AND q.actor_user_id = run.actor_user_id
    AND q.execution_scope_id = run.execution_scope_id
  JOIN agent_execution_scopes s ON s.id = run.execution_scope_id`;
function evidenceAccess(a: Access) {
  return Prisma.sql`run.actor_user_id = ${a.actorId} AND s.workspace_id = ${a.workspaceId}
    AND s.kind = 'bi_dataset' AND run.status = 'completed' AND r.complete AND r.collected = r.total
    AND jsonb_exists(ans.content -> 'evidence_ids', r.id)
    AND r.metadata ->> 'workspace_id' = s.workspace_id AND r.metadata ->> 'dataset_id' = s.dataset_id
    AND r.metadata -> 'version' = to_jsonb(q.dataset_version)
    AND r.metadata -> 'accounting_revision' = to_jsonb(q.dataset_version)
    AND r.metadata -> 'total' = to_jsonb(r.total)`;
}
const cardSources = Prisma.sql`${evidence}
  JOIN workbench_board_cards c ON c.run_id = run.id AND c.result_id = r.id
    AND c.workspace_id = s.workspace_id AND c.author_id = run.actor_user_id
    AND c.dataset_id = s.dataset_id AND c.dataset_version = q.dataset_version
  JOIN workbench_boards b ON b.id = c.board_id AND b.workspace_id = c.workspace_id`;
const cardFields = Prisma.sql`c.id, c.title, c.width, c.run_id, c.result_id, c.dataset_id, c.dataset_version,
  r.query, r.metadata, r.total`;
export async function readBoard(a: Access, id: string, db: Tx = prisma) {
  const board = await boardById(a, id, db);
  const rows = await db.$queryRaw<Card[]>`SELECT ${cardFields} ${cardSources}
    WHERE ${evidenceAccess(a)} AND ${boardAccess(a)} AND b.id = ${id} ORDER BY c.position, c.id`;
  return { workspace_id: a.workspaceId, board, cards: rows.map(row => cardSchema.parse(row)) };
}

async function readRows(db: Tx, resultId: string, sourceTotal: number, page: number, size: number, search: string) {
  const offset = (page - 1) * size;
  let total = sourceTotal;
  let positions: number[];
  if (search) {
    // Search all original rows, then fetch and check only the chunks used for
    // this page. strpos treats user input (including % and _) literally.
    const [match] = await db.$queryRaw<{ total: number; positions: number[] }[]>`
      WITH matches AS MATERIALIZED (
        SELECT ((p.page - 1) * 100 + ord - 1)::int AS pos FROM bi_agent_result_pages p
        CROSS JOIN LATERAL jsonb_array_elements(p.rows) WITH ORDINALITY AS item(data, ord)
        WHERE p.result_id = ${resultId} AND (strpos(lower(data->>'name'), lower(${search})) > 0
          OR strpos(lower(data->>'key'), lower(${search})) > 0)
      )
      SELECT (SELECT count(*)::int FROM matches) AS total,
        ARRAY(SELECT pos FROM matches ORDER BY pos LIMIT ${size} OFFSET ${offset}) AS positions`;
    total = match.total;
    positions = match.positions;
  } else {
    positions = Array.from({ length: Math.min(size, Math.max(0, total - offset)) }, (_, i) => offset + i);
  }
  const pageIds = [...new Set(positions.map(i => Math.floor(i / 100) + 1))];
  const chunks = pageIds.length ? await db.$queryRaw<{ page: number; rows: unknown; digest: string }[]>`
    SELECT page, rows, digest FROM bi_agent_result_pages WHERE result_id = ${resultId}
    AND page IN (${Prisma.join(pageIds)})` : [];
  const rowsByPage = new Map(chunks.map(chunk => {
    if (hashPiAgentProvenance(chunk.rows) !== chunk.digest) throw conflict();
    const rows = z.array(ledgerRowSchema).parse(chunk.rows);
    if (rows.length !== Math.min(100, sourceTotal - (chunk.page - 1) * 100)) throw conflict();
    return [chunk.page, rows] as const;
  }));
  const rows = positions.map(pos => {
    const row = rowsByPage.get(Math.floor(pos / 100) + 1)?.[pos % 100];
    if (!row) throw conflict();
    return row;
  });
  return { page, page_size: size, total, rows };
}

export async function readCard(a: Access, boardId: string, cardId: string, page: number,
  size: 20 | 100, search: string, db: Tx = prisma) {
  const [row] = await db.$queryRaw<(Card & { answer: unknown; instruction: string; conversation_id: string; question_page: number })[]>`
    SELECT ${cardFields}, ans.content AS answer, q.instruction, q.conversation_id,
      (1 + (SELECT count(*) FROM bi_agent_requests prior WHERE prior.conversation_id = q.conversation_id
        AND prior.actor_user_id = q.actor_user_id AND (prior.created_at, prior.id) < (q.created_at, q.id)) / 20)::int AS question_page
    ${cardSources} WHERE ${evidenceAccess(a)} AND ${boardAccess(a)} AND b.id = ${boardId} AND c.id = ${cardId}`;
  if (!row) throw missing();
  const card = cardSchema.parse(row);
  return { workspace_id: a.workspaceId, board_id: boardId, card, answer: biAgentAnswerSchema.parse(row.answer),
    instruction: row.instruction, conversation_id: row.conversation_id, question_page: row.question_page,
    ...await readRows(db, card.result_id, card.total, page, size, search) };
}

async function createBoard(a: Access, board: Board, db: Tx) {
  if (a.workspaceId.startsWith('account:') && board.visibility !== 'private') {
    throw new WorkbenchProblem(422, '个人空间中的看板仅自己可见。');
  }
  const [created] = await db.$queryRaw<{ id: string }[]>`INSERT INTO workbench_boards AS b
    (workspace_id, id, owner_id, title, visibility) VALUES
    (${a.workspaceId}, ${board.id}, ${a.actorId}, ${board.title}, ${board.visibility})
    ON CONFLICT (workspace_id, id) DO UPDATE SET id = b.id
    WHERE b.owner_id = EXCLUDED.owner_id AND b.title = EXCLUDED.title AND b.visibility = EXCLUDED.visibility
    RETURNING id`;
  if (!created) throw conflict();
}

export function changeBoard(a: Access, command: BoardMutation, db: PrismaClient = prisma) {
  return db.$transaction(async tx => {
    if (command.action === 'create') {
      await createBoard(a, command.board, tx);
      return { workspace_id: a.workspaceId, board_id: command.board.id };
    }
    if (command.action === 'save' && command.new_board) {
      if (command.new_board.id !== command.board_id) throw conflict();
      await createBoard(a, command.new_board, tx);
    }
    const board = await boardById(a, command.board_id, tx, true);
    const result = { workspace_id: a.workspaceId, board_id: board.id };
    if (command.action === 'rename') {
      await tx.$executeRaw`UPDATE workbench_boards SET title = ${command.title}
        WHERE workspace_id = ${a.workspaceId} AND id = ${board.id}`;
      return result;
    }
    const own = Prisma.sql`workspace_id = ${a.workspaceId} AND board_id = ${board.id} AND author_id = ${a.actorId}`;
    if (command.action === 'save') {
      const [saved] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO workbench_board_cards AS current
        (workspace_id, board_id, id, author_id, title, position, run_id, result_id, dataset_id, dataset_version)
        SELECT s.workspace_id, ${board.id}, ${randomUUID()}, run.actor_user_id, ${command.title},
          (SELECT COALESCE(MAX(position) + 1, 0) FROM workbench_board_cards WHERE ${own}),
          run.id, r.id, s.dataset_id, q.dataset_version ${evidence}
        WHERE ${evidenceAccess(a)} AND run.id = ${command.run_id} AND r.id = ${command.result_id}
          AND s.dataset_id = ${command.dataset_id} AND q.dataset_version = ${command.dataset_version}
        ON CONFLICT (workspace_id, board_id, author_id, result_id) DO UPDATE SET id = current.id RETURNING id`;
      if (!saved) throw missing();
      return { ...result, card_id: saved.id };
    }
    if (command.action === 'style') {
      const changed = await tx.$executeRaw`UPDATE workbench_board_cards SET title = ${command.title}, width = ${command.width}
        WHERE ${own} AND id = ${command.card_id}`;
      if (!changed) throw missing();
    } else {
      const cards = await tx.$queryRaw<{ id: string; position: number }[]>`SELECT c.id, c.position ${cardSources}
        WHERE ${boardAccess(a)} AND ${evidenceAccess(a)} AND b.id = ${board.id} ORDER BY c.position, c.id`;
      const index = cards.findIndex(c => c.id === command.card_id);
      const neighbor = cards[index + (command.direction === 'up' ? -1 : 1)];
      if (index < 0 || neighbor?.id !== command.adjacent_id) throw conflict();
      await tx.$executeRaw`UPDATE workbench_board_cards SET position = CASE WHEN id = ${command.card_id}
        THEN ${neighbor.position}::int ELSE ${cards[index].position}::int END
        WHERE ${own} AND id IN (${command.card_id}, ${neighbor.id})`;
    }
    return { ...result, card_id: command.card_id };
  });
}
