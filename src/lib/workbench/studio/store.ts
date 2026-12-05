import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { z } from 'zod';
import { prisma } from '@/lib/db/client';
import { requireWorkbenchAccess, WorkbenchProblem } from '../access';
import {
  bundleSchema,
  type Bundle,
  type command,
  type Draft,
  type Scope,
  type Source,
  type Snapshot,
  type VersionInfo,
} from './contracts';
import { loadSource, sourceAccess } from './import';

type Tx = Prisma.TransactionClient;
type Command = z.infer<typeof command>;
export const missing = () => new WorkbenchProblem(404, '应用或版本不可用，请检查链接与工作空间。');
const conflict = () => new WorkbenchProblem(409, '应用状态已变化。请保留当前编辑，重新打开后核对版本。');
const pageSize = 20;
const owner = (s: Scope, id: string) =>
  Prisma.sql`workspace_id=${s.workspaceId} AND id=${id} AND owner_id=${s.actorId}`;
const docColumns = Prisma.sql`v.title,v.version,v.bundle,v.created_at AS "createdAt",v.restored_from AS "restoredFrom",coalesce(v.source,a.source) AS source`;
const activeShare = Prisma.sql`LEFT JOIN workbench_studio_shares p ON p.workspace_id=a.workspace_id AND p.app_id=a.id AND p.revoked_at IS NULL`;
const versions = Prisma.sql`JOIN workbench_studio_versions v ON v.workspace_id=a.workspace_id AND v.app_id=a.id`;

async function draft(db: Tx, s: Scope, id: string) {
  const [row] = await db.$queryRaw<
    Draft[]
  >`SELECT a.id,a.head,v.title,a.project_id AS "projectId",coalesce(v.source,a.source) AS source,p.id AS share,p.version AS published
    FROM workbench_studio_apps a ${versions} AND v.version=a.head ${activeShare}
    WHERE a.workspace_id=${s.workspaceId} AND a.owner_id=${s.actorId} AND a.id=${id}`;
  if (!row) throw missing();
  return row;
}
async function authorizeSource(h: Headers, s: Scope, row: Pick<Draft, 'source' | 'projectId'>) {
  if (row.projectId) await sourceAccess(h, s.workspaceId, row.projectId, row.source.kind !== 'template');
}
async function snapshot(db: Tx, s: Scope, id: string, version: number) {
  const [row] = await db.$queryRaw<
    Snapshot[]
  >`SELECT ${docColumns} FROM workbench_studio_versions v JOIN workbench_studio_apps a ON a.workspace_id=v.workspace_id AND a.id=v.app_id
    WHERE v.workspace_id=${s.workspaceId} AND v.app_id=${id} AND v.version=${version}`;
  if (!row) throw missing();
  return { ...row, bundle: bundleSchema.parse(row.bundle) };
}

export async function directory(s: Scope, offset: number) {
  const rows = await prisma.$queryRaw<
    { id: string; title: string; version: number; share: string | null; mine: boolean }[]
  >`
    SELECT a.id,v.title,v.version,p.id AS share,a.owner_id=${s.actorId} AS mine
    FROM workbench_studio_apps a ${activeShare} ${versions}
      AND v.version=CASE WHEN a.owner_id=${s.actorId} THEN a.head ELSE p.version END
    WHERE a.workspace_id=${s.workspaceId} AND (a.owner_id=${s.actorId} OR p.id IS NOT NULL)
    ORDER BY CASE WHEN a.owner_id=${s.actorId} THEN a.updated_at ELSE p.published_at END DESC,a.id LIMIT ${pageSize + 1} OFFSET ${offset}`;
  return { rows: rows.slice(0, pageSize), more: rows.length > pageSize };
}
export async function readDraft(h: Headers, s: Scope, id: string, version?: number, offset = 0) {
  const data = await prisma.$transaction(
    async (tx) => {
      const app = await draft(tx, s, id);
      const selected = await snapshot(tx, s, id, version ?? app.head);
      const rows = await tx.$queryRaw<
        VersionInfo[]
      >`SELECT version,title,created_at AS "createdAt",restored_from AS "restoredFrom"
      FROM workbench_studio_versions WHERE workspace_id=${s.workspaceId} AND app_id=${id}
      ORDER BY version DESC LIMIT ${pageSize + 1} OFFSET ${offset}`;
      return { app, selected, history: rows.slice(0, pageSize), more: rows.length > pageSize };
    },
    { isolationLevel: 'RepeatableRead' },
  );
  await authorizeSource(h, s, { projectId: data.app.projectId, source: data.selected.source });
  return data;
}
export async function readShared(h: Headers, s: Scope, share: string) {
  if (s.workspaceId.startsWith('account:')) throw missing();
  const [row] = await prisma.$queryRaw<
    (Snapshot & Pick<Draft, 'projectId' | 'source'>)[]
  >`SELECT ${docColumns},a.project_id AS "projectId"
    FROM workbench_studio_shares p JOIN workbench_studio_apps a ON a.workspace_id=p.workspace_id AND a.id=p.app_id
    ${versions} AND v.version=p.version WHERE p.workspace_id=${s.workspaceId} AND p.id=${share} AND p.revoked_at IS NULL`;
  if (!row) throw missing();
  await authorizeSource(h, s, row);
  return { title: row.title, version: row.version, bundle: bundleSchema.parse(row.bundle) };
}

/** Call after locking the draft. A concurrent build may have saved a detached result. */
export async function nextVersion(tx: Tx, s: Scope, id: string) {
  const [row] = await tx.$queryRaw<{ next: number }[]>`SELECT MAX(version)+1 AS next
    FROM workbench_studio_versions WHERE workspace_id=${s.workspaceId} AND app_id=${id}`;
  return row.next;
}

