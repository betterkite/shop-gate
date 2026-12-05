import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { requireWikiManager } from './management';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { boundBranch } from './catalog';
import { bindingFields, missing, type AgentKnowledgeScope, type WikiBinding } from './bindings';
import { createWikiReader, type WikiNode } from './feishu';

interface Target {
  workspaceId: string;
  agentId: string;
  bindingId: string;
}
type Parent = { token: string; pages: string[] };
type Claim = WikiBinding & { lease: string; parent?: Parent; lastError: string | null };
type ScanPage = { nodes: WikiNode[]; next: string | null };

async function claim(target?: Target): Promise<Claim | null> {
  const lease = randomUUID();
  const condition = target
    ? Prisma.sql`workspace_id = ${target.workspaceId} AND agent_id = ${target.agentId} AND id = ${target.bindingId}`
    : Prisma.sql`next_check_at <= now()`;
  return prisma.$transaction(async (tx) => {
    const [binding] = await tx.$queryRaw<(WikiBinding & { lastError: string | null })[]>`
      SELECT ${bindingFields}, last_error AS "lastError" FROM workbench_wiki_bindings WHERE ${condition}
        AND (lease_until IS NULL OR lease_until <= now())
      ORDER BY next_check_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if (!binding) return null;
    await tx.$executeRaw`UPDATE workbench_wiki_bindings SET lease_id = ${lease}, lease_until = now() + interval '60 seconds'
      WHERE workspace_id = ${binding.workspaceId} AND id = ${binding.id}`;
    const [parent] = await tx.$queryRaw<
      Parent[]
    >`SELECT node_token AS token, page_tokens AS pages FROM workbench_wiki_scan
      WHERE workspace_id = ${binding.workspaceId} AND binding_id = ${binding.id} AND pending
      ORDER BY node_token LIMIT 1`;
    return { ...binding, lease, parent };
  });
}

async function ownsLease(tx: Prisma.TransactionClient, job: Claim) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM workbench_wiki_bindings
    WHERE workspace_id = ${job.workspaceId} AND id = ${job.id} AND lease_id = ${job.lease} FOR UPDATE`;
  return Boolean(rows.length);
}

async function savePage(job: Claim, page: ScanPage) {
  const { workspaceId, id } = job;
  return prisma.$transaction(async (tx) => {
    if (!(await ownsLease(tx, job))) return { status: 'superseded' as const };
    if (page.nodes.length) {
      const values = page.nodes.map(
        (node) => Prisma.sql`(${workspaceId}, ${id}, ${node.node_token},
        ${job.parent?.token ?? ''}, ${node.title}, ${node.obj_type}, ${node.has_child})`,
      );
      const inserted = await tx.$executeRaw`INSERT INTO workbench_wiki_scan
        (workspace_id, binding_id, node_token, parent_token, title, object_type, pending)
        VALUES ${Prisma.join(values)} ON CONFLICT DO NOTHING`;
      // A moved or repeated node makes the traversal ambiguous. Never publish this partial snapshot.
      if (inserted !== values.length) throw new WorkbenchProblem(409, '目录在翻页期间已变化，将重新检查。');
    }
    if (job.parent) {
      if (page.next && (job.parent.pages.includes(page.next) || job.parent.pages.length >= 4096))
        throw new WorkbenchProblem(409, '飞书目录分页未能继续，将重新检查。');
      await tx.$executeRaw`UPDATE workbench_wiki_scan SET pending = ${Boolean(page.next)},
        page_tokens = CASE WHEN ${page.next}::text IS NULL THEN '{}'::text[] ELSE array_append(page_tokens, ${page.next}::text) END
        WHERE workspace_id = ${workspaceId} AND binding_id = ${id} AND node_token = ${job.parent.token}`;
    }
    const pending = await tx.$queryRaw<
      { token: string }[]
    >`SELECT node_token AS token FROM workbench_wiki_scan
      WHERE workspace_id = ${workspaceId} AND binding_id = ${id} AND pending LIMIT 1`;
    if (pending.length) {
      await tx.$executeRaw`UPDATE workbench_wiki_bindings SET next_check_at = now(), lease_id = NULL, lease_until = NULL,
        last_error = NULL WHERE workspace_id = ${workspaceId} AND id = ${id}`;
      return { status: 'pending' as const };
    }

    const changed = await tx.$executeRaw`INSERT INTO workbench_wiki_nodes AS n
      (workspace_id, binding_id, node_token, parent_token, title, object_type)
      SELECT workspace_id, binding_id, node_token, parent_token, title, object_type FROM workbench_wiki_scan
      WHERE workspace_id = ${workspaceId} AND binding_id = ${id}
      ON CONFLICT (workspace_id, binding_id, node_token) DO UPDATE
        SET parent_token = EXCLUDED.parent_token, title = EXCLUDED.title, object_type = EXCLUDED.object_type
        WHERE (n.parent_token, n.title, n.object_type) IS DISTINCT FROM
          (EXCLUDED.parent_token, EXCLUDED.title, EXCLUDED.object_type)`;
    const removed =
      await tx.$executeRaw`DELETE FROM workbench_wiki_nodes n WHERE workspace_id = ${workspaceId}
      AND binding_id = ${id} AND NOT EXISTS (SELECT 1 FROM workbench_wiki_scan s WHERE s.workspace_id = n.workspace_id
        AND s.binding_id = n.binding_id AND s.node_token = n.node_token)`;
    await tx.$executeRaw`DELETE FROM workbench_wiki_scan WHERE workspace_id = ${workspaceId} AND binding_id = ${id}`;
    await tx.$executeRaw`UPDATE workbench_wiki_bindings SET checked_at = now(), next_check_at = now() + interval '24 hours',
      lease_id = NULL, lease_until = NULL, last_error = NULL WHERE workspace_id = ${workspaceId} AND id = ${id}`;
    return { status: 'complete' as const, changed, removed };
  });
}

async function processPage(job: Claim) {
  try {
    await requireWikiManager(job.workspaceId, job.createdBy);
    const branch = boundBranch(job.workspaceId, job.branchId, job.revision);
    const reader = createWikiReader(branch);
    const page = job.parent
      ? await reader.children(job.parent.token, job.parent.pages.at(-1))
      : { nodes: [await reader.resolve(branch.rootToken)], next: null };
    await requireWikiManager(job.workspaceId, job.createdBy);
    boundBranch(job.workspaceId, job.branchId, job.revision);
    return await savePage(job, page);
  } catch (error) {
    const message = error instanceof WorkbenchProblem ? error.message : '同步暂未完成，将稍后重试。';
    const reset = Boolean(job.lastError) || (error instanceof WorkbenchProblem && error.status < 500);
    await prisma.$transaction(async (tx) => {
      if (!(await ownsLease(tx, job))) return;
      if (reset)
        await tx.$executeRaw`DELETE FROM workbench_wiki_scan WHERE workspace_id = ${job.workspaceId} AND binding_id = ${job.id}`;
      await tx.$executeRaw`UPDATE workbench_wiki_bindings SET last_error = ${message},
        next_check_at = now() + interval '5 minutes', lease_id = NULL, lease_until = NULL
        WHERE workspace_id = ${job.workspaceId} AND id = ${job.id}`;
    });
    return { status: 'failed' as const, error: message };
  }
}

/** One durable page per invocation. No network I/O while holding database locks. */
export async function tickKnowledgeSync() {
  const job = await claim();
  return job ? processPage(job) : { status: 'idle' as const };
}

export async function refreshWiki(scope: AgentKnowledgeScope, bindingId: string) {
  await requireWikiManager(scope.workspaceId, scope.actorId);
  const job = await claim({ ...scope, bindingId });
  if (job) return processPage(job);
  const rows = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM workbench_wiki_bindings
    WHERE workspace_id = ${scope.workspaceId} AND agent_id = ${scope.agentId} AND id = ${bindingId}`;
  if (!rows.length) throw missing();
  return { status: 'busy' as const };
}
