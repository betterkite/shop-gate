import { reportSnippet } from '@/lib/workbench/documents/locations';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { LibraryError, boundedSnippet, content, missing, positiveVersion } from './validation';
import {
  SNIPPET_LENGTH,
  type LibraryDetail,
  type LibraryEntry,
  type LibraryKind,
  type VersionInfo,
} from './types';

const decisionJoins = Prisma.sql`
  LEFT JOIN workbench_library_decisions r
    ON (r.workspace_id,r.item_id,r.version) = (v.workspace_id,v.item_id,v.version) AND r.action = 'review'
  LEFT JOIN workbench_library_decisions p
    ON (p.workspace_id,p.item_id,p.version) = (v.workspace_id,v.item_id,v.version) AND p.action = 'publish'`;
const statusColumn = Prisma.sql`CASE WHEN p.actor IS NOT NULL THEN 'published'
  WHEN r.actor IS NOT NULL THEN 'reviewed' ELSE 'draft' END AS status`;
const effectiveKind = Prisma.sql`CASE WHEN i.id LIKE 'shared-skill-%' THEN 'skill' ELSE i.kind END`;

export type Ranked = LibraryEntry & { score: number; timestamp: number };

export async function searchAuthored(
  workspaceId: string,
  terms: string[],
  offset: number,
  limit: number,
  editing: boolean,
  kind?: LibraryKind,
  version?: number,
): Promise<Ranked[]> {
  if (kind === 'method') return [];
  const tokens = terms.length
    ? Prisma.sql`ARRAY[${Prisma.join(terms)}]::text[]`
    : Prisma.sql`ARRAY[]::text[]`;
  const selectedVersion =
    version ?? (editing ? Prisma.sql`i.latest_version` : Prisma.sql`i.published_version`);
  type Row = Omit<Ranked, 'versionLabel' | 'timestamp'> & { created_at: Date; filename: string | null; report_body: string | null };
  const rows = await prisma.$queryRaw<Row[]>`
    SELECT i.id, ${effectiveKind} AS kind, v.title, v.version, v.created_at, ${statusColumn}, hit.score, i.filename,
      CASE WHEN ${terms.length > 0} AND i.filename ~* '\\.(csv|tsv|xlsx|pdf)$' THEN v.body END AS report_body,
      substring(v.body FROM greatest(1, coalesce(hit.pos,1) - 48) FOR ${SNIPPET_LENGTH}::int) AS text
    FROM workbench_library_items i
    JOIN workbench_library_versions v ON (v.workspace_id,v.item_id) = (i.workspace_id,i.id)
      AND v.version = ${selectedVersion}
    ${decisionJoins}
    CROSS JOIN LATERAL (
      SELECT coalesce(sum(CASE WHEN strpos(lower(v.title),word) > 0 THEN 4
        WHEN strpos(lower(v.body),word) > 0 OR strpos(lower(i.filename),word) > 0 THEN 1 ELSE 0 END),0)::int AS score,
        min(nullif(strpos(lower(v.body),word),0)) AS pos
      FROM unnest(${tokens}) AS word
    ) hit
    WHERE i.workspace_id = ${workspaceId} ${kind ? Prisma.sql`AND ${effectiveKind} = ${kind}` : Prisma.empty}
      ${editing ? Prisma.empty : Prisma.sql`AND p.actor IS NOT NULL`}
      ${terms.length ? Prisma.sql`AND hit.score > 0` : Prisma.empty}
    ORDER BY hit.score DESC, v.created_at DESC, i.id COLLATE "C" LIMIT ${limit} OFFSET ${offset}`;
  return rows.map(({ created_at, filename, report_body, ...row }) => ({
    ...row,
    versionLabel: String(row.version),
    text: report_body ? reportSnippet(filename, report_body, terms)?.text ?? boundedSnippet(row.text) : boundedSnippet(row.text),
    timestamp: created_at.getTime(),
  }));
}

type HistoryRow = {
  title: string;
  version: number;
  status: VersionInfo['status'];
  author: string;
  created: Date;
  reviewer: string | null;
  reviewed: Date | null;
  publisher: string | null;
  published: Date | null;
};

