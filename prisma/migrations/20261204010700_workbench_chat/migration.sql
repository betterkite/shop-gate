CREATE TABLE workbench_chats (
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  agent_name TEXT NOT NULL,
  title TEXT NOT NULL,
  turn_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, actor_id, id)
);
CREATE INDEX workbench_chats_history ON workbench_chats(workspace_id, actor_id, updated_at, id);

CREATE TABLE workbench_chat_turns (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  request_id TEXT NOT NULL,
  question TEXT NOT NULL,
  context TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','cancelled')),
  answer TEXT,
  error TEXT,
  claim_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at TIMESTAMPTZ(3),
  UNIQUE (workspace_id, actor_id, chat_id, seq),
  UNIQUE (workspace_id, actor_id, chat_id, request_id),
  FOREIGN KEY (workspace_id, actor_id, chat_id) REFERENCES workbench_chats(workspace_id, actor_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  CHECK ((status = 'completed') = (answer IS NOT NULL)),
  CHECK ((status IN ('completed','failed','cancelled')) = (finished_at IS NOT NULL))
);
CREATE UNIQUE INDEX workbench_chat_one_open ON workbench_chat_turns(workspace_id, actor_id, chat_id)
  WHERE status IN ('queued','running');
CREATE INDEX workbench_chat_queue ON workbench_chat_turns(status, available_at, id);
