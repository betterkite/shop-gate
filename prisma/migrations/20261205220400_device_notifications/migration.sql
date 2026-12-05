CREATE TABLE workbench_push_devices (
    id text PRIMARY KEY,
    session_id text NOT NULL REFERENCES auth_sessions(id) ON DELETE CASCADE,
    actor_id text NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
    endpoint_ciphertext text NOT NULL
);
CREATE INDEX workbench_push_actor ON workbench_push_devices(actor_id);

CREATE TABLE workbench_push_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    device_id text NOT NULL REFERENCES workbench_push_devices(id) ON DELETE CASCADE,
    workspace_id text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('clarification','failure','image')),
    subject_id text NOT NULL,
    source_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    next_at timestamptz NOT NULL DEFAULT now(),
    attempts integer NOT NULL DEFAULT 0,
    UNIQUE(device_id,kind,source_id)
);
CREATE INDEX workbench_push_due ON workbench_push_events(next_at) WHERE attempts < 5;

CREATE FUNCTION wb_queue_device_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  actor text;
  ws text;
  subject text;
  source text;
BEGIN
  IF TG_ARGV[0] = 'clarification' THEN
    SELECT t.actor_id,t.workspace_id,t.chat_id INTO actor,ws,subject FROM workbench_chat_turns t WHERE t.id=NEW.turn_id;
  ELSIF TG_ARGV[0] = 'failure' THEN
    actor:=NEW.actor_id; ws:=NEW.workspace_id; subject:=NEW.chat_id;
  ELSE
    actor:=NEW.actor_id; ws:=NEW.workspace_id; subject:=NEW.id;
  END IF;
  source:=NEW.id::text;
  INSERT INTO workbench_push_events(device_id,workspace_id,kind,subject_id,source_id)
    SELECT d.id,ws,TG_ARGV[0],subject,source FROM workbench_push_devices d
    JOIN auth_sessions s ON s.id=d.session_id AND s.user_id=d.actor_id
    WHERE d.actor_id=actor AND s.expires_at > (now() AT TIME ZONE 'UTC') AND s.impersonated_by IS NULL
    ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;

CREATE TRIGGER wb_push_clarification AFTER INSERT ON workbench_chat_events
  FOR EACH ROW WHEN (NEW.kind='clarification') EXECUTE FUNCTION wb_queue_device_event('clarification');
CREATE TRIGGER wb_push_chat_failure AFTER UPDATE OF status ON workbench_chat_turns
  FOR EACH ROW WHEN (NEW.status='failed' AND OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION wb_queue_device_event('failure');
CREATE TRIGGER wb_push_image AFTER UPDATE OF state ON workbench_image_plans
  FOR EACH ROW WHEN (NEW.state='complete' AND OLD.state IS DISTINCT FROM NEW.state) EXECUTE FUNCTION wb_queue_device_event('image');
