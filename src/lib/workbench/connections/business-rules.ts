import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem, recheckWorkbenchActor } from '../access';
import { catalogFor } from './catalog';
import { boundTarget, lockedBinding, type Tx } from './store';
import { businessAdapter, requireBusinessManager, type BusinessScope } from './business-management';

const uuid = z.uuid();
export const ruleInput = z.strictObject({
  agentId: z.string().regex(/^[A-Za-z0-9_.:-]{1,191}$/),
  connectionId: uuid,
  before: z.enum(['allow', 'review', 'deny']),
  after: z.enum(['data', 'receipt']),
  revision: z.number().int().min(0).max(2147483646),
});
type RuleInput = z.infer<typeof ruleInput>;
export type AgentIdentity = BusinessScope & { agentId: string; version: number };
type Rule = { revision: number; before: RuleInput['before']; after: RuleInput['after'] };
const columns = Prisma.sql`revision,before_read AS before,after_read AS after`;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const conflict = () => new WorkbenchProblem(409, '规则或复核状态已变化，请刷新后再试。');

export async function saveRule(s: BusinessScope, raw: RuleInput) {
  await requireBusinessManager(s);
  const r = ruleInput.parse(raw);
  return prisma.$transaction(async (tx) => {
    const binding = await lockedBinding(tx, s.workspaceId, r.connectionId);
    if (!businessAdapter(binding.adapter)) throw new WorkbenchProblem(422, '请选择预登记的只读业务操作。');
    if (r.before !== 'deny') {
      if (!binding.enabled) throw conflict();
      boundTarget(binding, catalogFor(s.workspaceId));
    }
    const [agent] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM workbench_agents
      WHERE workspace_id=${s.workspaceId} AND id=${r.agentId}`;
    if (!agent) throw new WorkbenchProblem(404, '本空间没有这个助手。');
    const count =
      r.revision === 0
        ? await tx.$executeRaw`INSERT INTO workbench_business_tool_rules(workspace_id,agent_id,connection_id,revision,before_read,after_read,updated_by)
          VALUES (${s.workspaceId},${r.agentId},${r.connectionId},1,${r.before},${r.after},${s.actorId}) ON CONFLICT DO NOTHING`
        : await tx.$executeRaw`UPDATE workbench_business_tool_rules SET revision=revision+1,before_read=${r.before},after_read=${r.after},
          updated_by=${s.actorId},updated_at=clock_timestamp() WHERE workspace_id=${s.workspaceId} AND agent_id=${r.agentId}
          AND connection_id=${r.connectionId} AND revision=${r.revision}`;
    if (count !== 1) throw conflict();
    await tx.$executeRaw`UPDATE workbench_business_tool_reviews SET state='expired' WHERE workspace_id=${s.workspaceId}
      AND agent_id=${r.agentId} AND connection_id=${r.connectionId} AND state IN ('pending','approved')`;
    return { revision: r.revision + 1 };
  });
}

export async function permittedIds(s: AgentIdentity) {
  const rows = await prisma.$queryRaw<
    { id: string }[]
  >`SELECT p.connection_id AS id FROM workbench_business_tool_rules p
    JOIN workbench_agent_releases r ON (r.workspace_id,r.agent_id)=(p.workspace_id,p.agent_id)
    WHERE p.workspace_id=${s.workspaceId} AND p.agent_id=${s.agentId} AND r.version=${s.version}
      AND p.before_read<>'deny' AND (r.definition->'readConnections') ? p.connection_id`;
  return rows.map((r) => r.id);
}
async function liveRule(tx: Tx, s: AgentIdentity, id: string) {
  const [row] = await tx.$queryRaw<Rule[]>`SELECT ${columns} FROM workbench_business_tool_rules p
    WHERE workspace_id=${s.workspaceId} AND agent_id=${s.agentId} AND connection_id=${id}
    AND EXISTS(SELECT 1 FROM workbench_agent_releases r WHERE r.workspace_id=p.workspace_id AND r.agent_id=p.agent_id
      AND r.version=${s.version} AND (r.definition->'readConnections') ? p.connection_id) FOR UPDATE`;
  return row;
}

export async function decideReview(
  s: BusinessScope,
  id: string,
  choice: 'approve' | 'reject',
  input?: string,
) {
  await requireBusinessManager(s);
  const count =
    await prisma.$executeRaw`UPDATE workbench_business_tool_reviews v SET state=${choice === 'approve' ? 'approved' : 'rejected'},
    reviewed_by=${s.actorId},reviewed_at=clock_timestamp()
    WHERE v.workspace_id=${s.workspaceId} AND v.id=${id} AND v.state='pending' AND v.expires_at>clock_timestamp()
      AND (${choice}='reject' OR v.input_hash=${digest(input?.trim() ?? '')})
      AND EXISTS (SELECT 1 FROM workbench_business_tool_rules p WHERE (p.workspace_id,p.agent_id,p.connection_id,p.revision)
        =(v.workspace_id,v.agent_id,v.connection_id,v.revision) AND p.before_read='review')`;
  if (count !== 1) throw conflict();
  return { state: choice === 'approve' ? 'approved' : 'rejected' };
}

type Call = {
  id: string;
  status: string;
  revision: number;
  connection_id: string;
  input_hash: string;
  review_id: string | null;
};
type Preflight = {
  mode: 'deny' | 'review' | 'busy' | 'closed' | 'read' | 'replay';
  id: string;
  revision: number;
  reviewId?: string;
  cachedText?: string;
};

export async function beginBusinessRead(
  s: AgentIdentity,
  id: string,
  operation: string,
  input: string,
): Promise<Preflight> {
  await recheckWorkbenchActor(s.workspaceId, s.actorId, 'run');
  const inputHash = digest(input),
    operationHash = digest(operation),
    targets = catalogFor(s.workspaceId);
  return prisma.$transaction(async (tx) => {
    const binding = await lockedBinding(tx, s.workspaceId, id);
    const target = boundTarget(binding, targets);
    if (!binding.enabled || !businessAdapter(binding.adapter) || target.item.capability !== 'read')
      throw conflict();
    const rule = await liveRule(tx, s, id);
    const revision = rule?.revision ?? 0;
    const [prior] = await tx.$queryRaw<Call[]>`SELECT id,status,revision,connection_id,input_hash,review_id
      FROM workbench_business_tool_calls WHERE workspace_id=${s.workspaceId} AND actor_id=${s.actorId}
      AND agent_id=${s.agentId} AND version=${s.version} AND operation_hash=${operationHash} FOR UPDATE`;
    if (prior && (prior.connection_id !== id || prior.input_hash !== inputHash)) throw conflict();
    if (prior && (prior.revision !== revision || !rule || rule.before === 'deny'))
      return { mode: 'deny', id: prior.id, revision };
    if (prior && prior.status !== 'review') {
      if (['succeeded', 'receipt', 'running'].includes(prior.status)) {
        const [receipt] = await tx.$queryRaw<
          { result_text: string | null; status: string }[]
        >`SELECT result_text,status FROM workbench_connection_operations
          WHERE workspace_id=${s.workspaceId} AND actor_id=${s.actorId} AND connection_id=${id}
          AND operation_id=${operation} AND kind='read'`;
        if (receipt?.status === 'succeeded' && receipt.result_text !== null)
          return { mode: 'replay', id: prior.id, revision, cachedText: receipt.result_text };
      }
      return { mode: prior.status === 'running' ? 'busy' : 'closed', id: prior.id, revision };
    }
    const callId = prior?.id ?? randomUUID();
    let status = 'running',
      mode: Preflight['mode'] = 'read',
      reviewId: string | undefined;
    if (!rule || rule.before === 'deny') {
      status = 'denied';
      mode = 'deny';
    } else if (rule.before === 'review') {
      const matching = Prisma.sql`workspace_id=${s.workspaceId} AND agent_id=${s.agentId} AND actor_id=${s.actorId}
        AND version=${s.version} AND connection_id=${id} AND revision=${revision} AND input_hash=${inputHash}`;
      if (prior?.review_id) {
        const [old] = await tx.$queryRaw<
          { valid: boolean }[]
        >`SELECT state IN ('approved','pending') AND expires_at>clock_timestamp() AS valid
          FROM workbench_business_tool_reviews WHERE id=${prior.review_id} FOR UPDATE`;
        if (!old?.valid) return { mode: 'closed', id: prior.id, revision };
      }
      await tx.$executeRaw`UPDATE workbench_business_tool_reviews SET state='expired' WHERE ${matching}
        AND state IN ('pending','approved') AND expires_at<=clock_timestamp()`;
      const [ticket] = await tx.$queryRaw<
        { id: string; state: string }[]
      >`SELECT id,state FROM workbench_business_tool_reviews
        WHERE ${matching} AND state IN ('pending','approved') FOR UPDATE`;
      reviewId = ticket?.id ?? randomUUID();
      if (ticket?.state === 'approved') {
        await tx.$executeRaw`UPDATE workbench_business_tool_reviews SET state='consumed' WHERE id=${reviewId}`;
      } else {
        if (!ticket)
          await tx.$executeRaw`INSERT INTO workbench_business_tool_reviews(id,workspace_id,agent_id,actor_id,version,connection_id,revision,input_hash,state)
          VALUES (${reviewId},${s.workspaceId},${s.agentId},${s.actorId},${s.version},${id},${revision},${inputHash},'pending')`;
        mode = 'review';
        status = 'review';
      }
    }
    if (prior)
      await tx.$executeRaw`UPDATE workbench_business_tool_calls SET status=${status},review_id=${reviewId ?? null}
      WHERE id=${prior.id}`;
    else
      await tx.$executeRaw`INSERT INTO workbench_business_tool_calls
      (id,workspace_id,agent_id,actor_id,version,connection_id,operation_hash,input_hash,method,identity_label,adapter,revision,review_id,status)
      VALUES (${callId},${s.workspaceId},${s.agentId},${s.actorId},${s.version},${id},${operationHash},${inputHash},
      ${target.item.method},${target.item.identityLabel ?? binding.catalog_id},${binding.adapter},${revision},${reviewId ?? null},${status})`;
    return { mode, id: callId, revision, reviewId };
  });
}

// Called inside the native connection claim after it locks the same binding as rule updates.
export async function assertDispatchGrant(tx: Tx, s: AgentIdentity, id: string, call: Preflight) {
  const rule = await liveRule(tx, s, id);
  if (!rule || rule.before === 'deny' || rule.revision !== call.revision)
    throw new WorkbenchProblem(403, '调用前授权已撤销。');
}

// Release data only after checking the actual connection and the live release/rule again.
export async function finishBusinessRead(
  s: AgentIdentity,
  id: string,
  call: Preflight,
  outcome: 'read' | 'external_failed' | 'failed',
) {
  let actorAllowed = true;
  try {
    await recheckWorkbenchActor(s.workspaceId, s.actorId, 'run');
  } catch (e) {
    if (!(e instanceof WorkbenchProblem) || ![403, 404].includes(e.status)) throw e;
    actorAllowed = false;
  }
  return prisma.$transaction(async (tx) => {
    const binding = await lockedBinding(tx, s.workspaceId, id);
    const current = catalogFor(s.workspaceId).some(
      (t) => t.item.ready && t.item.id === binding.catalog_id && t.revision === binding.revision,
    );
    const rule = await liveRule(tx, s, id);
    const valid =
      actorAllowed &&
      binding.enabled &&
      current &&
      rule?.revision === call.revision &&
      rule.before !== 'deny';
    const status = !valid
      ? 'withheld'
      : outcome !== 'read'
        ? outcome
        : rule.after === 'receipt'
          ? 'receipt'
          : 'succeeded';
    const changed =
      await tx.$executeRaw`UPDATE workbench_business_tool_calls SET status=${status},finished_at=clock_timestamp()
      WHERE workspace_id=${s.workspaceId} AND id=${call.id} AND actor_id=${s.actorId} AND agent_id=${s.agentId}
      AND version=${s.version} AND connection_id=${id} AND status IN ('running','receipt','succeeded')`;
    if (changed !== 1) throw conflict();
    return status;
  });
}
