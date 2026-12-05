import { Prisma } from '@prisma/client';

/** Used by both approval lists so the assignee and workspace rules stay identical. */
export function pendingReviewRows(workspaceId: string, actorId: string) {
  return Prisma.sql`FROM workbench_flow_runs r JOIN workbench_flow_versions v
    ON (r.workspace_id,r.flow_id,r.version)=(v.workspace_id,v.flow_id,v.version)
    CROSS JOIN LATERAL jsonb_to_recordset(v.nodes) AS n(id text, name text, kind text, assignee text)
    WHERE r.workspace_id=${workspaceId} AND r.status IN ('waiting','running') AND n.kind='review'
    AND COALESCE(n.assignee,'') IN ('',${actorId})
    AND r.progress @> jsonb_build_array(jsonb_build_object('id',n.id,'status','waiting'))`;
}
