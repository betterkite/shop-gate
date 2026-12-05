import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { PrismaPermissionPolicyRepository } from '@/lib/auth/action';
import { isPlatformAdmin, type ProjectRole } from '@/lib/auth/authorization';
import { evaluatePermission } from '@/lib/auth/permissions';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { allowed } from '@/lib/workbench/projects/access';
import { selectedRevision } from '@/lib/workbench/projects/results';
import type { Scope } from '../contracts';
import type { PinKey, Pinned, PinKeyWithTitle } from './contracts';

const published = Prisma.sql`FROM workbench_library_versions v JOIN workbench_library_decisions d
  ON (d.workspace_id,d.item_id,d.version)=(v.workspace_id,v.item_id,v.version) AND d.action='publish'
  JOIN workbench_library_decisions r ON (r.workspace_id,r.item_id,r.version)=(v.workspace_id,v.item_id,v.version) AND r.action='review'`;
export const missing = () => new WorkbenchProblem(404, '找不到交接或所选成果，或权限已变化。');

export async function memberRole(s: Scope): Promise<ProjectRole> {
  if (s.workspaceId.startsWith('account:')) throw missing();
  const row = await prisma.project.findUnique({
    where: { id: s.workspaceId },
    select: { ownerId: true, memberships: { where: { userId: s.actorId }, select: { role: true }, take: 1 } },
  });
  const role = row?.ownerId === s.actorId ? 'owner' : row?.memberships[0]?.role;
  if (role !== 'owner' && role !== 'editor' && role !== 'viewer') throw missing();
  return role;
}
async function assertSourceAccess(s: Scope) {
  const role = await memberRole(s);
  const user = await prisma.authUser.findUniqueOrThrow({ where: { id: s.actorId }, select: { role: true } });
  if (isPlatformAdmin(user)) return;
  const policy = await new PrismaPermissionPolicyRepository().resolvePolicy({
    userId: s.actorId,
    projectId: s.workspaceId,
  });
  if (
    !evaluatePermission({
      action: 'project.source.read',
      policy,
      actor: { id: s.actorId, platformRole: 'member' },
      project: { id: s.workspaceId, role },
    }).allowed
  )
    throw missing();
}
export async function pinChoices(headers: Headers, s: Scope, offset = 0): Promise<PinKeyWithTitle[]> {
  const rows = await prisma.$queryRaw<
    PinKeyWithTitle[]
  >`SELECT 'library'::text AS kind,v.item_id AS id,v.version,v.title
    ${published} WHERE v.workspace_id=${s.workspaceId} ORDER BY d.created_at DESC,v.item_id,v.version DESC LIMIT 20 OFFSET ${offset}`;
  if (!(await allowed(headers, 'project.source.read', s.workspaceId))) return rows;
  const revisions = await prisma.agentMission.findMany({
    where: {
      projectId: s.workspaceId,
      status: 'completed',
      request: { status: 'completed', projectId: s.workspaceId },
      acceptedReceipt: { receiptType: 'acceptance', verdict: 'accepted' },
    },
    select: { acceptedReceiptId: true, candidateVersion: true },
    orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
    skip: offset,
    take: 20,
  });
  return [
    ...rows,
    ...revisions.flatMap((r) =>
      r.acceptedReceiptId
        ? [
            {
              kind: 'project' as const,
              id: r.acceptedReceiptId,
              version: r.candidateVersion,
              title: '已验收项目成果 · ' + r.acceptedReceiptId.slice(0, 8),
            },
          ]
        : [],
    ),
  ];
}
export async function resolvePins(
  headers: Headers,
  actor: Scope,
  counterpart: string,
  keys: PinKey[],
): Promise<Pinned[]> {
  const pins: Pinned[] = [];
  for (const key of keys) {
    if (key.kind === 'library') {
      const [row] = await prisma.$queryRaw<
        { title: string; digest: string }[]
      >`SELECT v.title,encode(sha256(convert_to(v.body,'UTF8')),'hex') AS digest
        ${published} WHERE v.workspace_id=${actor.workspaceId} AND v.item_id=${key.id} AND v.version=${key.version}`;
      if (!row) throw missing();
      pins.push({ ...key, ...row });
    } else {
      await assertSourceAccess({ ...actor, actorId: counterpart });
      const { rev } = await selectedRevision(headers, actor.workspaceId, actor.workspaceId, key.id);
      if (rev.version !== key.version) throw missing();
      pins.push({ ...key, title: '已验收项目成果 · ' + key.id.slice(0, 8), digest: rev.hash });
    }
  }
  return pins;
}
