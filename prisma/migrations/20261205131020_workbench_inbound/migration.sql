-- Native callback registrations and member-approved routes have separate lifetimes.
CREATE TABLE workbench_inbound_channels (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('feishu','wxwork')),
  tenant_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  sealed_keys TEXT NOT NULL,
  source_tag TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  enabled BOOLEAN NOT NULL DEFAULT true,
  verified_at TIMESTAMPTZ,
  UNIQUE (workspace_id, provider, tenant_id, app_id),
  UNIQUE (provider, tenant_id, app_id, source_tag),
  UNIQUE (workspace_id, id)
);

CREATE TABLE workbench_inbound_routes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  chat_id TEXT,
  state TEXT NOT NULL DEFAULT 'invited' CHECK (state IN ('invited','active','revoked')),
  CHECK (state <> 'active' OR chat_id IS NOT NULL),
  UNIQUE (channel_id, id),
  FOREIGN KEY (workspace_id, channel_id) REFERENCES workbench_inbound_channels(workspace_id, id),
  FOREIGN KEY (workspace_id, connection_id) REFERENCES workbench_connections(workspace_id, id),
  FOREIGN KEY (workspace_id, actor_id, chat_id) REFERENCES workbench_chats(workspace_id, actor_id, id) ON DELETE SET NULL (chat_id)
);
-- Retaining an inbound deduplication key must not prevent expiry of a private chat.
-- The FK drops only the chat reference; the member must consent to a new binding.
CREATE FUNCTION wb_revoke_expired_inbound_route() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.state := 'revoked';
  RETURN NEW;
END; $$;
CREATE TRIGGER wb_inbound_chat_expired BEFORE UPDATE OF chat_id ON workbench_inbound_routes
  FOR EACH ROW WHEN (OLD.chat_id IS NOT NULL AND NEW.chat_id IS NULL)
  EXECUTE FUNCTION wb_revoke_expired_inbound_route();

CREATE UNIQUE INDEX workbench_inbound_mapped_sender
  ON workbench_inbound_routes(channel_id, room_id, sender_id) WHERE state <> 'revoked';

-- Only admitted messages are recorded. Keep their native IDs after disabling a route or rotating keys.
CREATE TABLE workbench_inbound_messages (
  seq BIGSERIAL PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  channel_id TEXT NOT NULL REFERENCES workbench_inbound_channels(id),
  route_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  question TEXT,
  turn_id TEXT REFERENCES workbench_chat_turns(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received','waiting','sent','failed','unknown','stopped')),
  detail TEXT,
  acknowledged_at TIMESTAMPTZ,
  claim_id TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  stop_requested BOOLEAN NOT NULL DEFAULT false,
  available_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (channel_id, message_id),
  FOREIGN KEY (channel_id, route_id) REFERENCES workbench_inbound_routes(channel_id, id)
);
CREATE INDEX workbench_inbound_ready ON workbench_inbound_messages(status, available_at, seq)
  WHERE status IN ('received','waiting');
CREATE INDEX workbench_inbound_route_messages ON workbench_inbound_messages(route_id, seq DESC);
CREATE INDEX workbench_inbound_open_notices ON workbench_inbound_messages(channel_id, seq DESC)
  WHERE status IN ('failed','unknown') AND acknowledged_at IS NULL;

-- A provider may wrap the same message in more than one event envelope.
CREATE TABLE workbench_inbound_event_ids (
  channel_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (channel_id,event_id),
  FOREIGN KEY (channel_id,message_id) REFERENCES workbench_inbound_messages(channel_id,message_id)
);
