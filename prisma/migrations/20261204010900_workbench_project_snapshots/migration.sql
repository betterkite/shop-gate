CREATE TABLE workbench_project_snapshots (
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  creator_id TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  body_sha256 TEXT NOT NULL CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMPTZ(3) NOT NULL,
  revoked_at TIMESTAMPTZ(3),
  PRIMARY KEY (project_id,id),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '720 hours'),
  CHECK (project_id NOT LIKE 'account:%' AND creator_id <> recipient_id)
);
CREATE INDEX workbench_project_snapshots_creator ON workbench_project_snapshots(project_id, creator_id, created_at);
CREATE INDEX workbench_project_snapshots_recipient ON workbench_project_snapshots(project_id, recipient_id, created_at);
