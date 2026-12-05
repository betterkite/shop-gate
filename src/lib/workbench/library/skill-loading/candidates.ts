import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db/client';
import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { inspectArchive } from './archive';
import type { SkillCandidate } from './contracts';

type Scope = { workspaceId: string; actorId: string };
export async function registerCandidate(scope: Scope, archive: Uint8Array) {
  await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'edit');
  const candidate = await inspectArchive(archive);
  const id = randomUUID();
  await prisma.$executeRaw`INSERT INTO workbench_skill_candidates (workspace_id,id,skill_id,sha256,instructions,created_by)
    VALUES (${scope.workspaceId},${id},${candidate.skillId},${candidate.digest},${candidate.instructions},${scope.actorId})
    ON CONFLICT DO NOTHING`;
  const [row] = await prisma.$queryRaw<
    SkillCandidate[]
  >`SELECT id, skill_id AS "skillId",sha256 AS digest FROM workbench_skill_candidates
    WHERE workspace_id=${scope.workspaceId} AND created_by=${scope.actorId} AND sha256=${candidate.digest}`;
  if (!row) throw new WorkbenchProblem(409, '请重新提交候选包。');
  return row;
}
export async function listCandidates(scope: Scope, offset: number) {
  await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'edit');
  const rows = await prisma.$queryRaw<
    SkillCandidate[]
  >`SELECT id,skill_id AS "skillId",sha256 AS digest FROM workbench_skill_candidates
    WHERE workspace_id=${scope.workspaceId} AND created_by=${scope.actorId} ORDER BY created_at DESC,id LIMIT 21 OFFSET ${offset}`;
  return { items: rows.slice(0, 20), nextOffset: rows.length > 20 ? offset + 20 : null };
}
