CREATE TABLE workbench_chat_handoffs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  recipient_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  request_hash TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_version INTEGER NOT NULL CHECK (agent_version > 0),
  goal TEXT NOT NULL, next_step TEXT NOT NULL, acceptance TEXT NOT NULL,
  evidence JSONB NOT NULL CHECK (jsonb_typeof(evidence) = 'array' AND jsonb_array_length(evidence) <= 2),
  pins JSONB NOT NULL CHECK (jsonb_typeof(pins) = 'array' AND jsonb_array_length(pins) <= 3),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'revoked')),
  destination_chat_id TEXT, accepted_at TIMESTAMPTZ(3),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMPTZ(3) NOT NULL,
  CHECK (sender_id <> recipient_id AND expires_at > created_at),
  CHECK ((state = 'accepted') = (destination_chat_id IS NOT NULL)),
  CHECK ((state = 'accepted') = (accepted_at IS NOT NULL))
);
CREATE INDEX workbench_chat_handoff_recipient ON workbench_chat_handoffs(workspace_id,recipient_id,state,expires_at);
CREATE INDEX workbench_chat_handoff_sender ON workbench_chat_handoffs(workspace_id,sender_id,created_at DESC);
