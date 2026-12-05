import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { searchReleasedDocuments } from '@/lib/workbench/library/document-bindings/store';
import { referencePath } from '@/lib/workbench/library/types';
import { queryTerms } from '@/lib/workbench/library/validation';
import { agentChoice, bindingFields, missing, type AgentKnowledgeScope, type WikiBinding } from './bindings';
import { canManageWiki, requireWikiManager } from './management';
import { boundBranch, wikiBranches } from './catalog';
import { createWikiReader } from './feishu';

type NodeRow = { bindingId: string; token: string; parent: string; title: string; objectType: string };
export type KnowledgeHit = {
  kind: 'library' | 'wiki';
  id: string;
  title: string;
  text: string;
  reference: string;
  location?: string;
  bindingId?: string;
  nodeToken?: string;
  url?: string;
  version?: number;
  objectType?: string;
  contentSha256?: string;
  nextReference?: string;
};

async function activeBindings(scope: AgentKnowledgeScope) {
  const branches = wikiBranches(scope.workspaceId);
  if (!branches.length) return [];
  const rows = await prisma.$queryRaw<WikiBinding[]>`SELECT ${bindingFields} FROM workbench_wiki_bindings
    WHERE workspace_id = ${scope.workspaceId} AND agent_id = ${scope.agentId}`;
  const current = rows.filter((row) =>
    branches.some((branch) => branch.id === row.branchId && branch.revision === row.revision),
  );
  const allowed = new Set<string>();
  for (const actor of new Set(current.map((row) => row.createdBy))) {
    if (await canManageWiki(scope.workspaceId, actor)) allowed.add(actor);
  }
  return current.filter((row) => allowed.has(row.createdBy));
}

export async function visibleWikiBranches(scope: AgentKnowledgeScope) {
  const rows = await activeBindings(scope);
  return rows.map((row) => ({
    id: row.id,
    label: boundBranch(scope.workspaceId, row.branchId, row.revision).label,
  }));
}

const fields = Prisma.sql`n.binding_id AS "bindingId", n.node_token AS token, n.parent_token AS parent,
  n.title, n.object_type AS "objectType"`;

async function sourceBranch(scope: AgentKnowledgeScope, bindingId: string, nodeToken: string) {
  const [row] = await prisma.$queryRaw<WikiBinding[]>`SELECT ${bindingFields} FROM workbench_wiki_bindings b
    WHERE b.workspace_id = ${scope.workspaceId} AND b.agent_id = ${scope.agentId} AND b.id = ${bindingId}
    AND EXISTS (SELECT 1 FROM workbench_wiki_nodes n WHERE n.workspace_id = b.workspace_id
      AND n.binding_id = b.id AND n.node_token = ${nodeToken})`;
  if (!row) throw missing();
  await requireWikiManager(scope.workspaceId, row.createdBy);
  return boundBranch(scope.workspaceId, row.branchId, row.revision);
}

export async function readAgentKnowledgeSource(
  scope: AgentKnowledgeScope,
  bindingId: string,
  nodeToken: string,
) {
  await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'run');
  const branch = await sourceBranch(scope, bindingId, nodeToken);
  const doc = await createWikiReader(branch).read(nodeToken);
  await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'run');
  await sourceBranch(scope, bindingId, nodeToken);
  return doc;
}

export async function directoryForAgent(
  scope: AgentKnowledgeScope,
  bindingId: string,
  parent: string,
  offset: number,
) {
  await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'run');
  if (!(await activeBindings(scope)).some((row) => row.id === bindingId)) throw missing();
  const rows = await prisma.$queryRaw<(NodeRow & { hasChildren: boolean })[]>`SELECT ${fields},
    EXISTS (SELECT 1 FROM workbench_wiki_nodes c WHERE c.workspace_id = n.workspace_id AND c.binding_id = n.binding_id
      AND c.parent_token = n.node_token) AS "hasChildren" FROM workbench_wiki_nodes n
    JOIN workbench_wiki_bindings b ON b.workspace_id = n.workspace_id AND b.id = n.binding_id
    WHERE n.workspace_id = ${scope.workspaceId} AND b.agent_id = ${scope.agentId} AND n.binding_id = ${bindingId}
      AND n.parent_token = ${parent} ORDER BY n.title, n.node_token LIMIT 26 OFFSET ${offset}`;
  return { nodes: rows.slice(0, 25), nextOffset: rows.length > 25 ? offset + 25 : null };
}

