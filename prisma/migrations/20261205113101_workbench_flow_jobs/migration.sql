-- Runs remain the sole execution queue and source of job status.
CREATE UNIQUE INDEX workbench_flow_runs_owner_id ON workbench_flow_runs (workspace_id, actor_id, id);

CREATE TABLE workbench_flow_jobs (
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  PRIMARY KEY (workspace_id, actor_id, run_id),
  UNIQUE (workspace_id, actor_id, request_key),
  FOREIGN KEY (workspace_id, actor_id, run_id) REFERENCES workbench_flow_runs(workspace_id, actor_id, id)
);

CREATE TABLE workbench_flow_canvas_sessions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  UNIQUE (workspace_id, actor_id, external_id),
  UNIQUE (workspace_id, actor_id, id)
);

CREATE TABLE workbench_flow_canvas_receipts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  result TEXT NOT NULL,
  image_count INTEGER NOT NULL CHECK (image_count BETWEEN 0 AND 4),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (workspace_id, actor_id, run_id),
  UNIQUE (workspace_id, actor_id, id, image_count),
  UNIQUE (session_id, command_id),
  UNIQUE (session_id, version),
  FOREIGN KEY (workspace_id, actor_id, run_id) REFERENCES workbench_flow_jobs(workspace_id, actor_id, run_id),
  FOREIGN KEY (workspace_id, actor_id, session_id) REFERENCES workbench_flow_canvas_sessions(workspace_id, actor_id, id)
);

CREATE TABLE workbench_flow_canvas_images (
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  image_count INTEGER NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0 AND position < image_count),
  plan_id TEXT NOT NULL,
  series_id TEXT NOT NULL,
  image_version INTEGER NOT NULL CHECK (image_version > 0),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (receipt_id, position),
  UNIQUE (receipt_id, plan_id),
  FOREIGN KEY (workspace_id, actor_id, receipt_id, image_count)
    REFERENCES workbench_flow_canvas_receipts(workspace_id, actor_id, id, image_count),
  FOREIGN KEY (workspace_id, actor_id, plan_id) REFERENCES workbench_image_plans(workspace_id, actor_id, id)
);

CREATE FUNCTION reject_workbench_flow_job_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Flow job registrations and canvas receipts are immutable';
END;
$$;
CREATE TRIGGER workbench_flow_job_immutable BEFORE UPDATE OR DELETE ON workbench_flow_jobs
  FOR EACH ROW EXECUTE FUNCTION reject_workbench_flow_job_change();
CREATE TRIGGER workbench_flow_canvas_session_immutable BEFORE UPDATE OR DELETE ON workbench_flow_canvas_sessions
  FOR EACH ROW EXECUTE FUNCTION reject_workbench_flow_job_change();
CREATE TRIGGER workbench_flow_canvas_receipt_immutable BEFORE UPDATE OR DELETE ON workbench_flow_canvas_receipts
  FOR EACH ROW EXECUTE FUNCTION reject_workbench_flow_job_change();
CREATE TRIGGER workbench_flow_canvas_image_immutable BEFORE UPDATE OR DELETE ON workbench_flow_canvas_images
  FOR EACH ROW EXECUTE FUNCTION reject_workbench_flow_job_change();
