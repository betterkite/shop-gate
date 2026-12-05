CREATE TABLE workbench_flow_hooks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  flow_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('completed', 'failed', 'waiting')),
  assignee_id TEXT,
  connection_id TEXT,
  catalog_id TEXT,
  connection_revision TEXT,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((assignee_id IS NOT NULL AND connection_id IS NULL AND catalog_id IS NULL AND connection_revision IS NULL)
      OR (assignee_id IS NULL AND connection_id IS NOT NULL AND catalog_id IS NOT NULL AND connection_revision IS NOT NULL)),
  FOREIGN KEY (workspace_id, flow_id, version) REFERENCES workbench_flow_versions(workspace_id, flow_id, version),
  FOREIGN KEY (workspace_id, connection_id) REFERENCES workbench_connections(workspace_id, id),
  FOREIGN KEY (workspace_id, catalog_id, connection_revision) REFERENCES workbench_connections(workspace_id, catalog_id, revision)
);
CREATE UNIQUE INDEX workbench_hook_todo_rule ON workbench_flow_hooks(workspace_id, actor_id, flow_id, version, event_kind, assignee_id) WHERE assignee_id IS NOT NULL;
CREATE UNIQUE INDEX workbench_hook_notify_rule ON workbench_flow_hooks(workspace_id, actor_id, flow_id, version, event_kind, connection_id) WHERE connection_id IS NOT NULL;

CREATE INDEX workbench_hook_match ON workbench_flow_hooks(workspace_id, flow_id, version, actor_id, event_kind) WHERE enabled;

-- History always resolves to the exact rule that authorized it.
CREATE FUNCTION reject_workbench_hook_rebinding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.workspace_id,NEW.actor_id,NEW.flow_id,NEW.version,NEW.event_kind,NEW.assignee_id,
         NEW.connection_id,NEW.catalog_id,NEW.connection_revision)
     IS DISTINCT FROM ROW(OLD.id,OLD.workspace_id,OLD.actor_id,OLD.flow_id,OLD.version,OLD.event_kind,OLD.assignee_id,
         OLD.connection_id,OLD.catalog_id,OLD.connection_revision) THEN
    RAISE EXCEPTION 'Workflow hook binding is immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER workbench_hook_immutable BEFORE UPDATE OF id,workspace_id,actor_id,flow_id,version,event_kind,
  assignee_id,connection_id,catalog_id,connection_revision ON workbench_flow_hooks
  FOR EACH ROW EXECUTE FUNCTION reject_workbench_hook_rebinding();

CREATE TABLE workbench_hook_deliveries (
  id BIGSERIAL PRIMARY KEY,
  hook_id TEXT NOT NULL REFERENCES workbench_flow_hooks(id),
  source_event BIGINT NOT NULL REFERENCES workbench_flow_events(id),
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','todo','handled','sending','sent','skipped','failed','unknown')),
  reason TEXT NOT NULL DEFAULT '',
  receipt TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (hook_id, source_event),
  UNIQUE (hook_id, run_id, node_id)
);
CREATE INDEX workbench_hook_ready ON workbench_hook_deliveries(id) WHERE state = 'queued';
CREATE INDEX workbench_hook_sending ON workbench_hook_deliveries(updated_at) WHERE state IN ('sending','unknown');
CREATE INDEX workbench_hook_history ON workbench_hook_deliveries(hook_id, id DESC);

-- Capture only native flow events in the writer's transaction. No hook action
-- writes a flow event. A retry of a logical event retains its first receipt.
CREATE FUNCTION capture_workbench_flow_hook() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO workbench_hook_deliveries(hook_id, source_event, run_id, node_id)
  SELECT h.id, NEW.id, NEW.run_id, COALESCE(NEW.node_id, '')
    FROM workbench_flow_runs r JOIN workbench_flow_hooks h
      ON (h.workspace_id,h.flow_id,h.version,h.actor_id)=(r.workspace_id,r.flow_id,r.version,r.actor_id)
    WHERE r.workspace_id=NEW.workspace_id AND r.id=NEW.run_id
      AND h.enabled AND h.event_kind=NEW.status
    ORDER BY h.id FOR SHARE OF h
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
CREATE TRIGGER workbench_flow_hook_event AFTER INSERT ON workbench_flow_events
  FOR EACH ROW WHEN ((NEW.node_id IS NULL AND NEW.status IN ('completed','failed'))
    OR (NEW.node_id IS NOT NULL AND NEW.status='waiting'))
  EXECUTE FUNCTION capture_workbench_flow_hook();