export async function insertVersion(
  tx: Tx,
  s: Scope,
  id: string,
  v: number,
  title: string,
  bundle: Bundle,
  restoredFrom: number | null,
  source: Source,
) {
  await tx.$executeRaw`INSERT INTO workbench_studio_versions(workspace_id,app_id,version,title,bundle,restored_from,source)
    VALUES (${s.workspaceId},${id},${v},${title},${JSON.stringify(bundle)}::jsonb,${restoredFrom}::int,${JSON.stringify(source)}::jsonb)`;
}
async function existingCreation(tx: Tx, s: Scope, c: Extract<Command, { action: 'create' }>) {
  const [row] = await tx.$queryRaw<
    { same: boolean }[]
  >`SELECT (a.owner_id=${s.actorId} AND a.source=${JSON.stringify(c.source)}::jsonb AND v.title=${c.title}) AS same
    FROM workbench_studio_apps a ${versions} AND v.version=1 WHERE a.workspace_id=${s.workspaceId} AND a.id=${c.id}`;
  if (row && !row.same) throw conflict();
  return Boolean(row);
}
export async function mutate(h: Headers, s: Scope, c: Command) {
  if (c.action === 'create') {
    if (await existingCreation(prisma, s, c)) return { id: c.id, version: 1 };
    const { projectId, bundle } = await loadSource(h, s, c.source);
    return prisma.$transaction(async (tx) => {
      const created =
        await tx.$executeRaw`INSERT INTO workbench_studio_apps(workspace_id,id,owner_id,project_id,source)
        VALUES (${s.workspaceId},${c.id},${s.actorId},${projectId},${JSON.stringify(c.source)}::jsonb)
        ON CONFLICT (workspace_id,id) DO NOTHING`;
      if (!created) {
        if (await existingCreation(tx, s, c)) return { id: c.id, version: 1 };
        throw conflict();
      }
      await insertVersion(tx, s, c.id, 1, c.title, bundle, null, c.source);
      return { id: c.id, version: 1 };
    });
  }
  const current = await draft(prisma, s, c.id);

  if (c.action === 'link' || c.action === 'create-project') {
    let projectId: string;
    if (c.action === 'create-project') {
      const { executionProject } = await import('./execution-project');
      projectId = await executionProject(h, s, current, c.requestId);
      await requireWorkbenchAccess(h, s.workspaceId, 'edit');
    } else {
      projectId = c.project_id;
    }
    await sourceAccess(h, s.workspaceId, projectId, false);
    if (current.projectId && current.projectId !== projectId) throw conflict();
    const changed = await prisma.$executeRaw`UPDATE workbench_studio_apps SET project_id=${projectId}
      WHERE ${owner(s, c.id)} AND (project_id IS NULL OR project_id=${projectId})`;
    if (!changed) throw conflict();
    return { id: c.id, projectId };
  }
  // Read project artifacts outside the transaction. The head comparison under
  // lock binds the prepared files to exactly the version the creator saw.
  const selected =
    c.action === 'publish' || c.action === 'restore' ? await snapshot(prisma, s, c.id, c.version) : null;
  if (c.action !== 'revoke')
    await authorizeSource(h, s, { projectId: current.projectId, source: selected?.source ?? current.source });
  if (c.action === 'import' && current.projectId && current.projectId !== c.source.project_id)
    throw new WorkbenchProblem(422, '请选择此应用关联项目中的成果。');
  const imported = c.action === 'import' ? await loadSource(h, s, c.source) : null;
  return prisma.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<
      { head: number; projectId: string | null }[]
    >`SELECT head, project_id AS "projectId"
      FROM workbench_studio_apps WHERE ${owner(s, c.id)} FOR UPDATE`;
    if (!locked) throw missing();
    if (locked.projectId !== current.projectId) throw conflict();
    if (c.action === 'save' || c.action === 'restore' || c.action === 'import') {
      if (locked.head !== c.base || locked.head !== current.head) throw conflict();
      const next = await nextVersion(tx, s, c.id);
      const value =
        c.action === 'save'
          ? { title: c.title, bundle: c.bundle, source: current.source }
          : c.action === 'restore'
            ? selected!
            : { title: current.title, bundle: imported!.bundle, source: c.source };
      await insertVersion(
        tx,
        s,
        c.id,
        next,
        value.title,
        value.bundle,
        c.action === 'restore' ? c.version : null,
        value.source,
      );
      await tx.$executeRaw`UPDATE workbench_studio_apps SET head=${next},updated_at=CURRENT_TIMESTAMP,
        project_id=coalesce(project_id,${imported?.projectId ?? null}) WHERE ${owner(s, c.id)}`;
      return { id: c.id, version: next };
    }
    if (s.workspaceId.startsWith('account:'))
      throw new WorkbenchProblem(422, '请在项目工作空间内共享固定版本。');
    const { share, published } = await draft(tx, s, c.id);
    if (c.action === 'revoke') {
      if (share !== c.share) throw conflict();
    } else {
      if (share !== c.previous) throw conflict();
      if (published === c.version) return { id: c.id, share, version: published };
    }
    if (share)
      await tx.$executeRaw`UPDATE workbench_studio_shares SET revoked_at=CURRENT_TIMESTAMP
      WHERE workspace_id=${s.workspaceId} AND app_id=${c.id} AND id=${share} AND revoked_at IS NULL`;
    if (c.action === 'revoke') return { id: c.id, share: null };
    const newId = randomUUID();
    await tx.$executeRaw`INSERT INTO workbench_studio_shares(workspace_id,app_id,id,version)
      VALUES (${s.workspaceId},${c.id},${newId},${c.version})`;
    return { id: c.id, share: newId, version: c.version };
  });
}
