import { reportCells } from './report';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import type { SkillCandidate } from '@/lib/workbench/library/skill-loading/contracts';
import { WorkbenchProblem, recheckWorkbenchActor } from '@/lib/workbench/access';
import { definitionSchema, releaseLabel, type AgentScope } from '@/lib/workbench/agents/contracts';
import { resolveAgentRelease } from '@/lib/workbench/agents/runtime';
import {
  budget, compareCells, pageSize, runSchema, suiteSchema, type Report, type Run,
  type RunInput, type RunSummary, type Snapshot, type Suite, type SuiteDefinition, type SuiteSummary,
} from './contracts';

const missing = () => new WorkbenchProblem(404, '此空间中找不到指定的评测集或运行记录。');
const stale = () => new WorkbenchProblem(409, '评测集已更新，请刷新后重新提交。');
const runFields = Prisma.sql`id, suite_id AS "suiteId", revision, snapshot, created_at AS "createdAt"`;
const suiteFields = Prisma.sql`id, revision, definition`;

export function paginate<T>(rows: T[], offset: number) {
  return { items: rows.slice(0, pageSize), nextOffset: rows.length > pageSize ? offset + pageSize : null };
}
export async function listSuites(workspaceId: string, offset: number) {
  const rows = await prisma.$queryRaw<SuiteSummary[]>`SELECT id, revision, definition->>'name' AS name,
    jsonb_array_length(definition->'cases') AS "caseCount" FROM workbench_evaluation_suites
    WHERE workspace_id = ${workspaceId} ORDER BY updated_at DESC, id LIMIT ${pageSize + 1} OFFSET ${offset}`;
  return paginate(rows, offset);
}
export async function getSuite(workspaceId: string, id: string) {
  const [row] = await prisma.$queryRaw<Suite[]>`SELECT ${suiteFields} FROM workbench_evaluation_suites
    WHERE workspace_id = ${workspaceId} AND id = ${id}`;
  if (!row) throw missing();
  return row;
}
export async function saveSuite(workspaceId: string, data: SuiteDefinition, existing?: { id: string; revision: number }) {
  const definition = suiteSchema.parse(data);
  await resolveAgentRelease(workspaceId, definition.agentId, definition.baselineVersion);
  const json = JSON.stringify(definition);
  if (existing) {
    const [row] = await prisma.$queryRaw<Suite[]>`UPDATE workbench_evaluation_suites SET
      definition = ${json}::jsonb, revision = revision + 1, updated_at = CURRENT_TIMESTAMP
      WHERE workspace_id = ${workspaceId} AND id = ${existing.id} AND revision = ${existing.revision} RETURNING ${suiteFields}`;
    if (!row) { await getSuite(workspaceId, existing.id); throw stale(); }
    return row;
  }
  const [row] = await prisma.$queryRaw<Suite[]>`INSERT INTO workbench_evaluation_suites (workspace_id, id, definition)
    VALUES (${workspaceId}, ${randomUUID()}, ${json}::jsonb) RETURNING ${suiteFields}`;
  return row;
}

