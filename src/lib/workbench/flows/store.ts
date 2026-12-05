import { pendingReviewRows } from './pending';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { validateBindings } from './bindings';
import { prisma } from '@/lib/db/client';
import { draftSchema, FlowError, parse, positiveVersion, publishedNodes, triggerSchema } from './design';
import type { FlowDetail, FlowNode, FlowSummary, FlowTrigger, ReleasedFlow, NodeProgress, NodeStatus, RunDetail, RunSummary } from './types';
import { isTerminal } from './types';

type Tx = Prisma.TransactionClient;
export interface Actor { workspaceId: string; actorId: string }
export interface RunRow extends Actor {
  id: string;
  flowId: string;
  version: number;
  nodes: FlowNode[];
  input: string;
  progress: NodeProgress[];
  status: RunSummary['status'];
  nodeClaims: { nodeId: string; token: string; expiresAt: number }[];
  legacyClaimId: string | null;
  readyAt: Date;
  databaseTime: Date;
  serviceBinding: string | null;
}
const flowColumns = Prisma.sql`id, name, revision, latest_version AS "latestVersion"`;
const runColumns = Prisma.sql`r.id, r.flow_id AS "flowId", r.actor_id AS "actorId", r.version,
  r.status, r.created_at AS "createdAt", v.name`;
const runsJoined = Prisma.sql`workbench_flow_runs r JOIN workbench_flow_versions v
  ON (r.workspace_id, r.flow_id, r.version) = (v.workspace_id, v.flow_id, v.version)`;
const draftMessage = '请检查流程名称、节点标识和字段长度；每个流程最多支持 32 个节点';

export async function listFlows(workspaceId: string, offset: number) {
  return prisma.$queryRaw<FlowSummary[]>`SELECT ${flowColumns} FROM workbench_flows
    WHERE workspace_id=${workspaceId} ORDER BY updated_at DESC,id LIMIT 30 OFFSET ${offset}`;
}

export async function getFlow(workspaceId: string, id: string) {
  return prisma.$transaction(async tx => {
    const [flow] = await tx.$queryRaw<Omit<FlowDetail, 'versions'>[]>`SELECT ${flowColumns}, nodes FROM workbench_flows
      WHERE workspace_id=${workspaceId} AND id=${id}`;
    if (!flow) throw new FlowError('流程不存在', 404);
    const versions = await tx.$queryRaw<FlowDetail['versions']>`SELECT version, name, published_at AS "publishedAt"
      FROM workbench_flow_versions WHERE workspace_id=${workspaceId} AND flow_id=${id} ORDER BY version DESC`;
    return { ...flow, versions };
  }, { isolationLevel: 'RepeatableRead' });
}

export async function getRelease(workspaceId: string, id: string, version: number) {
  const [release] = await prisma.$queryRaw<ReleasedFlow[]>`SELECT version, name, nodes, published_by AS "publishedBy", published_at AS "publishedAt"
    FROM workbench_flow_versions WHERE workspace_id=${workspaceId} AND flow_id=${id} AND version=${version}`;
  if (!release) throw new FlowError('发布版本不存在', 404);
  return release;
}

export async function saveFlow(workspaceId: string, data: unknown, update?: { id: string; revision: unknown }) {
  const draft = parse(draftSchema, data, draftMessage);
  if (new Set(draft.nodes.map(n => n.id)).size !== draft.nodes.length) throw new FlowError('节点标识必须唯一');
  const nodes = JSON.stringify(draft.nodes);
  if (!update) {
    const id = randomUUID();
    await prisma.$executeRaw`INSERT INTO workbench_flows (workspace_id,id,name,nodes)
      VALUES (${workspaceId},${id},${draft.name},${nodes}::jsonb)`;
    return { id, revision: 1 };
  }
  const expected = parse(positiveVersion, update.revision);
  const changed = await prisma.$executeRaw`UPDATE workbench_flows SET name=${draft.name},nodes=${nodes}::jsonb,
    revision=revision+1, updated_at=now() WHERE workspace_id=${workspaceId} AND id=${update.id} AND revision=${expected}`;
  if (!changed) throw new FlowError('草稿已变更，请重新打开流程', 409);
  return { id: update.id, revision: expected + 1 };
}

