CREATE TABLE workbench_studio_apps (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  source JSONB NOT NULL CHECK (jsonb_typeof(source) = 'object'),
  head INTEGER NOT NULL DEFAULT 1 CHECK (head > 0),
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, id),
  CHECK (workspace_id = 'account:' || owner_id OR (project_id IS NOT NULL AND workspace_id = project_id))
);
CREATE INDEX workbench_studio_owner ON workbench_studio_apps(workspace_id, owner_id, updated_at DESC, id);

CREATE TABLE workbench_studio_versions (
  workspace_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 100),
  bundle JSONB NOT NULL CHECK (jsonb_typeof(bundle->'files') = 'array' AND jsonb_array_length(bundle->'files') BETWEEN 1 AND 24),
  restored_from INTEGER CHECK (restored_from > 0 AND restored_from < version),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, app_id, version),
  FOREIGN KEY (workspace_id, app_id) REFERENCES workbench_studio_apps(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, app_id, restored_from) REFERENCES workbench_studio_versions(workspace_id, app_id, version)
);
ALTER TABLE workbench_studio_apps ADD CONSTRAINT workbench_studio_head
  FOREIGN KEY (workspace_id,id,head) REFERENCES workbench_studio_versions(workspace_id,app_id,version)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE workbench_studio_shares (
  workspace_id TEXT NOT NULL CHECK (workspace_id NOT LIKE 'account:%'),
  app_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version INTEGER NOT NULL,
  published_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at TIMESTAMPTZ(3),
  PRIMARY KEY (workspace_id,id),
  FOREIGN KEY (workspace_id,app_id,version) REFERENCES workbench_studio_versions(workspace_id,app_id,version) ON DELETE CASCADE
);
CREATE UNIQUE INDEX workbench_studio_active_publication ON workbench_studio_shares(workspace_id,app_id) WHERE revoked_at IS NULL;
