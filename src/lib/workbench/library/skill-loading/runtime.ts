import { prisma } from '@/lib/db/client';
import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { getLibraryDetail } from '../runtime';
import { LibraryError } from '../validation';
import { importedPackage } from '../skill-sharing/store';
import { publishedPackage } from '../skill-sharing/package';
import { validateModelPins } from '@/lib/workbench/model-connections/runtime';
import type { ModelPin } from '@/lib/workbench/model-connections/contracts';
import { inspectArchive } from './archive';
import { skillPinsSchema, type LoadedSkill, type SkillPin, type SkillTrialContext } from './contracts';

type SkillContent = { skillId: string; digest: string; instructions: string };

const productImageId = 'commerce-product-images';
// Existing releases with the image capability use this immutable package, independent of the latest catalog version.
const productImagePin: SkillPin = {
  id: 'skill-commerce-product-images',
  version: 1_000_000,
  digest: 'c5a877c1fd20f099bda016a52bfd93298970d3aca899c581e4b22d83a5ee7f80',
};

const invalid = () => new WorkbenchProblem(409, '选定技能版本无权使用、尚未发布或摘要已改变。');
async function selected(workspaceId: string, pin: SkillPin) {
  let item;
  try {
    item = await getLibraryDetail(workspaceId, pin.id, false, pin.version);
  } catch (err) {
    if (err instanceof LibraryError && err.status === 404) throw invalid();
    throw err;
  }
  if (item.kind !== 'skill' || item.status !== 'published' || item.packageSha256 !== pin.digest)
    throw invalid();
  const pkg = pin.id.startsWith('shared-skill-')
    ? await importedPackage(workspaceId, pin.id, false)
    : await publishedPackage(pin.id, pin.version, pin.digest);
  const entry = await inspectArchive(pkg.archive);
  if (entry.digest !== pin.digest) throw invalid();
  return {
    id: item.id,
    version: item.version,
    versionLabel: item.versionLabel,
    skillId: entry.skillId,
    digest: entry.digest,
    instructions: entry.instructions,
  };
}

async function selectedSkills(workspaceId: string, pins: SkillPin[]) {
  const entries = await Promise.all(skillPinsSchema.parse(pins).map((pin) => selected(workspaceId, pin)));
  if (new Set(entries.map((item) => item.skillId)).size !== entries.length)
    throw new WorkbenchProblem(422, '同一技能只能装载一个版本。');
  return entries;
}

export async function validateAttachments(
  workspaceId: string,
  definition: {
    skills?: SkillPin[];
    modelConnections?: ModelPin[];
    model: string;
    stages?: {
      planning?: { model: string; fallback?: string };
      execution?: { fallback?: string };
      acceptance?: { model: string; fallback?: string };
    };
  },
) {
  if (definition.skills?.length) await selectedSkills(workspaceId, definition.skills);
  if (definition.modelConnections?.length) {
    const routes = [
      definition.model,
      definition.stages?.execution?.fallback,
      definition.stages?.planning?.model,
      definition.stages?.planning?.fallback,
      definition.stages?.acceptance?.model,
      definition.stages?.acceptance?.fallback,
    ];
    if (definition.modelConnections.some((pin) => !routes.includes(pin.model)))
      throw new WorkbenchProblem(422, '模型连接必须对应本次配置的阶段模型。');
    await validateModelPins(workspaceId, definition.modelConnections);
  }
}

function formatInstructions(entries: SkillContent[]) {
  return entries
    .map((item) => 'Skill ' + item.skillId + ' · SHA-256 ' + item.digest + '\n' + item.instructions)
    .join('\n\n');
}

export async function loadPublishedSkills(
  scope: { workspaceId: string; actorId: string },
  pins: SkillPin[] = [],
  productImages = false,
): Promise<{ instructions: string; skills: LoadedSkill[] }> {
  if (!pins.length && !productImages) return { instructions: '', skills: [] };
  await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'run');
  const selectedPins = pins.filter((pin) => pin.id !== productImagePin.id);
  const entries = (await selectedSkills(scope.workspaceId, selectedPins)).filter(
    (entry) => entry.skillId !== productImageId,
  );
  if (productImages) entries.push(await selected(scope.workspaceId, productImagePin));
  return {
    instructions: formatInstructions(entries),
    skills: entries.map(({ id, version, versionLabel, skillId, digest }) => ({
      id, version, versionLabel, skillId, digest,
    })),
  };
}

export async function loadSkillInstructions(
  scope: { workspaceId: string; actorId: string; operationId?: string; agentId?: string; version?: number },
  pins?: SkillPin[],
  trial?: SkillTrialContext,
): Promise<string> {
  if (!pins?.length && !trial) return '';
  await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'run');
  const entries: SkillContent[] = (await selectedSkills(scope.workspaceId, pins ?? [])).filter(
    (entry) => entry.skillId !== productImageId,
  );
  if (trial) {
    await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'edit');
    if (
      scope.operationId !== `evaluation:${trial.runId}:${trial.ordinal}` ||
      !scope.agentId ||
      !scope.version
    )
      throw new WorkbenchProblem(403, '评测执行标识无效。');
    const [row] = await prisma.$queryRaw<
      { skillId: string; digest: string; instructions: string | null }[]
    >`SELECT s.skill_id AS "skillId", s.sha256 AS digest,CASE WHEN c.ordinal%2=1 THEN s.instructions END AS instructions
      FROM workbench_evaluation_runs r JOIN workbench_evaluation_cells c ON c.run_id=r.id
      JOIN workbench_skill_candidates s ON s.workspace_id=r.workspace_id AND s.created_by=r.actor_id AND s.id=(r.snapshot->'skillTrial'->>'id')
        AND s.sha256=(r.snapshot->'skillTrial'->>'digest')
      WHERE r.workspace_id=${scope.workspaceId} AND r.actor_id=${scope.actorId} AND r.id=${trial.runId} AND c.ordinal=${trial.ordinal}
        AND (r.snapshot->'releases'->1->>'agentId')=${scope.agentId} AND (r.snapshot->'releases'->1->>'version')=${String(scope.version)}
        AND c.state='running' AND c.available_at>clock_timestamp()`;
    if (!row) throw new WorkbenchProblem(403, '当前评测执行没有候选包权限。');
    if (trial.ordinal % 2 === 1 && row.skillId !== productImageId) {
      if (!row.instructions) throw new WorkbenchProblem(409, '候选说明不可用。');
      const candidate = { skillId: row.skillId, digest: row.digest, instructions: row.instructions };
      const index = entries.findIndex((item) => item.skillId === row.skillId);
      if (index < 0) entries.push(candidate);
      else entries[index] = candidate;
    }
  }
  return formatInstructions(entries);
}