export async function publishFlow(actor: Actor, id: string, revision: unknown) {
  const expected = parse(positiveVersion, revision);
  const flow = await getFlow(actor.workspaceId, id);
  if (flow.revision !== expected) throw new FlowError('草稿已变更，请重新打开流程', 409);
  const nodes = publishedNodes(flow);
  await validateBindings(actor.workspaceId, nodes);
  return prisma.$transaction(async tx => {
    const changed = await tx.$executeRaw`UPDATE workbench_flows SET revision=revision+1, latest_version=latest_version+1, updated_at=now()
      WHERE workspace_id=${actor.workspaceId} AND id=${id} AND revision=${expected}`;
    if (!changed) throw new FlowError('草稿已变更，请重新打开流程', 409);
    const version = flow.latestVersion + 1;
    await tx.$executeRaw`INSERT INTO workbench_flow_versions (workspace_id, flow_id, version, name, nodes, published_by)
      VALUES (${actor.workspaceId},${id},${version},${flow.name},${JSON.stringify(nodes)}::jsonb,${actor.actorId})`;
    return { version, revision: expected + 1 };
  });
}

export async function recordEvent(tx: Tx, actor: Actor, runId: string, nodeId: string | null, status: NodeStatus, detail: string) {
  await tx.$executeRaw`INSERT INTO workbench_flow_events (workspace_id, run_id, node_id, status, actor_id, detail, created_at)
    VALUES (${actor.workspaceId},${runId},${nodeId},${status},${actor.actorId},${detail},clock_timestamp())`;
}

