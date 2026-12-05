CREATE TABLE workbench_connections (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    catalog_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    label TEXT NOT NULL,
    adapter TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT true,
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    health TEXT NOT NULL DEFAULT 'unchecked' CHECK (health IN ('unchecked','configured','healthy','failed','unknown')),
    checked_at TIMESTAMPTZ(3),
    UNIQUE (workspace_id, catalog_id, revision),
    UNIQUE (workspace_id, id)
);

-- A claim is committed before an external effect. One immutable operation identity
-- also counts exactly one accepted attempt, including indeterminate deliveries.
CREATE TABLE workbench_connection_operations (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('read','deliver','discover')),
    input_hash TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','succeeded','failed','unknown')),
    result_text TEXT,
    inbox_text TEXT,
    created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    finished_at TIMESTAMPTZ(3),
    UNIQUE (workspace_id, operation_id),
    FOREIGN KEY (workspace_id, connection_id) REFERENCES workbench_connections(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX wbc_operations_recent ON workbench_connection_operations(workspace_id, created_at DESC);
CREATE INDEX wbc_operations_inbox ON workbench_connection_operations(workspace_id, created_at DESC) WHERE inbox_text IS NOT NULL;
