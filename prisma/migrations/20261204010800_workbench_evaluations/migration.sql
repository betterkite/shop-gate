CREATE TABLE workbench_evaluation_suites (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  definition JSONB NOT NULL,
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, id)
);

-- A run manifest is an immutable record of exactly what the worker accepted.
CREATE TABLE workbench_evaluation_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  suite_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (workspace_id, suite_id) REFERENCES workbench_evaluation_suites(workspace_id, id),
  UNIQUE (workspace_id, actor_id, request_key)
);
CREATE INDEX wb_eval_run_history_idx ON workbench_evaluation_runs(workspace_id, suite_id, created_at);

CREATE TABLE workbench_evaluation_cells (
  run_id TEXT NOT NULL REFERENCES workbench_evaluation_runs(id),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0 AND ordinal < 16),
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','scored','error')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  available_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  output TEXT,
  checks JSONB,
  score INTEGER CHECK (score >= 0 AND score <= 100),
  failure TEXT,
  finished_at TIMESTAMPTZ(3),
  PRIMARY KEY (run_id, ordinal),
  CHECK ((state = 'running') = (lease IS NOT NULL)),
  CHECK ((state IN ('scored','error')) = (finished_at IS NOT NULL)),
  CHECK (state <> 'scored' OR (output IS NOT NULL AND score IS NOT NULL AND checks IS NOT NULL)),
  CHECK (state <> 'error' OR failure IS NOT NULL)
);
CREATE INDEX wb_eval_cell_ready_idx ON workbench_evaluation_cells(state, available_at);

CREATE FUNCTION guard_workbench_evaluation_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'workbench_evaluation_runs' OR TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Evaluation history is immutable';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1 FROM workbench_evaluation_runs r WHERE r.id = NEW.run_id AND
        NEW.ordinal < jsonb_array_length(r.snapshot->'suite'->'cases') * jsonb_array_length(r.snapshot->'releases')
    ) THEN
      RAISE EXCEPTION 'Result outside immutable evaluation manifest';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state IN ('scored','error') OR OLD.run_id <> NEW.run_id OR OLD.ordinal <> NEW.ordinal THEN
    RAISE EXCEPTION 'Evaluation result is immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER wb_eval_run_immutable BEFORE UPDATE OR DELETE ON workbench_evaluation_runs
FOR EACH ROW EXECUTE FUNCTION guard_workbench_evaluation_history();
CREATE TRIGGER wb_eval_cell_immutable BEFORE INSERT OR UPDATE OR DELETE ON workbench_evaluation_cells
FOR EACH ROW EXECUTE FUNCTION guard_workbench_evaluation_history();
