CREATE TABLE workbench_flow_attempts (
  workspace_id text NOT NULL,
  run_id text NOT NULL,
  node_id text NOT NULL,
  attempt integer NOT NULL CHECK (attempt > 0),
  started_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  instruction text,
  context text,
  dispatched_at timestamptz(3),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','retried','completed','failed','cancelled')),
  finished_at timestamptz(3),
  output text,
  reason text,
  CHECK ((status = 'running') = (finished_at IS NULL)),
  CHECK ((status = 'completed') = (output IS NOT NULL)),
  PRIMARY KEY (workspace_id, run_id, node_id, attempt),
  FOREIGN KEY (workspace_id, run_id) REFERENCES workbench_flow_runs(workspace_id, id) ON DELETE CASCADE,
  CHECK ((dispatched_at IS NULL) = (instruction IS NULL) AND (instruction IS NULL) = (context IS NULL))
);

CREATE TABLE workbench_flow_attempt_events (
  id bigserial PRIMARY KEY,
  workspace_id text NOT NULL,
  run_id text NOT NULL,
  node_id text NOT NULL,
  attempt integer NOT NULL,
  stage text NOT NULL CHECK (stage IN ('planning', 'execution', 'acceptance')),
  turn integer NOT NULL CHECK (turn > 0),
  kind text NOT NULL CHECK (kind IN ('model', 'tool_started', 'tool_completed', 'tool_failed')),
  name text NOT NULL,
  model_attempt integer CHECK (model_attempt > 0),
  tool_operation text,
  duration_ms integer CHECK (duration_ms >= 0),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (workspace_id, run_id, node_id, attempt)
    REFERENCES workbench_flow_attempts(workspace_id, run_id, node_id, attempt) ON DELETE CASCADE,
  CHECK ((kind = 'model') = (model_attempt IS NOT NULL)),
  CHECK ((kind = 'model') = (tool_operation IS NULL)),
  CHECK ((kind IN ('tool_completed','tool_failed')) = (duration_ms IS NOT NULL))
);
CREATE INDEX wb_flow_attempt_timeline ON workbench_flow_attempt_events(workspace_id, run_id, node_id, attempt, id);

-- Finish the current attempt with the node's committed decision, also for cancellation,
-- expired leases and sibling failures. Superseded attempts can never acquire a later output.
CREATE FUNCTION wb_finish_flow_attempts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE workbench_flow_attempts a
    SET status=p.step->>'status', output=p.step->>'output', finished_at=clock_timestamp(),
        reason=(SELECT e.detail FROM workbench_flow_events e WHERE e.workspace_id=a.workspace_id
          AND e.run_id=a.run_id AND e.node_id=a.node_id AND e.status=p.step->>'status' ORDER BY e.id DESC LIMIT 1)
    FROM jsonb_array_elements(NEW.progress) AS p(step)
    WHERE a.workspace_id=NEW.workspace_id AND a.run_id=NEW.id AND a.status='running'
      AND a.node_id=p.step->>'id' AND p.step->>'status' IN ('completed','failed','cancelled');
  RETURN NEW;
END; $$;
CREATE TRIGGER wb_flow_attempt_outcome AFTER UPDATE OF progress ON workbench_flow_runs
  FOR EACH ROW WHEN (OLD.progress IS DISTINCT FROM NEW.progress) EXECUTE FUNCTION wb_finish_flow_attempts();
