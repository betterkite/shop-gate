CREATE TABLE workbench_image_references (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    actor_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
    mime TEXT NOT NULL CHECK (mime IN ('image/jpeg', 'image/png')),
    width INTEGER NOT NULL CHECK (width BETWEEN 1 AND 4096),
    height INTEGER NOT NULL CHECK (height BETWEEN 1 AND 4096),
    content BYTEA NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 16777216),
    size_bytes INTEGER GENERATED ALWAYS AS (octet_length(content)) STORED,
    digest TEXT NOT NULL,
    created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (workspace_id, actor_id, digest)
);

CREATE TABLE workbench_image_plans (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    actor_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
    series_id TEXT NOT NULL,
    parent_id TEXT,
    tool_key TEXT,
    next_check_at TIMESTAMPTZ(3),
    check_attempts INTEGER NOT NULL DEFAULT 0,
    version INTEGER CHECK (version > 0),
    purpose TEXT NOT NULL CHECK (purpose IN ('listing', 'detail', 'scene')),
    instructions TEXT NOT NULL,
    prompt TEXT NOT NULL,
    size TEXT NOT NULL CHECK (size IN ('1024x1024', '1024x1536', '1536x1024')),
    reference_ids TEXT[] NOT NULL CHECK (cardinality(reference_ids) BETWEEN 0 AND 4),
    model TEXT NOT NULL,
    estimate_cents INTEGER NOT NULL CHECK (estimate_cents >= 0),
    cap_cents INTEGER NOT NULL CHECK (cap_cents > 0 AND cap_cents >= estimate_cents),
    actual_cents INTEGER CHECK (actual_cents >= 0),
    receipt_id TEXT,
    disputed_cents INTEGER CHECK (disputed_cents > cap_cents),
    disputed_receipt TEXT,
    state TEXT NOT NULL DEFAULT 'quoted' CHECK (state IN ('quoted', 'running', 'complete', 'failed', 'unknown')),
    message TEXT,
    result BYTEA CHECK (octet_length(result) BETWEEN 1 AND 8388608),
    created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMPTZ(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP + INTERVAL '15 minutes'),
    confirmed_at TIMESTAMPTZ(3),
    UNIQUE (workspace_id, actor_id, id),
    FOREIGN KEY (workspace_id, actor_id, parent_id) REFERENCES workbench_image_plans(workspace_id, actor_id, id),
    UNIQUE (series_id, version),
    UNIQUE (workspace_id, actor_id, tool_key),
    UNIQUE (receipt_id),
    CHECK ((disputed_cents IS NULL) = (disputed_receipt IS NULL)),
    CHECK (actual_cents IS NULL OR actual_cents <= cap_cents),
    CHECK ((actual_cents IS NULL) = (receipt_id IS NULL)),
    CHECK ((state = 'complete') = (result IS NOT NULL)),
    CHECK ((state = 'complete') = (version IS NOT NULL)),
    CHECK ((state = 'quoted') = (confirmed_at IS NULL))
);

CREATE INDEX workbench_image_plans_check_idx ON workbench_image_plans(next_check_at, id) WHERE confirmed_at IS NOT NULL AND (actual_cents IS NULL OR state IN ('running', 'unknown'));
CREATE INDEX workbench_image_plans_owner_idx ON workbench_image_plans(workspace_id, actor_id, created_at DESC, id);
CREATE INDEX workbench_image_plans_workspace_budget_idx ON workbench_image_plans(workspace_id, confirmed_at) WHERE confirmed_at IS NOT NULL;
CREATE INDEX workbench_image_plans_actor_budget_idx ON workbench_image_plans(actor_id, confirmed_at) WHERE confirmed_at IS NOT NULL;
