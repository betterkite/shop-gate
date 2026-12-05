import { Prisma } from '@prisma/client';
import type { z } from 'zod';
import { prisma } from '@/lib/db/client';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { referencePath } from '@/lib/workbench/library/types';
import { allowed, projectAccess, unavailable } from './access';
import type { snapshotCommand } from './contracts';

type Command = z.infer<typeof snapshotCommand>;
type Published = { item_id: string; version: number; title: string; published_at: Date };
export type Handoff = Published & {
  id: string;
  creator_id: string;
  recipient_id: string;
  created_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  expired: boolean;
  body_sha256: string;
};
const source = Prisma.sql`FROM workbench_library_items i JOIN workbench_library_versions v
  ON (v.workspace_id,v.item_id) = (i.workspace_id,i.id)
  JOIN workbench_library_decisions p ON (p.workspace_id,p.item_id,p.version) = (v.workspace_id,v.item_id,v.version)
    AND p.action='publish'
  JOIN workbench_library_decisions review ON (review.workspace_id,review.item_id,review.version) = (v.workspace_id,v.item_id,v.version)
    AND review.action='review'`;
const columns = Prisma.sql`v.item_id, v.version, v.title, p.created_at AS published_at`;
const view = Prisma.sql`SELECT ${columns}, h.id,h.creator_id,h.recipient_id,h.created_at,h.expires_at,h.revoked_at,
  (h.expires_at <= CURRENT_TIMESTAMP) AS expired,h.body_sha256 ${source} JOIN workbench_project_snapshots h
  ON (h.project_id,h.item_id,h.version)=(v.workspace_id,v.item_id,v.version)
  AND h.body_sha256=encode(sha256(convert_to(v.body,'UTF8')),'hex')`;
async function team(headers: Headers, workspace: string, project: string, mode: 'read' | 'deliver') {
  if (workspace !== project || workspace.startsWith('account:')) throw unavailable();
  return (await projectAccess(headers, workspace, project, mode)).access;
}
export async function handoffDirectory(headers: Headers, workspace: string, project: string, page: number) {
  const a = await team(headers, workspace, project, 'read');
  let canShare = true;
  try {
    await requireWorkbenchAccess(headers, workspace, 'deliver');
  } catch (err) {
    if (!(err instanceof WorkbenchProblem && err.status === 403)) throw err;
    canShare = false;
  }
  const offset = (page - 1) * 20;
  const canListMembers = canShare && (await allowed(headers, 'project.members.manage', project));
  const [docs, shares, members] = await Promise.all([
    prisma.$queryRaw<Published[]>`SELECT ${columns} ${source} WHERE i.workspace_id=${project} AND i.kind='document'
      AND v.version=i.published_version ORDER BY p.created_at DESC,i.id LIMIT 21 OFFSET ${offset}`,
    prisma.$queryRaw<
      Handoff[]
    >`${view} WHERE h.project_id=${project} AND i.kind='document' AND (h.creator_id=${a.actorId}
      OR (h.recipient_id=${a.actorId} AND h.revoked_at IS NULL AND h.expires_at>CURRENT_TIMESTAMP))
      ORDER BY h.created_at DESC,h.id LIMIT 21 OFFSET ${offset}`,
    canListMembers
      ? prisma.authUser.findMany({
          where: {
            id: { not: a.actorId },
            OR: [
              { ownedProjects: { some: { id: project } } },
              {
                projectMemberships: { some: { projectId: project, role: { in: ['owner', 'editor', 'viewer'] } } },
              },
            ],
          },
          select: { id: true, name: true },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          take: 100,
        })
      : [],
  ]);
  return {
    members,
    docs: docs.slice(0, 20),
    shares: shares.slice(0, 20),
    more: docs.length > 20 || shares.length > 20,
    canShare,
    actorId: a.actorId,
  };
}
export async function readHandoff(headers: Headers, workspace: string, project: string, id: string) {
  const a = await team(headers, workspace, project, 'read');
  const [row] = await prisma.$queryRaw<
    Handoff[]
  >`${view} WHERE h.project_id=${project} AND i.kind='document' AND h.id=${id}
    AND (h.recipient_id=${a.actorId} OR h.creator_id=${a.actorId}) AND h.revoked_at IS NULL AND h.expires_at>CURRENT_TIMESTAMP`;
  if (!row) throw unavailable();
  return { ...row, href: referencePath(project, row.item_id, row.version) };
}
export async function changeHandoff(headers: Headers, workspace: string, project: string, c: Command) {
  const a = await team(headers, workspace, project, 'deliver');
  if (c.action === 'revoke') {
    const changed =
      await prisma.$executeRaw`UPDATE workbench_project_snapshots SET revoked_at=coalesce(revoked_at,CURRENT_TIMESTAMP)
      WHERE project_id=${project} AND id=${c.id} AND creator_id=${a.actorId}`;
    if (!changed) throw unavailable();
    return { id: c.id };
  }
  if (c.recipient === a.actorId) throw new WorkbenchProblem(422, '请选择项目内的另一位成员。');
  // Pin only immutable, reviewed and published project document versions. No
  // access token, workspace file, conversation, preview URL or body is copied.
  const [row] = await prisma.$queryRaw<{ id: string }[]>`INSERT INTO workbench_project_snapshots AS old
    (project_id,id,creator_id,recipient_id,item_id,version,body_sha256,expires_at)
    SELECT i.workspace_id,${c.id},${a.actorId},u.id,i.id,v.version,encode(sha256(convert_to(v.body,'UTF8')),'hex'),
      CURRENT_TIMESTAMP + (${c.days}::int * interval '24 hours') ${source}
    JOIN projects proj ON proj.id=i.workspace_id JOIN auth_users u ON u.id=${c.recipient}
      AND (proj.owner_id=u.id OR EXISTS (SELECT 1 FROM project_memberships m WHERE m.project_id=proj.id AND m.user_id=u.id
        AND m.role IN ('viewer','editor','owner')))
    WHERE i.workspace_id=${project} AND i.kind='document' AND i.id=${c.item_id} AND v.version=${c.version}
      AND i.published_version=v.version
    ON CONFLICT (project_id,id) DO UPDATE SET id=old.id WHERE old.creator_id=excluded.creator_id
      AND old.recipient_id=excluded.recipient_id AND old.item_id=excluded.item_id AND old.version=excluded.version
      AND old.expires_at-old.created_at=excluded.expires_at-excluded.created_at AND old.revoked_at IS NULL
      AND old.expires_at>CURRENT_TIMESTAMP RETURNING id`;
  if (!row) throw unavailable();
  return row;
}
