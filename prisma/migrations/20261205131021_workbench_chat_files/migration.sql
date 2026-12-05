CREATE TABLE workbench_chat_files (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime TEXT NOT NULL CHECK (mime IN ('text/plain','text/csv','text/markdown','application/json')),
  content BYTEA NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 1048576),
  size_bytes INTEGER GENERATED ALWAYS AS (octet_length(content)) STORED,
  excerpt TEXT NOT NULL,
  clipped BOOLEAN NOT NULL,
  digest TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (workspace_id,actor_id,name,digest)
);

-- Existing turns and queued questions acquire an empty selection. Ordered descriptors
-- are frozen by the server and form part of the request's idempotency identity.
ALTER TABLE workbench_chat_turns ADD COLUMN attachments JSONB NOT NULL DEFAULT '[]'
  CHECK (jsonb_typeof(attachments)='array' AND jsonb_array_length(attachments)<=4);
ALTER TABLE workbench_chat_continuations ADD COLUMN attachments JSONB NOT NULL DEFAULT '[]'
  CHECK (jsonb_typeof(attachments)='array' AND jsonb_array_length(attachments)<=4);
