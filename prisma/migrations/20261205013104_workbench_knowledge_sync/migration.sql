CREATE TABLE workbench_wiki_bindings (
    workspace_id text NOT NULL,
    id text NOT NULL,
    agent_id text NOT NULL,
    branch_id text NOT NULL,
    branch_revision text NOT NULL,
    created_by text NOT NULL,
    next_check_at timestamptz NOT NULL DEFAULT now(),
    checked_at timestamptz,
    last_error text,
    lease_id text,
    lease_until timestamptz,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, agent_id, branch_id),
    FOREIGN KEY (workspace_id, agent_id) REFERENCES workbench_agents(workspace_id, id) ON DELETE CASCADE,
    CHECK ((lease_id IS NULL) = (lease_until IS NULL))
);
CREATE INDEX workbench_wiki_due ON workbench_wiki_bindings(next_check_at, id);

-- Readers see only complete scans. The queue and its pagination checkpoint survive worker restarts.
CREATE TABLE workbench_wiki_scan (
    workspace_id text NOT NULL,
    binding_id text NOT NULL,
    node_token text NOT NULL,
    parent_token text NOT NULL,
    title text NOT NULL,
    object_type text NOT NULL,
    pending boolean NOT NULL,
    page_tokens text[] NOT NULL DEFAULT '{}',
    PRIMARY KEY (workspace_id, binding_id, node_token),
    FOREIGN KEY (workspace_id, binding_id) REFERENCES workbench_wiki_bindings(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX workbench_wiki_pending ON workbench_wiki_scan(workspace_id, binding_id, node_token) WHERE pending;

CREATE TABLE workbench_wiki_nodes (
    workspace_id text NOT NULL,
    binding_id text NOT NULL,
    node_token text NOT NULL,
    parent_token text NOT NULL,
    title text NOT NULL,
    object_type text NOT NULL,
    PRIMARY KEY (workspace_id, binding_id, node_token),
    FOREIGN KEY (workspace_id, binding_id) REFERENCES workbench_wiki_bindings(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX workbench_wiki_children ON workbench_wiki_nodes(workspace_id, binding_id, parent_token);