async function enqueue(tx: Tx, trigger: FlowTrigger, rerunOf: string | null, serviceBinding?: string) {
  const { workspaceId, actorId, flowId, version, input, idempotencyKey } = parse(triggerSchema, trigger);
  const [release] = await tx.$queryRaw<{ nodes: FlowNode[] }[]>`SELECT nodes FROM workbench_flow_versions
    WHERE workspace_id=${workspaceId} AND flow_id=${flowId} AND version=${version}`;
  if (!release) throw new FlowError('发布版本不存在', 404);
  const progress = release.nodes.map(node => ({ id: node.id, status: 'pending' }));
  const id = randomUUID();
  const bindingColumn = serviceBinding ? Prisma.sql`, service_binding` : Prisma.empty;
  const bindingValue = serviceBinding ? Prisma.sql`, ${serviceBinding}` : Prisma.empty;
  const inserted = await tx.$executeRaw`INSERT INTO workbench_flow_runs
    (workspace_id,id,actor_id,flow_id,version,input,idempotency_key,rerun_of,status,progress${bindingColumn})
    VALUES (${workspaceId},${id},${actorId},${flowId},${version},${input},${idempotencyKey},${rerunOf},'pending',${JSON.stringify(progress)}::jsonb${bindingValue})
    ON CONFLICT (workspace_id,actor_id,idempotency_key) DO NOTHING`;
  if (inserted) {
    await recordEvent(tx, trigger, id, null, 'pending', rerunOf ? '按原始输入和版本重新运行' : '已加入运行队列');
    return { id };
  }
  const [existing] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM workbench_flow_runs
    WHERE workspace_id=${workspaceId} AND actor_id=${actorId} AND idempotency_key=${idempotencyKey}
    AND flow_id=${flowId} AND version=${version} AND input=${input} AND rerun_of IS NOT DISTINCT FROM ${rerunOf}`;
  if (!existing) throw new FlowError('请求标识已用于另一项运行', 409);
  return existing;
}

export function enqueueFlow(trigger: FlowTrigger, transaction?: Tx, serviceBinding?: string): Promise<{ id: string }> {
  if (transaction) return enqueue(transaction, trigger, null, serviceBinding);
  return prisma.$transaction(tx => enqueue(tx, trigger, null, serviceBinding));
}

export async function lockedRun(tx: Tx, workspaceId: string, id: string): Promise<RunRow> {
  const [run] = await tx.$queryRaw<RunRow[]>`SELECT ${runColumns}, r.workspace_id AS "workspaceId",
    v.nodes, r.input, r.progress, r.node_claims AS "nodeClaims",
    CASE WHEN r.node_claims = '[]'::jsonb THEN r.claim_id END AS "legacyClaimId",
    r.ready_at AS "readyAt", r.service_binding AS "serviceBinding", clock_timestamp() AS "databaseTime" FROM ${runsJoined}
    WHERE r.workspace_id=${workspaceId} AND r.id=${id} FOR UPDATE OF r`;
  if (!run) throw new FlowError('运行记录不存在', 404);
  return run;
}

export async function rerunFlow(actor: Actor, runId: string, idempotencyKey: string) {
  return prisma.$transaction(async tx => {
    const original = await lockedRun(tx, actor.workspaceId, runId);
    if (!isTerminal(original.status)) throw new FlowError('任务结束后才能重新运行', 409);
    return enqueue(tx, { ...actor, flowId: original.flowId, version: original.version, input: original.input, idempotencyKey }, runId);
  });
}

export async function listRuns(workspaceId: string, offset: number) {
  type ListedRun = RunSummary & { agentNodes: { id: string; name: string }[] };
  return prisma.$queryRaw<ListedRun[]>`SELECT ${runColumns}, COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id',n.node->>'id','name',n.node->>'name') ORDER BY n.pos)
      FROM jsonb_array_elements(v.nodes) WITH ORDINALITY n(node,pos) WHERE n.node->>'kind'='agent'
    ),'[]'::jsonb) AS "agentNodes" FROM ${runsJoined}
    WHERE r.workspace_id=${workspaceId} ORDER BY r.created_at DESC, r.id LIMIT 30 OFFSET ${offset}`;
}
export const reviewPageSize = 30;
type PendingReview = Pick<RunSummary, 'id' | 'name' | 'version' | 'actorId'> & {
  createdAt: Date; nodeId: string; nodeName: string; assigned: boolean;
};
const reviewCursor = z.tuple([z.iso.datetime({ precision: 3 }), z.uuid(), z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)]);
const cursorFor = (row: PendingReview) => [row.createdAt.toISOString(), row.id, row.nodeId].join('/');

export async function listPendingReviews(actor: Actor, after?: string | null, before?: string | null) {
  if (after != null && before != null) throw new FlowError('请指定一个分页方向');
  const raw = before ?? after;
  const backwards = before != null;
  let boundary = Prisma.empty;
  if (raw != null) {
    if (typeof raw !== 'string' || raw.length > 160) throw new FlowError('分页参数无效');
    const [time, runId, nodeId] = parse(reviewCursor, raw.split('/'), '分页参数无效');
    const comparison = backwards ? Prisma.sql`<` : Prisma.sql`>`;
    boundary = Prisma.sql`AND (r.created_at,r.id,n.id) ${comparison} (${new Date(time)},${runId},${nodeId})`;
  }
  const direction = backwards ? Prisma.sql`DESC` : Prisma.sql`ASC`;
  // A run can still be executing another branch while a review is waiting.
  const rows = await prisma.$queryRaw<PendingReview[]>`SELECT r.id, v.name, r.version, r.actor_id AS "actorId",
    r.created_at AS "createdAt", n.id AS "nodeId", n.name AS "nodeName", (COALESCE(n.assignee,'') <> '') AS assigned
    ${pendingReviewRows(actor.workspaceId,actor.actorId)}
      ${boundary}
    ORDER BY r.created_at ${direction}, r.id ${direction}, n.id ${direction} LIMIT ${reviewPageSize+1}`;
  const reviews = rows.slice(0,reviewPageSize);
  if (backwards) reviews.reverse();
  const more = rows.length > reviewPageSize;
  return {
    reviews,
    previous: reviews.length && (backwards ? more : after != null) ? cursorFor(reviews[0]) : null,
    next: reviews.length && (backwards || more) ? cursorFor(reviews[reviews.length-1]) : null,
  };
}

export async function getRun(workspaceId: string, id: string) {
  return prisma.$transaction(async tx => {
    const [run] = await tx.$queryRaw<Omit<RunDetail, 'events'>[]>`SELECT ${runColumns}, v.nodes,
      r.input, r.output, r.rerun_of AS "rerunOf", r.progress FROM ${runsJoined} WHERE r.workspace_id=${workspaceId} AND r.id=${id}`;
    if (!run) throw new FlowError('运行记录不存在', 404);
    const events = await tx.$queryRaw<RunDetail['events']>`SELECT node_id AS "nodeId", status, actor_id AS "actorId",
      detail, created_at AS "createdAt" FROM workbench_flow_events WHERE workspace_id=${workspaceId} AND run_id=${id} ORDER BY id`;
    return { ...run, events };
  }, { isolationLevel: 'RepeatableRead' });
}

export async function getFlowOutcome(workspaceId: string, runId: string): Promise<{ status: RunSummary['status']; output?: string }> {
  const [run] = await prisma.$queryRaw<{ status: RunSummary['status']; output: string | null }[]>`SELECT status, output
    FROM workbench_flow_runs WHERE workspace_id=${workspaceId} AND id=${runId}`;
  if (!run) throw new FlowError('运行记录不存在', 404);
  return run.output === null ? { status: run.status } : { status: run.status, output: run.output };
}
