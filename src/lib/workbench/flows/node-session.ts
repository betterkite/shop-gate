import { prisma } from '@/lib/db/client';
import { recheckWorkbenchActor } from '@/lib/workbench/access';
import type { AgentStage } from '@/lib/workbench/agents/contracts';
import { FlowError } from './design';
import type { Actor } from './store';
import type { FlowNode, NodeProgress } from './types';

type Summary = {
  name: string;
  version: number;
  actorId: string;
  rerunOf: string | null;
  node: Extract<FlowNode, { kind: 'agent' }>;
  progress: NodeProgress;
};
type Attempt = {
  attempt: number;
  startedAt: Date;
  dispatchedAt: Date | null;
  finishedAt: Date | null;
  status: 'running' | 'retried' | 'completed' | 'failed' | 'cancelled';
  reason: string | null;
  output: string | null;
  instruction: string | null;
  context: string | null;
};
type Receipt = {
  id: string;
  attempt: number;
  stage: AgentStage;
  turn: number;
  createdAt: Date;
  kind: 'model' | 'tool_started' | 'tool_completed' | 'tool_failed';
  name: string;
  modelAttempt: number | null;
  durationMs: number | null;
  imagePlanId: string | null;
  toolOperation: string | null;
};

export async function getNodeSession(scope: Actor, runId: string, nodeId: string) {
  const { workspaceId, actorId } = scope;
  await recheckWorkbenchActor(workspaceId, actorId, 'read');
  return prisma.$transaction(
    async (tx) => {
      const [run] = await tx.$queryRaw<
        Summary[]
      >`SELECT v.name,r.version,r.actor_id AS "actorId",r.rerun_of AS "rerunOf",
        n.node,p.progress
      FROM workbench_flow_runs r JOIN workbench_flow_versions v
        ON (v.workspace_id,v.flow_id,v.version)=(r.workspace_id,r.flow_id,r.version)
      CROSS JOIN LATERAL jsonb_array_elements(v.nodes) n(node)
      CROSS JOIN LATERAL jsonb_array_elements(r.progress) p(progress)
      WHERE r.workspace_id=${workspaceId} AND r.id=${runId} AND n.node->>'id'=${nodeId}
        AND n.node->>'kind'='agent' AND p.progress->>'id'=${nodeId}`;
      if (!run) throw new FlowError('当前空间没有此节点子会话', 404);
      const attempts = await tx.$queryRaw<Attempt[]>`SELECT attempt,started_at AS "startedAt",
        dispatched_at AS "dispatchedAt",finished_at AS "finishedAt",status,reason,output,instruction,context
      FROM workbench_flow_attempts WHERE workspace_id=${workspaceId} AND run_id=${runId}
        AND node_id=${nodeId} ORDER BY attempt`;
      const events = await tx.$queryRaw<
        Receipt[]
      >`SELECT e.id::text AS id,e.attempt,e.stage,e.turn,e.created_at AS "createdAt",
        e.kind,e.name,e.model_attempt AS "modelAttempt",e.tool_operation AS "toolOperation",e.duration_ms AS "durationMs",p.id AS "imagePlanId"
      FROM workbench_flow_attempt_events e LEFT JOIN workbench_image_plans p
        ON e.kind='tool_completed' AND e.name='prepare_product_image' AND p.workspace_id=e.workspace_id
        AND p.actor_id=${actorId} AND p.actor_id=${run.actorId} AND p.tool_key=encode(sha256(convert_to(e.tool_operation,'UTF8')),'hex')
      WHERE e.workspace_id=${workspaceId} AND e.run_id=${runId} AND e.node_id=${nodeId} ORDER BY e.id`;
      // Canvas artifacts belong to their submitting account, even inside a shared workspace.
      const [canvas] = await tx.$queryRaw<
        { sessionId: string; version: number }[]
      >`SELECT session_id AS "sessionId",version
      FROM workbench_flow_canvas_receipts WHERE workspace_id=${workspaceId} AND actor_id=${actorId} AND run_id=${runId}`;
      return {
        ...run,
        runId,
        canvas: canvas ?? null,
        attempts: attempts.map((attempt) => ({
          ...attempt,
          events: events.filter((event) => event.attempt === attempt.attempt),
        })),
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}
