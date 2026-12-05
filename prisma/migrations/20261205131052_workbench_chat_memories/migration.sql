CREATE TABLE workbench_chat_memory_settings (
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  enabled_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id,actor_id,chat_id),
  FOREIGN KEY (workspace_id,actor_id,chat_id) REFERENCES workbench_chats(workspace_id,actor_id,id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX workbench_chat_memory_source_agent ON workbench_chats(workspace_id,actor_id,id,agent_id);
CREATE UNIQUE INDEX workbench_chat_memory_source_turn ON workbench_chat_turns(workspace_id,actor_id,chat_id,id);

-- These are explicitly authored chat preferences. No external memory is copied.
CREATE TABLE workbench_chat_memories (
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  preference_key TEXT NOT NULL,
  value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 512),
  id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  source_chat_id TEXT NOT NULL,
  source_turn_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id,actor_id,agent_id,id),
  FOREIGN KEY (workspace_id,actor_id,source_chat_id,agent_id)
    REFERENCES workbench_chats(workspace_id,actor_id,id,agent_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,actor_id,source_chat_id,source_turn_id)
    REFERENCES workbench_chat_turns(workspace_id,actor_id,chat_id,id) ON DELETE CASCADE
);

-- Prevent a delayed create request from resurrecting an erased preference.
-- Keep only its operation identifier and revision, without value or source.
CREATE TABLE workbench_chat_memory_deletions (
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (workspace_id,actor_id,agent_id,id)
);
