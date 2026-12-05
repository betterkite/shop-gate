CREATE TABLE workbench_studio_builds (
  request_id text PRIMARY KEY,
  project_id text NOT NULL,
  workspace_id text NOT NULL,
  app_id text NOT NULL,
  actor_id text NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  base_version integer NOT NULL,
  input_hash text NOT NULL,
  instruction text NOT NULL,
  selected_paths jsonb NOT NULL CHECK (jsonb_typeof(selected_paths)='array'),
  requested_model text NOT NULL,
  wire_model text NOT NULL,
  protocol text NOT NULL,
  connection_pin jsonb,
  rates jsonb NOT NULL,
  result_version integer,
  advanced_head boolean,
  started_at timestamptz(3),
  planned_tokens integer NOT NULL DEFAULT 0 CHECK (planned_tokens >= 0),
  invoked boolean NOT NULL DEFAULT false,
  reported_model text,
  usage jsonb,
  meter_final boolean NOT NULL DEFAULT false,
  accounted_at timestamptz(3),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  FOREIGN KEY (request_id,project_id) REFERENCES user_requests(id,project_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,app_id,base_version) REFERENCES workbench_studio_versions(workspace_id,app_id,version) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,app_id,result_version) REFERENCES workbench_studio_versions(workspace_id,app_id,version),
  CHECK ((result_version IS NULL) = (advanced_head IS NULL))
);
CREATE INDEX wb_studio_build_history ON workbench_studio_builds(workspace_id,app_id,actor_id,created_at DESC,request_id);
CREATE INDEX wb_studio_build_usage ON workbench_studio_builds(workspace_id,started_at) WHERE started_at IS NOT NULL;

-- Keep the existing agent contribution intact. An interrupted provider call with no
-- final meter holds its admitted budget for this month, without claiming a known fee.
ALTER FUNCTION wb_monthly_tokens(text) RENAME TO wb_monthly_agent_tokens;
CREATE FUNCTION wb_monthly_tokens(ws text) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT wb_monthly_agent_tokens(ws) + COALESCE(sum(CASE
    WHEN accounted_at IS NOT NULL AND ((meter_final AND usage IS NOT NULL) OR NOT invoked)
      THEN COALESCE((usage->>'totalTokens')::bigint,0)
    ELSE GREATEST(planned_tokens,COALESCE((usage->>'totalTokens')::bigint,0)) END),0)::bigint
  FROM workbench_studio_builds WHERE workspace_id=ws AND started_at>=wb_month_start()
$$;
