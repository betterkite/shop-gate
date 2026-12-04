import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { ConnectionError } from './catalog';
import type { Action, ConnectionCursors, ConnectionFeed, HistoryLinks } from './types';

type Key = { at: string; id: string };
type Cursor = { direction: 'older' | 'newer'; anchor: Key; ceiling: Key };
type Row = { id: string; created_at: Date };
type CursorParams = Partial<Record<'inbox_cursor' | 'activity_cursor', string | string[]>>;
const invalidCursor = () => new ConnectionError(400, 'INVALID_HISTORY_CURSOR', '分页位置无效，请返回最新记录。');

export function historyCursors(params: CursorParams): ConnectionCursors {
  const cursors: ConnectionCursors = {};
  for (const feed of ['inbox', 'activity'] as const) {
    const value = params[`${feed}_cursor`];
    if (value === undefined || (Array.isArray(value) && !value.length)) continue;
    if (Array.isArray(value) && value.length !== 1) throw invalidCursor();
    const token = Array.isArray(value) ? value[0] : value;
    if (!token || token.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(token)) throw invalidCursor();
    cursors[feed] = token;
  }
  return cursors;
}

function validKey(at: unknown, id: unknown): Key {
  if (typeof at !== 'string' || at.startsWith('0000') || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at)
      || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at
      || typeof id !== 'string' || !id.length || id.length > 256 || !id.isWellFormed() || /[\u0000-\u001f]/.test(id)) throw invalidCursor();
  return { at, id };
}

function decode(token: string | undefined, workspaceId: string, feed: ConnectionFeed): Cursor | undefined {
  if (token === undefined) return;
  try {
    if (!token || token.length > 2048) throw invalidCursor();
    const bytes = Buffer.from(token, 'base64url');
    if (bytes.toString('base64url') !== token) throw invalidCursor();
    const parts: unknown = JSON.parse(bytes.toString('utf8'));
    if (!Array.isArray(parts) || parts.length !== 7) throw invalidCursor();
    const [space, list, direction, at, id, topAt, topId] = parts;
    if (space !== workspaceId || list !== feed || (direction !== 'older' && direction !== 'newer')) throw invalidCursor();
    return { direction, anchor: validKey(at, id), ceiling: validKey(topAt, topId) };
  } catch { throw invalidCursor(); }
}

function pageWindow(cursor: Cursor | undefined, size: number) {
  const newer = cursor?.direction === 'newer';
  const comparison = newer ? Prisma.sql`>` : Prisma.sql`<`;
  const order = newer ? Prisma.sql`ASC` : Prisma.sql`DESC`;
  // TIMESTAMPTZ(3) round-trips through an ISO UTC timestamp without losing precision.
  const boundary = cursor ? Prisma.sql`
    AND (o.created_at, o.id) <= (${cursor.ceiling.at}::timestamptz, ${cursor.ceiling.id})
    AND (o.created_at, o.id) ${comparison} (${cursor.anchor.at}::timestamptz, ${cursor.anchor.id})` : Prisma.empty;
  return Prisma.sql`${boundary} ORDER BY o.created_at ${order}, o.id ${order} LIMIT ${size + 1}`;
}

function page<T extends Row>(workspaceId: string, feed: ConnectionFeed, input: T[], cursor: Cursor | undefined, size: number) {
  const rows = input.slice(0, size);
  const links: HistoryLinks = { previous: null, next: null };
  if (!rows.length) return { rows, links };
  const newer = cursor?.direction === 'newer';
  if (newer) rows.reverse();
  const first = rows[0], last = rows[rows.length - 1];
  const ceiling = cursor?.ceiling ?? { at: first.created_at.toISOString(), id: first.id };
  function encode(direction: Cursor['direction'], row: Row) {
    return Buffer.from(JSON.stringify([workspaceId, feed, direction, row.created_at.toISOString(), row.id, ceiling.at, ceiling.id])).toString('base64url');
  }
  if (newer ? input.length > size : !!cursor) links.previous = encode('newer', first);
  if (newer || input.length > size) links.next = encode('older', last);
  return { rows, links };
}

const inboxSize = 20;
const activitySize = 30;

export async function connectionHistory(workspaceId: string, cursors: ConnectionCursors) {
  const inboxCursor = decode(cursors.inbox, workspaceId, 'inbox');
  const activityCursor = decode(cursors.activity, workspaceId, 'activity');
  const [messages, operations] = await Promise.all([
    prisma.$queryRaw<(Row & { text: string })[]>`SELECT o.id, o.inbox_text AS text, o.created_at
      FROM workbench_connection_operations o WHERE o.workspace_id = ${workspaceId} AND o.inbox_text IS NOT NULL
      ${pageWindow(inboxCursor, inboxSize)}`,
    prisma.$queryRaw<(Row & { label: string; kind: Action; status: string })[]>`
      SELECT o.id, c.label, o.kind, CASE WHEN o.status = 'pending' AND o.created_at < now() - interval '1 minute'
        THEN CASE WHEN o.kind = 'deliver' THEN 'unknown' ELSE 'failed' END ELSE o.status END AS status, o.created_at
      FROM workbench_connection_operations o JOIN workbench_connections c ON (c.workspace_id, c.id) = (o.workspace_id, o.connection_id)
      WHERE o.workspace_id = ${workspaceId} ${pageWindow(activityCursor, activitySize)}`,
  ]);
  const inbox = page(workspaceId, 'inbox', messages, inboxCursor, inboxSize);
  const activity = page(workspaceId, 'activity', operations, activityCursor, activitySize);
  return {
    inbox: inbox.rows.map(({ created_at, ...row }) => ({ ...row, createdAt: created_at.toISOString() })),
    activity: activity.rows.map(({ created_at, ...row }) => ({ ...row, createdAt: created_at.toISOString() })),
    pagination: { inbox: inbox.links, activity: activity.links },
  };
}
