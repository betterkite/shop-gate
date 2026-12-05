CREATE TABLE workbench_chat_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  turn_id text NOT NULL REFERENCES workbench_chat_turns(id) ON DELETE CASCADE,
  round integer NOT NULL CHECK (round BETWEEN 0 AND 2),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload)='object' AND octet_length(payload::text)<=65536),
  kind text GENERATED ALWAYS AS (payload->>'type') STORED NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX workbench_chat_event_cursor ON workbench_chat_events(turn_id,id);
CREATE UNIQUE INDEX workbench_chat_event_decision ON workbench_chat_events(turn_id,round,kind)
  WHERE kind IN ('clarification','reply','redo');
