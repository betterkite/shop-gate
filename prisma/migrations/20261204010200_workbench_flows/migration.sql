CREATE TABLE workbench_flows (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  nodes JSONB NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  latest_version INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE workbench_flow_versions (
  workspace_id TEXT NOT NULL,
  flow_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  nodes JSONB NOT NULL,
  published_by TEXT NOT NULL,
  published_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, flow_id, version),
  FOREIGN KEY (workspace_id, flow_id) REFERENCES workbench_flows(workspace_id, id) ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE TABLE workbench_flow_runs (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  flow_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  input TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  rerun_of TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','running','waiting','completed','cancelled','failed')),
  progress JSONB NOT NULL,
  output TEXT,
  claim_id TEXT,
  ready_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, actor_id, idempotency_key),
  FOREIGN KEY (workspace_id, flow_id, version) REFERENCES workbench_flow_versions(workspace_id, flow_id, version) ON UPDATE CASCADE ON DELETE RESTRICT
);
CREATE INDEX workbench_flow_runs_queue ON workbench_flow_runs(status, ready_at, created_at);
CREATE INDEX workbench_flow_runs_history ON workbench_flow_runs(workspace_id, created_at, id);

CREATE TABLE workbench_flow_events (
  id BIGSERIAL PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  node_id TEXT,
  status TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (workspace_id, run_id) REFERENCES workbench_flow_runs(workspace_id, id) ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE INDEX workbench_flow_events_run ON workbench_flow_events(workspace_id, run_id, id);


CREATE FUNCTION reject_workbench_flow_release_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Published flow versions are immutable';
END;
$$;
CREATE TRIGGER workbench_flow_release_immutable BEFORE UPDATE OR DELETE ON workbench_flow_versions
  FOR EACH ROW EXECUTE FUNCTION reject_workbench_flow_release_change();

CREATE FUNCTION reject_workbench_flow_input_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.workspace_id,NEW.id,NEW.actor_id,NEW.flow_id,NEW.version,NEW.input,NEW.idempotency_key,NEW.rerun_of)
    IS DISTINCT FROM ROW(OLD.workspace_id,OLD.id,OLD.actor_id,OLD.flow_id,OLD.version,OLD.input,OLD.idempotency_key,OLD.rerun_of) THEN
    RAISE EXCEPTION 'The input and identity of a flow run are immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER workbench_flow_run_input_immutable BEFORE UPDATE OF workspace_id,id,actor_id,flow_id,version,input,idempotency_key,rerun_of
  ON workbench_flow_runs FOR EACH ROW EXECUTE FUNCTION reject_workbench_flow_input_change();