export async function authoredDetail(
  workspaceId: string,
  id: string,
  editing: boolean,
  version?: number,
): Promise<LibraryDetail> {
  // Use a single read snapshot for visibility, history and the chosen revision.
  return prisma.$transaction(
    async (tx) => {
      const history = await tx.$queryRaw<HistoryRow[]>`
      SELECT v.title, v.version, ${statusColumn}, v.author, v.created_at AS created,
        r.actor AS reviewer, r.created_at AS reviewed, p.actor AS publisher, p.created_at AS published
      FROM workbench_library_versions v ${decisionJoins}
      WHERE v.workspace_id = ${workspaceId} AND v.item_id = ${id}
        ${editing ? Prisma.empty : Prisma.sql`AND p.actor IS NOT NULL`} ORDER BY v.version DESC`;
      const selected = version === undefined ? history[0] : history.find((row) => row.version === version);
      if (!selected) throw missing();
      const [item] = await tx.$queryRaw<
        { kind: 'note' | 'document' | 'skill'; filename: string | null; text: string }[]
      >`
      SELECT ${effectiveKind} AS kind, i.filename, v.body AS text FROM workbench_library_items i
      JOIN workbench_library_versions v ON (v.workspace_id,v.item_id) = (i.workspace_id,i.id)
      WHERE i.workspace_id = ${workspaceId} AND i.id = ${id} AND v.version = ${selected.version}`;
      const [origin] = id.startsWith('shared-skill-')
        ? await tx.$queryRaw<{ workspace: string; version: string; digest: string }[]>`
            SELECT s.origin_workspace AS workspace, s.version_label AS version, s.sha256 AS digest
            FROM workbench_skill_imports i JOIN workbench_skill_shares s
              ON s.target_workspace = i.workspace_id AND s.id = i.share_id
            WHERE i.workspace_id = ${workspaceId} AND i.item_id = ${id}`
        : [];
      return {
        id,
        ...item,
        ...(origin && { packageSha256: origin.digest }),
        title: selected.title,
        version: selected.version,
        versionLabel: String(selected.version),
        source: origin
          ? `工作区 ${origin.workspace} · v${origin.version} · SHA-256 ${origin.digest}`
          : item.filename || '工作区笔记',
        status: selected.status,
        versions: history.map((r) => ({
          title: r.title,
          version: r.version,
          versionLabel: String(r.version),
          status: r.status,
          author: r.author,
          createdAt: r.created.toISOString(),
          reviewer: r.reviewer,
          reviewedAt: r.reviewed?.toISOString() ?? null,
          publisher: r.publisher,
          publishedAt: r.published?.toISOString() ?? null,
        })),
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}

function appendVersion(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  id: string,
  version: number,
  actor: string,
  draft: ReturnType<typeof content>,
) {
  return tx.$executeRaw`INSERT INTO workbench_library_versions (workspace_id,item_id,version,title,body,author)
    VALUES (${workspaceId},${id},${version},${draft.title},${draft.text},${actor})`;
}
export async function createAsset(
  workspaceId: string,
  actor: string,
  title: unknown,
  text: unknown,
  filename: string | null = null,
) {
  const draft = content(title, text);
  const id = randomUUID();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`INSERT INTO workbench_library_items (workspace_id,id,kind,filename)
      VALUES (${workspaceId},${id},${filename ? 'document' : 'note'},${filename})`;
    await appendVersion(tx, workspaceId, id, 1, actor, draft);
  });
  return { id, version: 1 };
}

export async function changeAsset(
  workspaceId: string,
  actor: string,
  id: string,
  input: Record<string, unknown>,
) {
  if (/^(skill|method)-/.test(id)) throw new LibraryError(403, '产品内置资料为只读。');
  const version = positiveVersion(input.version);
  const action = input.action;
  if (id.startsWith('shared-skill-') && action === 'revise')
    throw new LibraryError(403, '已导入的技能版本为只读快照。');
  if (action !== 'revise' && action !== 'review' && action !== 'publish')
    throw new LibraryError(400, '未知版本操作。');
  const draft = action === 'revise' ? content(input.title, input.text) : null;
  return prisma.$transaction(async (tx) => {
    const [item] = await tx.$queryRaw<{ latest_version: number; published_version: number | null }[]>`
      SELECT latest_version, published_version FROM workbench_library_items
      WHERE workspace_id = ${workspaceId} AND id = ${id} FOR UPDATE`;
    if (!item) throw missing();
    if (item.latest_version !== version) throw new LibraryError(409, '资料已有更新，请重新打开最新版本。');
    if (draft) {
      const next = version + 1;
      await appendVersion(tx, workspaceId, id, next, actor, draft);
      await tx.$executeRaw`UPDATE workbench_library_items SET latest_version = ${next}
        WHERE workspace_id = ${workspaceId} AND id = ${id}`;
      return { id, version: next };
    }
    if (action === 'publish') {
      const [review] = await tx.$queryRaw<{ actor: string }[]>`SELECT actor FROM workbench_library_decisions
        WHERE workspace_id = ${workspaceId} AND item_id = ${id} AND version = ${version} AND action = 'review'`;
      if (!review) throw new LibraryError(409, '请先审核这个版本。');
    }
    await tx.$executeRaw`INSERT INTO workbench_library_decisions (workspace_id,item_id,version,action,actor)
      VALUES (${workspaceId},${id},${version},${action},${actor}) ON CONFLICT DO NOTHING`;
    if (action === 'publish' && item.published_version !== version) {
      await tx.$executeRaw`UPDATE workbench_library_items SET published_version = ${version}
        WHERE workspace_id = ${workspaceId} AND id = ${id}`;
    }
    return { id, version };
  });
}
