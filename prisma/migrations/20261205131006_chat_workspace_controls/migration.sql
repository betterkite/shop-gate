ALTER TABLE workbench_chats
  ADD COLUMN goal TEXT NOT NULL DEFAULT '',
  ADD COLUMN acceptance TEXT NOT NULL DEFAULT '',
  ADD COLUMN intent_revision INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN shared_id TEXT UNIQUE;

CREATE TABLE workbench_chat_continuations (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  question TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','submitted','withdrawn')),
  queued_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (workspace_id,actor_id,chat_id) REFERENCES workbench_chats(workspace_id,actor_id,id) ON DELETE CASCADE,
  UNIQUE(workspace_id,actor_id,chat_id,request_id)
);
CREATE INDEX workbench_chat_continuations_pending ON workbench_chat_continuations(workspace_id,actor_id,chat_id,queued_at,id) WHERE status='pending';
