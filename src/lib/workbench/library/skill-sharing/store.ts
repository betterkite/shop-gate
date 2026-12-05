import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { recheckWorkbenchActor, WorkbenchProblem, type WorkbenchAccess } from '@/lib/workbench/access';
import { publishedPackage } from './package';

type Scope = Pick<WorkbenchAccess, 'workspaceId' | 'actorId'>;
const missing = () => new WorkbenchProblem(404, '当前工作区没有这份技能分享。');
type Grant = {
  id: string;
  origin: string;
  target: string;
  skillId: string;
  title: string;
  version: number;
  versionLabel: string;
  digest: string;
  sharedBy: string;
  shared: Date;
  revoked: Date | null;
};
const fields = Prisma.sql`s.id, s.origin_workspace AS origin, s.target_workspace AS target,
  s.skill_id AS "skillId", s.title, s.version, s.version_label AS "versionLabel", s.sha256 AS digest,
  s.shared_by AS "sharedBy", s.shared_at AS shared, s.revoked_at AS revoked`;

export async function grantSkill(
  scope: Scope,
  target: string,
  skillId: string,
  version: number,
  expectedDigest: string,
) {
  if (target === scope.workspaceId) throw new WorkbenchProblem(422, '请选择另一个工作区。');
  await recheckWorkbenchActor(target, scope.actorId, 'read');
  const pkg = await publishedPackage(skillId, version, expectedDigest);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`INSERT INTO workbench_skill_packages(sha256, archive, markdown)
      VALUES (${pkg.digest}, ${pkg.archive}, ${pkg.markdown}) ON CONFLICT DO NOTHING`;
    await tx.$executeRaw`INSERT INTO workbench_skill_shares
      (id,origin_workspace,target_workspace,skill_id,version,version_label,title,sha256,shared_by)
      VALUES (${randomUUID()}, ${scope.workspaceId}, ${target}, ${pkg.id}, ${pkg.version}, ${pkg.versionLabel}, ${pkg.title},
        ${pkg.digest}, ${scope.actorId}) ON CONFLICT DO NOTHING`;
    const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM workbench_skill_shares
      WHERE origin_workspace = ${scope.workspaceId} AND target_workspace = ${target} AND skill_id = ${pkg.id}
        AND version = ${pkg.version} AND sha256 = ${pkg.digest} AND revoked_at IS NULL`;
    if (!row) throw new WorkbenchProblem(409, '分享已变更，请重试。');
    return { id: row.id, digest: pkg.digest };
  });
}

export async function revokeSkill(scope: Scope, id: string) {
  const rows = await prisma.$queryRaw<
    { id: string }[]
  >`UPDATE workbench_skill_shares SET revoked_at = now(), revoked_by = ${scope.actorId}
    WHERE id = ${id} AND origin_workspace = ${scope.workspaceId} AND revoked_at IS NULL RETURNING id`;
  if (!rows.length) {
    const existing = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM workbench_skill_shares
      WHERE id = ${id} AND origin_workspace = ${scope.workspaceId} AND revoked_at IS NOT NULL`;
    if (!existing.length) throw missing();
  }
  return { revoked: true };
}

export async function importSkill(scope: Scope, id: string, expectedDigest: string) {
  const [offer] = await prisma.$queryRaw<
    { origin: string; actor: string; prior: string | null; digest: string }[]
  >`SELECT
    s.origin_workspace AS origin, s.shared_by AS actor, s.sha256 AS digest, i.item_id AS prior
    FROM workbench_skill_shares s LEFT JOIN workbench_skill_imports i ON i.workspace_id = s.target_workspace AND i.share_id = s.id
    WHERE s.target_workspace = ${scope.workspaceId} AND s.id = ${id}`;
  if (!offer) throw missing();
  if (expectedDigest !== offer.digest) throw new WorkbenchProblem(409, '请核对并确认指定的技能包摘要。');
  if (offer.prior) return { id: offer.prior, version: 1, digest: offer.digest };
  await recheckWorkbenchActor(offer.origin, offer.actor, 'edit');
  await recheckWorkbenchActor(offer.origin, offer.actor, 'deliver');
  return prisma.$transaction(async (tx) => {
    const [grant] = await tx.$queryRaw<Grant[]>`SELECT ${fields} FROM workbench_skill_shares s
      WHERE s.target_workspace = ${scope.workspaceId} AND s.id = ${id} FOR UPDATE`;
    if (!grant) throw missing();
    const [prior] = await tx.$queryRaw<{ id: string }[]>`SELECT item_id AS id FROM workbench_skill_imports
      WHERE workspace_id = ${scope.workspaceId} AND share_id = ${id}`;
    if (prior) return { id: prior.id, version: 1, digest: grant.digest };
    if (grant.revoked) throw new WorkbenchProblem(409, '来源工作区已撤回分享。');
    const itemId = 'shared-skill-' + randomUUID();
    const filename = grant.skillId.slice(6) + '-' + grant.versionLabel + '-SKILL.md';
    await tx.$executeRaw`INSERT INTO workbench_library_items (workspace_id,id,kind,filename)
      VALUES (${scope.workspaceId},${itemId},'document',${filename})`;
    await tx.$executeRaw`INSERT INTO workbench_library_versions (workspace_id,item_id,version,title,body,author)
      SELECT ${scope.workspaceId},${itemId},1,${grant.title},markdown,${scope.actorId} FROM workbench_skill_packages
      WHERE sha256 = ${grant.digest}`;
    await tx.$executeRaw`INSERT INTO workbench_skill_imports(workspace_id,share_id,item_id,imported_by)
      VALUES (${scope.workspaceId},${id},${itemId},${scope.actorId})`;
    return { id: itemId, version: 1, digest: grant.digest };
  });
}

export async function listSkillShares(
  workspaceId: string,
  direction: 'incoming' | 'outgoing',
  offset: number,
) {
  const where =
    direction === 'incoming'
      ? Prisma.sql`s.target_workspace = ${workspaceId}`
      : Prisma.sql`s.origin_workspace = ${workspaceId}`;
  const rows = await prisma.$queryRaw<(Grant & { importedItem: string | null })[]>`SELECT ${fields},
    i.item_id AS "importedItem" FROM workbench_skill_shares s LEFT JOIN workbench_skill_imports i
      ON i.workspace_id = s.target_workspace AND i.share_id = s.id
    WHERE ${where} ORDER BY s.shared_at DESC, s.id LIMIT 21 OFFSET ${offset}`;
  return {
    items: rows.slice(0, 20).map((row) => ({
      ...row,
      shared: row.shared.toISOString(),
      revoked: row.revoked?.toISOString() ?? null,
      importedItem: direction === 'incoming' ? row.importedItem : null,
    })),
    nextOffset: rows.length > 20 ? offset + 20 : null,
  };
}

export async function importedPackage(workspaceId: string, itemId: string, editing: boolean) {
  const [row] = await prisma.$queryRaw<{ archive: Uint8Array; digest: string; filename: string }[]>`SELECT
    p.archive, p.sha256 AS digest, s.skill_id || '-' || s.version_label || '.tgz' AS filename
    FROM workbench_skill_imports i JOIN workbench_skill_shares s ON s.target_workspace = i.workspace_id AND s.id = i.share_id
    JOIN workbench_skill_packages p ON p.sha256 = s.sha256
    JOIN workbench_library_items item ON item.workspace_id = i.workspace_id AND item.id = i.item_id
    WHERE i.workspace_id = ${workspaceId} AND i.item_id = ${itemId} AND (${editing} OR item.published_version = i.item_version)`;
  if (!row) throw missing();
  return row;
}