export async function enqueueEvaluation(scope: AgentScope, suiteId: string, raw: RunInput) {
  const input = runSchema.parse(raw);
  const { workspaceId, actorId } = scope;
  if (input.skillCandidateId) {
    if (input.candidateVersion !== null) throw new WorkbenchProblem(422, '技能对照使用相同的助手版本。');
    await recheckWorkbenchActor(workspaceId, actorId, 'edit');
  }
  return prisma.$transaction(async tx => {
    // Serialize submissions across this actor's workspaces, including uncertain HTTP retries.
    const users = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM auth_users WHERE id = ${actorId} FOR UPDATE`;
    if (!users.length) throw new WorkbenchProblem(403, '执行账号不可用。');
    const [prior] = await tx.$queryRaw<Run[]>`SELECT ${runFields} FROM workbench_evaluation_runs
      WHERE workspace_id = ${workspaceId} AND actor_id = ${actorId} AND request_key = ${input.requestKey}`;
    if (prior) {
      if (prior.suiteId !== suiteId || prior.revision !== input.revision ||
          prior.snapshot.skillTrial?.id !== input.skillCandidateId ||
          (!input.skillCandidateId && (prior.snapshot.releases[1]?.version ?? null) !== input.candidateVersion)) {
        throw new WorkbenchProblem(409, '此提交编号已用于其他评测配置。');
      }
      return prior;
    }
    const [suite] = await tx.$queryRaw<Suite[]>`SELECT ${suiteFields} FROM workbench_evaluation_suites
      WHERE workspace_id = ${workspaceId} AND id = ${suiteId} FOR SHARE`;
    if (!suite) throw missing();
    if (suite.revision !== input.revision) throw stale();
    const definition = suiteSchema.parse(suite.definition);
    const versions = [definition.baselineVersion];
    if (input.candidateVersion !== null) {
      if (input.candidateVersion === definition.baselineVersion) throw new WorkbenchProblem(422, '比较需要同一智能体的两个不同版本。');
      versions.push(input.candidateVersion);
    }
    const selected = await tx.$queryRaw<{ version: number; definition: unknown }[]>`SELECT version, definition
      FROM workbench_agent_releases WHERE workspace_id = ${workspaceId} AND agent_id = ${definition.agentId}
      AND version IN (${Prisma.join(versions)})`;
    const releases = versions.map(version => {
      const row = selected.find(item => item.version === version);
      if (!row) throw new WorkbenchProblem(404, '此工作空间中找不到所选发布版本。');
      const { name, maxTurns } = definitionSchema.parse(row.definition);
      return { agentId: definition.agentId, version, name, label: releaseLabel(name, version), maxTurns };
    });
    let skillTrial: SkillCandidate | undefined;
    if (input.skillCandidateId) {
      const [candidate] = await tx.$queryRaw<SkillCandidate[]>`SELECT id,skill_id AS "skillId",sha256 AS digest FROM workbench_skill_candidates
        WHERE workspace_id=${workspaceId} AND created_by=${actorId} AND id=${input.skillCandidateId}`;
      if (!candidate) throw missing();
      skillTrial = candidate;
      releases.push({ ...releases[0], label: '候选 ' + candidate.skillId + ' · ' + candidate.digest.slice(0,12) });
    }
    const [active] = await tx.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS count FROM (
      SELECT c.run_id FROM workbench_evaluation_cells c JOIN workbench_evaluation_runs r ON r.id = c.run_id
      WHERE c.state IN ('queued','running') AND r.actor_id = ${actorId}
      GROUP BY c.run_id LIMIT ${budget.activeRuns}
    ) AS active_runs`;
    if (active.count >= budget.activeRuns) throw new WorkbenchProblem(429, '进行中的评测已达上限，请等待已有运行完成。');
    const snapshot: Snapshot = { scorer: 'literal-v1', suite: definition, releases, ...(skillTrial && { skillTrial }),
      maxModelTurns: definition.cases.length * releases.reduce((sum, release) => sum + release.maxTurns, 0) };
    const [run] = await tx.$queryRaw<Run[]>`INSERT INTO workbench_evaluation_runs
      (id, workspace_id, suite_id, revision, actor_id, request_key, snapshot)
      VALUES (${randomUUID()}, ${workspaceId}, ${suiteId}, ${suite.revision}, ${actorId}, ${input.requestKey}, ${JSON.stringify(snapshot)}::jsonb)
      RETURNING ${runFields}`;
    const count = definition.cases.length * releases.length;
    await tx.$executeRaw`INSERT INTO workbench_evaluation_cells (run_id, ordinal)
      SELECT ${run.id}, i FROM generate_series(0, ${count - 1}::integer) AS i`;
    return run;
  });
}

export async function listRuns(workspaceId: string, suiteId: string, offset: number, trialActor?: string) {
  if (trialActor) await recheckWorkbenchActor(workspaceId, trialActor, 'edit');
  const rows = await prisma.$queryRaw<RunSummary[]>`SELECT r.id, r.revision, r.created_at AS "createdAt",
    concat_ws(' / ', r.snapshot->'releases'->0->>'label', r.snapshot->'releases'->1->>'label') AS labels,
    count(*)::int AS total, (count(*) FILTER (WHERE c.state IN ('scored','error')))::int AS finished,
    (count(*) FILTER (WHERE c.state = 'error'))::int AS errors
    FROM (SELECT * FROM workbench_evaluation_runs WHERE workspace_id = ${workspaceId} AND suite_id = ${suiteId}
      AND (snapshot->'skillTrial' IS NULL OR actor_id=${trialActor ?? null}) ORDER BY created_at DESC, id LIMIT ${pageSize + 1} OFFSET ${offset}) r
    JOIN workbench_evaluation_cells c ON c.run_id = r.id GROUP BY r.id, r.revision, r.created_at, labels
    ORDER BY r.created_at DESC, r.id`;
  return paginate(rows, offset);
}

export async function getReport(workspaceId: string, suiteId: string, runId: string, actorId?: string) {
  const [run] = await prisma.$queryRaw<Run[]>`SELECT ${runFields} FROM workbench_evaluation_runs
    WHERE workspace_id = ${workspaceId} AND suite_id = ${suiteId} AND id = ${runId}
      AND (snapshot->'skillTrial' IS NULL OR actor_id=${actorId ?? null})`;
  if (!run) throw missing();
  if (run.snapshot.skillTrial) {
    if (!actorId) throw missing();
    await recheckWorkbenchActor(workspaceId, actorId, 'edit');
  }
  const cells = await reportCells(workspaceId, run.id, actorId);
  const report: Report = { ...run, cells };
  const differences = run.snapshot.releases.length === 2
    ? run.snapshot.suite.cases.map((_, i) => compareCells(cells[2 * i], cells[2 * i + 1])) : [];
  return { ...report, differences };
}
