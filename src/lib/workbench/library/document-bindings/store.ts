import { reportSnippet } from '@/lib/workbench/documents/locations';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { parseReference } from '../runtime';
import { SNIPPET_LENGTH } from '../types';
import { boundedSnippet, queryTerms } from '../validation';
import { documentBindingsSchema, type DocumentBinding, type DocumentChoice } from './contracts';

const published = Prisma.sql`FROM workbench_library_items i
  JOIN workbench_library_versions v ON (v.workspace_id,v.item_id)=(i.workspace_id,i.id)
  JOIN workbench_library_decisions p ON (p.workspace_id,p.item_id,p.version)=(v.workspace_id,v.item_id,v.version) AND p.action='publish'`;
const documentKind = Prisma.sql`i.kind IN ('note','document') AND i.id NOT LIKE 'shared-skill-%'`;
function selected(pins: DocumentBinding[]) {
  return Prisma.sql`JOIN jsonb_to_recordset(${JSON.stringify(pins)}::jsonb) AS pin("workspaceId" text,id text,version integer)
    ON (pin."workspaceId",pin.id,pin.version)=(i.workspace_id,i.id,v.version)`;
}

export async function listDocuments(workspaceId: string, offset: number) {
  const rows = await prisma.$queryRaw<
    DocumentChoice[]
  >`SELECT i.workspace_id AS "workspaceId",i.id,i.kind,v.version,v.title
    ${published} WHERE i.workspace_id=${workspaceId} AND ${documentKind}
    ORDER BY v.title,i.id,v.version DESC LIMIT 31 OFFSET ${offset}`;
  return {
    items: rows.slice(0, 30),
    nextOffset: rows.length > 30 ? offset + 30 : null,
  };
}

export async function validateDocuments(
  workspaceId: string,
  pins: DocumentBinding[] | undefined,
  tx: Prisma.TransactionClient = prisma,
) {
  if (!pins?.length) return;
  const [row] = await tx.$queryRaw<
    { count: number }[]
  >`SELECT count(*)::int AS count ${published} ${selected(pins)}
    WHERE i.workspace_id=${workspaceId} AND ${documentKind}`;
  if (row.count !== pins.length) throw new WorkbenchProblem(422, '请选择本工作空间已发布的资料版本。');
}

type Hit = { id: string; title: string; version: number; text: string; location?: string };
export async function searchReleasedDocuments(
  scope: {
    workspaceId: string;
    agentId: string;
    releaseVersion?: number | null;
  },
  value: string,
  limit: number,
): Promise<Hit[]> {
  const { workspaceId, agentId, releaseVersion } = scope;
  if (releaseVersion === null) return [];
  // Preview uses the most recent publication. Actual executions supply the immutable release they are running.
  const [release] = await prisma.$queryRaw<
    { pins: unknown; enabled: boolean }[]
  >`SELECT definition->'documentBindings' AS pins,
    coalesce((definition->'capabilities') ? 'search_library',false) AS enabled FROM workbench_agent_releases
    WHERE workspace_id=${workspaceId} AND agent_id=${agentId}
    ${releaseVersion === undefined ? Prisma.empty : Prisma.sql`AND version=${releaseVersion}`}
    ORDER BY version DESC LIMIT 1`;
  if (!release?.enabled) return [];
  const parsed = documentBindingsSchema.safeParse(release.pins);
  if (!parsed.success || !parsed.data.length || parsed.data.some((p) => p.workspaceId !== workspaceId))
    return [];
  let pins = parsed.data;
  let terms: string[] = [];
  if (/^(?:https?:\/\/[^/]+)?\/workbench\/library\?/.test(value)) {
    const ref = parseReference(value);
    if (ref?.workspaceId !== workspaceId) return [];
    pins = pins.filter((pin) => pin.id === ref.id && pin.version === ref.version);
    if (!pins.length) return [];
  } else {
    terms = queryTerms(value);
    if (!terms.length) return [];
  }
  const words = terms.length ? Prisma.sql`ARRAY[${Prisma.join(terms)}]::text[]` : Prisma.sql`ARRAY[]::text[]`;
  const rows = await prisma.$queryRaw<(Hit & {filename: string | null; reportBody: string | null})[]>`SELECT i.id,v.title,v.version,i.filename,
    CASE WHEN i.filename ~* '\\.(csv|tsv|xlsx|pdf)$' THEN v.body END AS "reportBody",
    substring(v.body FROM greatest(1,coalesce(hit.pos,1)-48) FOR ${SNIPPET_LENGTH}::int) AS text
    ${published} ${selected(pins)}
    CROSS JOIN LATERAL (SELECT sum(CASE WHEN strpos(lower(v.title),term)>0 THEN 4
      WHEN strpos(lower(v.body),term)>0 OR strpos(lower(i.filename),term)>0 THEN 1 ELSE 0 END) AS score,
      min(nullif(strpos(lower(v.body),term),0)) AS pos FROM unnest(${words}) AS term) hit
    WHERE i.workspace_id=${workspaceId} AND ${documentKind}
    ${terms.length ? Prisma.sql`AND hit.score>0` : Prisma.empty}
    ORDER BY hit.score DESC,v.created_at DESC,i.id LIMIT ${limit}`;
  return rows.map(({ filename, reportBody, ...row }) => ({ ...row, text: boundedSnippet(row.text),
    ...(reportBody && reportSnippet(filename, reportBody, terms)),
  }));
}
