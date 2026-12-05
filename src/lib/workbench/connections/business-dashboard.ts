import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { agentReadBindings } from './store';
import { requireBusinessManager, type BusinessScope } from './business-management';

export async function businessDashboard(s: BusinessScope, agentId?: string, offset = 0) {
  await requireBusinessManager(s);
  const [agents, bindings] = await Promise.all([
    prisma.$queryRaw<{ id: string; name: string }[]>`SELECT id,draft->>'name' AS name FROM workbench_agents
      WHERE workspace_id=${s.workspaceId} ORDER BY id LIMIT 31 OFFSET ${offset}`,
    agentReadBindings(s.workspaceId),
  ]);
  const selected = agentId ?? agents[0]?.id;
  const rules = selected
    ? await prisma.$queryRaw<
        {
          connectionId: string;
          name: string;
          before: 'allow' | 'review' | 'deny';
          after: 'data' | 'receipt';
          revision: number;
        }[]
      >`SELECT
    p.connection_id AS "connectionId",c.label AS name,p.before_read AS before,p.after_read AS after,p.revision
    FROM workbench_business_tool_rules p JOIN workbench_connections c ON (c.workspace_id,c.id)=(p.workspace_id,p.connection_id)
    WHERE p.workspace_id=${s.workspaceId} AND p.agent_id=${selected} ORDER BY c.label,p.connection_id`
    : [];
  const reviews = await prisma.$queryRaw<
    {
      id: string;
      actor: string;
      agent: string;
      version: number;
      method: string;
      hash: string;
      expires: Date;
      identity: string;
    }[]
  >`SELECT
    v.id,v.actor_id AS actor,v.agent_id AS agent,v.version,c.method,v.input_hash AS hash,v.expires_at AS expires,c.identity_label AS identity
    FROM workbench_business_tool_reviews v JOIN LATERAL (SELECT method,identity_label FROM workbench_business_tool_calls
      WHERE workspace_id=v.workspace_id AND review_id=v.id ORDER BY created_at,id LIMIT 1) c ON true
    WHERE v.workspace_id=${s.workspaceId} AND v.state='pending' AND v.expires_at>clock_timestamp()
    ORDER BY v.expires_at,v.id LIMIT 50`;
  const history = await prisma.$queryRaw<
    {
      id: string;
      agent: string;
      actor: string;
      version: number;
      method: string;
      identity: string;
      adapter: string;
      status: string;
      revision: number;
      review: string | null;
      reviewState: string | null;
      reviewer: string | null;
      created: Date;
    }[]
  >`SELECT
    c.id,c.agent_id AS agent,c.actor_id AS actor,c.version,c.method,c.identity_label AS identity,c.adapter,c.status,c.revision,
    v.id AS review,CASE WHEN v.state IN ('pending','approved') AND v.expires_at<=clock_timestamp() THEN 'expired' ELSE v.state END AS "reviewState",
    v.reviewed_by AS reviewer,c.created_at AS created
    FROM workbench_business_tool_calls c LEFT JOIN workbench_business_tool_reviews v ON c.review_id=v.id
    WHERE c.workspace_id=${s.workspaceId} ${selected ? Prisma.sql`AND c.agent_id=${selected}` : Prisma.empty}
    ORDER BY c.created_at DESC,c.id DESC LIMIT 50`;
  return {
    agents: agents.slice(0, 30),
    more: agents.length > 30,
    bindings,
    rules,
    reviews,
    history,
    selected,
  };
}
