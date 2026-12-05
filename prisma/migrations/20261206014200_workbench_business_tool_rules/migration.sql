CREATE TABLE workbench_business_tool_rules (
  workspace_id text NOT NULL, agent_id text NOT NULL, connection_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  before_read text NOT NULL CHECK (before_read IN ('allow','review','deny')),
  after_read text NOT NULL CHECK (after_read IN ('data','receipt')),
  updated_by text NOT NULL, updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id,agent_id,connection_id),
  FOREIGN KEY (workspace_id,agent_id) REFERENCES workbench_agents(workspace_id,id),
  FOREIGN KEY (workspace_id,connection_id) REFERENCES workbench_connections(workspace_id,id)
);

-- Preserve existing releases where both registration and publication were made by
-- a current owner. All other previously published selections require a manager decision.
INSERT INTO workbench_business_tool_rules(workspace_id,agent_id,connection_id,revision,before_read,after_read,updated_by)
SELECT DISTINCT ON (r.workspace_id,r.agent_id,c.id) r.workspace_id,r.agent_id,c.id,1,'allow','data',r.published_by
FROM workbench_agent_releases r
JOIN workbench_connections c ON c.workspace_id=r.workspace_id AND (r.definition->'readConnections') ? c.id
WHERE c.enabled AND c.adapter IN ('data','mcp','openapi','table-runner')
  AND NOT EXISTS (SELECT 1 FROM (VALUES(r.published_by),(c.created_by)) AS principal(actor)
    WHERE r.workspace_id <> ('account:' || principal.actor)
      AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.id=r.workspace_id AND
        (p.owner_id=principal.actor OR EXISTS (SELECT 1 FROM project_memberships m
          WHERE m.project_id=p.id AND m.user_id=principal.actor AND m.role='owner'))))
ORDER BY r.workspace_id,r.agent_id,c.id,r.version DESC;

CREATE TABLE workbench_business_tool_reviews (
  id text PRIMARY KEY, workspace_id text NOT NULL, agent_id text NOT NULL, actor_id text NOT NULL,
  version integer NOT NULL, connection_id text NOT NULL, revision integer NOT NULL,
  input_hash text NOT NULL, state text NOT NULL CHECK(state IN ('pending','approved','rejected','consumed','expired')),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '10 minutes',
  reviewed_by text, reviewed_at timestamptz,
  FOREIGN KEY (workspace_id,agent_id,connection_id) REFERENCES workbench_business_tool_rules(workspace_id,agent_id,connection_id)
);
CREATE UNIQUE INDEX wb_business_review_open ON workbench_business_tool_reviews
  (workspace_id,agent_id,actor_id,version,connection_id,revision,input_hash) WHERE state IN ('pending','approved');

CREATE TABLE workbench_business_tool_calls (
  id text PRIMARY KEY, workspace_id text NOT NULL, agent_id text NOT NULL, actor_id text NOT NULL,
  version integer NOT NULL, connection_id text NOT NULL, operation_hash text NOT NULL, input_hash text NOT NULL,
  method text NOT NULL, identity_label text NOT NULL, adapter text NOT NULL, revision integer NOT NULL, review_id text REFERENCES workbench_business_tool_reviews(id),
  status text NOT NULL CHECK(status IN ('denied','review','running','succeeded','receipt','external_failed','failed','withheld')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), finished_at timestamptz,
  UNIQUE(workspace_id,actor_id,agent_id,version,operation_hash),
  FOREIGN KEY(workspace_id,connection_id) REFERENCES workbench_connections(workspace_id,id)
);
CREATE INDEX wb_business_call_history ON workbench_business_tool_calls(workspace_id,created_at DESC,id);
CREATE INDEX wb_business_review_queue ON workbench_business_tool_reviews(workspace_id,expires_at) WHERE state='pending';