const wikiReference = (bindingId: string, nodeToken: string) => 'wiki:' + bindingId + ':' + nodeToken;

/** Bind the caller's actor/workspace/agent outside the model input. A wiki reference re-reads the live source. */
export async function searchAgentKnowledge(
  scope: AgentKnowledgeScope & { releaseVersion?: number | null },
  query: string,
  limit = 5,
): Promise<KnowledgeHit[]> {
  await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'run');
  await agentChoice(scope.workspaceId, scope.agentId);
  const value = query.trim();
  if (!value || value.length > 512 || !Number.isSafeInteger(limit) || limit < 1) return [];
  const size = Math.min(12, limit);
  if (value.startsWith('wiki:')) {
    const parts = /^wiki:([A-Za-z0-9-]{1,64}):([A-Za-z0-9_-]{1,128})(?:@(\d{1,7})\.([0-9a-f]{64}))?$/.exec(
      value,
    );
    if (!parts) return [];
    const [, bindingId, nodeToken, offset, expectedHash] = parts;
    const doc = await readAgentKnowledgeSource(scope, bindingId, nodeToken);
    const hit = {
      kind: 'wiki' as const,
      id: nodeToken,
      title: doc.title,
      reference: value,
      url: doc.url,
      bindingId,
      nodeToken,
      objectType: doc.objectType,
    };
    if (doc.text === null) {
      if (expectedHash) throw new WorkbenchProblem(409, '原文类型已变化，请重新读取来源。');
      return [{ ...hit, text: '' }];
    }
    const content = doc.text;
    const hash = createHash('sha256').update(content).digest('hex');
    const start = Number(offset ?? 0);
    if (expectedHash && (expectedHash !== hash || start >= content.length))
      throw new WorkbenchProblem(409, '原文已变化，请重新读取来源。');
    let end = Math.min(start + 2400, content.length);
    if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1])) end--;
    return [
      {
        ...hit,
        text: content.slice(start, end),
        contentSha256: hash,
        ...(end < content.length && {
          nextReference: wikiReference(bindingId, nodeToken) + '@' + end + '.' + hash,
        }),
      },
    ];
  }

  const local = (await searchReleasedDocuments(scope, value, size)).map((hit) => ({
    kind: 'library' as const,
    ...hit,
    reference: referencePath(scope.workspaceId, hit.id, hit.version),
  }));
  if (/^(?:https?:\/\/[^/]+)?\/workbench\/library\?/.test(value)) return local;
  const terms = queryTerms(value);
  const grants = await activeBindings(scope);
  if (!terms.length || !grants.length) return local;
  const matches = terms.map((term) => Prisma.sql`strpos(lower(n.title), ${term}) > 0`);
  const wiki = await prisma.$queryRaw<NodeRow[]>`SELECT ${fields} FROM workbench_wiki_nodes n
    JOIN workbench_wiki_bindings b ON b.workspace_id = n.workspace_id AND b.id = n.binding_id
    WHERE n.workspace_id = ${scope.workspaceId} AND b.agent_id = ${scope.agentId}
      AND n.binding_id IN (${Prisma.join(grants.map((row) => row.id))}) AND (${Prisma.join(matches, ' OR ')})
    ORDER BY (lower(n.title) = lower(${value})) DESC, n.title, n.binding_id, n.node_token LIMIT ${size}`;
  const hits: KnowledgeHit[] = [];
  for (let i = 0; i < size; i++) {
    if (wiki[i]) {
      const row = wiki[i];
      hits.push({
        kind: 'wiki',
        id: row.token,
        title: row.title,
        text: '',
        reference: wikiReference(row.bindingId, row.token),
        bindingId: row.bindingId,
        nodeToken: row.token,
      });
    }
    if (local[i]) hits.push(local[i]);
  }
  return hits.slice(0, size);
}
