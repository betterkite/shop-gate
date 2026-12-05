BEGIN;

ALTER TABLE workbench_inbound_channels ADD COLUMN sealed_reply_secret TEXT;
ALTER TABLE workbench_inbound_routes ALTER COLUMN connection_id DROP NOT NULL;

-- Old consent named a separate webhook. Keep its audit history but require a new invitation
-- and the member's own approval before allowing the application's native reply.
UPDATE workbench_inbound_routes SET state='revoked' WHERE connection_id IS NOT NULL;
UPDATE workbench_chat_turns t SET status='cancelled',claim_id=NULL,finished_at=CURRENT_TIMESTAMP
FROM workbench_inbound_messages m JOIN workbench_inbound_routes r ON r.id=m.route_id
WHERE r.connection_id IS NOT NULL AND m.status IN ('received','waiting')
  AND (t.workspace_id,t.actor_id,t.chat_id,t.request_id)=(r.workspace_id,r.actor_id,r.chat_id,m.id)
  AND t.status IN ('queued','running');
WITH legacy AS (
  SELECT m.id,o.status FROM workbench_inbound_messages m JOIN workbench_inbound_routes r ON r.id=m.route_id
  LEFT JOIN workbench_connection_operations o ON o.workspace_id=r.workspace_id AND o.actor_id=r.actor_id
    AND o.connection_id=r.connection_id AND o.kind='deliver' AND o.operation_id='inbound-reply:'||m.id
  WHERE r.connection_id IS NOT NULL AND m.status IN ('received','waiting')
)
UPDATE workbench_inbound_messages m SET status=CASE WHEN legacy.status='succeeded' THEN 'sent'
    WHEN legacy.status='failed' THEN 'failed' WHEN legacy.status IS NOT NULL THEN 'unknown' ELSE 'stopped' END,
  detail='旧版出站绑定已停用，请核对原投递记录并重新授权原会话回信。',question=NULL,
  claim_id=NULL,stop_requested=true FROM legacy WHERE legacy.id=m.id;
ALTER TABLE workbench_inbound_routes ADD CHECK (connection_id IS NULL OR state='revoked');

CREATE TABLE workbench_inbound_replies (
  message_id TEXT PRIMARY KEY REFERENCES workbench_inbound_messages(id),
  status TEXT NOT NULL CHECK (status IN ('pending','sent','failed','unknown')),
  receipt TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ((status='sent')=(receipt IS NOT NULL))
);

COMMIT;
