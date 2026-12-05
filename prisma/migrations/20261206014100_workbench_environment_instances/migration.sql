CREATE TABLE workbench_environment_defaults (
  workspace_id text PRIMARY KEY,
  connection_id text,
  revision integer NOT NULL CHECK (revision > 0),
  updated_by text NOT NULL,
  FOREIGN KEY (workspace_id, connection_id) REFERENCES workbench_connections(workspace_id,id)
);

-- One immutable receipt per actual table-runner operation, including reads from chat.
CREATE TABLE workbench_environment_instances (
  id text PRIMARY KEY REFERENCES workbench_connection_operations(id) ON DELETE CASCADE,
  workspace_id text NOT NULL,
  connection_id text NOT NULL,
  actor_id text NOT NULL,
  chat_id text,
  environment_label text NOT NULL,
  runner_kind text NOT NULL CHECK (runner_kind IN ('local','ssh','k3s')),
  runner_revision text NOT NULL,
  status text NOT NULL DEFAULT 'running' CHECK (status IN
    ('running','stopping','stopped','expired','unconfirmed','succeeded','failed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '12 seconds',
  finished_at timestamptz,
  FOREIGN KEY (workspace_id,connection_id) REFERENCES workbench_connections(workspace_id,id)
);
CREATE INDEX wb_environment_owner_time ON workbench_environment_instances(workspace_id,actor_id,created_at DESC,id);
CREATE INDEX wb_environment_chat_time ON workbench_environment_instances(workspace_id,actor_id,chat_id,created_at DESC,id);
CREATE INDEX wb_environment_running_expiry ON workbench_environment_instances(expires_at) WHERE status IN ('running','stopping');
