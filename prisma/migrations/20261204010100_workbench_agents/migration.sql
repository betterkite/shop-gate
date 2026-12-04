CREATE TABLE workbench_agents (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    draft JSONB NOT NULL CHECK (jsonb_typeof(draft) = 'object'),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    latest_version INTEGER NOT NULL DEFAULT 0 CHECK (latest_version >= 0),
    updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (workspace_id, id)
);

CREATE TABLE workbench_agent_releases (
    workspace_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 0),
    draft_revision INTEGER NOT NULL,
    definition JSONB NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
    published_by TEXT NOT NULL,
    published_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (workspace_id, agent_id, version),
    UNIQUE (workspace_id, agent_id, draft_revision),
    FOREIGN KEY (workspace_id, agent_id) REFERENCES workbench_agents(workspace_id, id)
);

CREATE FUNCTION reject_workbench_agent_release_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Published agent releases are immutable';
END;
$$;

CREATE TRIGGER workbench_agent_release_immutable
BEFORE UPDATE OR DELETE ON workbench_agent_releases
FOR EACH ROW EXECUTE FUNCTION reject_workbench_agent_release_change();

CREATE TABLE workbench_agent_operations (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    input_hash TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'accounting', 'complete', 'failed')),
    tokens BIGINT NOT NULL DEFAULT 0 CHECK (tokens >= 0),
    result_text TEXT,
    failure TEXT,
    started_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    finished_at TIMESTAMPTZ(3),
    UNIQUE (workspace_id, operation_id),
    FOREIGN KEY (workspace_id, agent_id, version)
        REFERENCES workbench_agent_releases(workspace_id, agent_id, version)
);

CREATE INDEX workbench_agent_operations_actor_state_time_idx
    ON workbench_agent_operations(actor_id, state, started_at);
