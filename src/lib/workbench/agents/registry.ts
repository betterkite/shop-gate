import { validateDocuments } from '@/lib/workbench/library/document-bindings/store';
import { validateAttachments } from '@/lib/workbench/library/skill-loading/runtime';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import {
  AgentStudioError, definitionSchema, pageSize, releaseLabel,
  type AgentDefinition, type AgentDraft, type AgentRelease, type AgentScope, type ReleaseOption,
} from './contracts';

const draftFields = Prisma.sql`id, draft AS definition, revision, latest_version AS "latestVersion"`;
const releaseFields = Prisma.sql`workspace_id AS "workspaceId", agent_id AS "agentId", version,
  draft_revision AS "draftRevision", definition, published_at AS "publishedAt"`;
const missing = () => new AgentStudioError(404, '此工作空间中找不到该智能体或发布版本。');
const stale = () => new AgentStudioError(409, '草稿已更新，请重新载入后再编辑或发布。');

export async function listAgents(workspaceId: string, offset: number) {
  return prisma.$queryRaw<AgentDraft[]>`SELECT ${draftFields} FROM workbench_agents
    WHERE workspace_id = ${workspaceId} ORDER BY id LIMIT ${pageSize + 1} OFFSET ${offset}`;
}
export async function getDraft(workspaceId: string, id: string) {
  const [row] = await prisma.$queryRaw<AgentDraft[]>`SELECT ${draftFields} FROM workbench_agents
    WHERE workspace_id = ${workspaceId} AND id = ${id}`;
  if (!row) throw missing();
  return row;
}
export async function createAgent(scope: AgentScope, definition: AgentDefinition) {
  definition = definitionSchema.parse(definition);
  await validateDocuments(scope.workspaceId, definition.documentBindings);
  await validateAttachments(scope.workspaceId, definition);
  const [row] = await prisma.$queryRaw<AgentDraft[]>`INSERT INTO workbench_agents
    (workspace_id, id, created_by, draft)
    VALUES (${scope.workspaceId}, ${randomUUID()}, ${scope.actorId}, ${JSON.stringify(definition)}::jsonb)
    RETURNING ${draftFields}`;
  return row;
}
export async function updateAgent(workspaceId: string, id: string, revision: number, definition: AgentDefinition) {
  definition = definitionSchema.parse(definition);
  await validateDocuments(workspaceId, definition.documentBindings);
  await validateAttachments(workspaceId, definition);
  const [row] = await prisma.$queryRaw<AgentDraft[]>`UPDATE workbench_agents SET
    draft = ${JSON.stringify(definition)}::jsonb, revision = revision + 1, updated_at = CURRENT_TIMESTAMP
    WHERE workspace_id = ${workspaceId} AND id = ${id} AND revision = ${revision} RETURNING ${draftFields}`;
  if (!row) { await getDraft(workspaceId, id); throw stale(); }
  return row;
}
export async function publishAgent(scope: AgentScope, id: string, revision: number) {
  return prisma.$transaction(async tx => {
    const [draft] = await tx.$queryRaw<AgentDraft[]>`SELECT ${draftFields} FROM workbench_agents
      WHERE workspace_id = ${scope.workspaceId} AND id = ${id} FOR UPDATE`;
    if (!draft) throw missing();
    const [prior] = await tx.$queryRaw<AgentRelease[]>`SELECT ${releaseFields} FROM workbench_agent_releases
      WHERE workspace_id = ${scope.workspaceId} AND agent_id = ${id} AND draft_revision = ${revision}`;
    if (prior) return prior;
    if (draft.revision !== revision) throw stale();
    const definition = definitionSchema.parse(draft.definition);
    if (definition.readConnections?.length) {
      const { agentReadBindings } = await import('../connections/store');
      const active = await agentReadBindings(scope.workspaceId);
      if (definition.readConnections.some(id=>!active.some(row=>row.id===id)))
        throw new AgentStudioError(422,'请移除未授权或已停用的经营数据源，再发布此版本。');
    }
    await validateDocuments(scope.workspaceId, definition.documentBindings, tx);
    await validateAttachments(scope.workspaceId, definition);
    const version = draft.latestVersion + 1;
    const [release] = await tx.$queryRaw<AgentRelease[]>`INSERT INTO workbench_agent_releases
      (workspace_id, agent_id, version, draft_revision, definition, published_by)
      VALUES (${scope.workspaceId}, ${id}, ${version}, ${revision}, ${JSON.stringify(draft.definition)}::jsonb, ${scope.actorId})
      RETURNING ${releaseFields}`;
    await tx.$executeRaw`UPDATE workbench_agents SET latest_version = ${version}
      WHERE workspace_id = ${scope.workspaceId} AND id = ${id}`;
    return release;
  });
}
export async function resolveAgentRelease(workspaceId: string, agentId: string, version: number): Promise<AgentRelease> {
  const [row] = await prisma.$queryRaw<AgentRelease[]>`SELECT ${releaseFields} FROM workbench_agent_releases
    WHERE workspace_id = ${workspaceId} AND agent_id = ${agentId} AND version = ${version}`;
  if (!row) throw missing();
  return { ...row, definition: definitionSchema.parse(row.definition) };
}
export async function listAgentReleases(workspaceId: string, agentId: string | undefined, offset: number, take: number = pageSize): Promise<ReleaseOption[]> {
  const rows = await prisma.$queryRaw<Omit<ReleaseOption, 'label'>[]>`SELECT agent_id AS "agentId", version, definition->>'name' AS name
    FROM workbench_agent_releases WHERE workspace_id = ${workspaceId}
    ${agentId ? Prisma.sql`AND agent_id = ${agentId}` : Prisma.empty}
    ORDER BY agent_id, version DESC LIMIT ${take} OFFSET ${offset}`;
  return rows.map(row => ({ ...row, label: releaseLabel(row.name, row.version) }));
}
