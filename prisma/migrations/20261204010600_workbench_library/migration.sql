CREATE TABLE workbench_library_items (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('note', 'document')),
    filename TEXT,
    latest_version INTEGER NOT NULL DEFAULT 1 CHECK (latest_version > 0),
    published_version INTEGER CHECK (published_version BETWEEN 1 AND latest_version),
    PRIMARY KEY (workspace_id, id),
    CHECK ((kind = 'document') = (filename IS NOT NULL))
);

CREATE TABLE workbench_library_versions (
    workspace_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 0),
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    author TEXT NOT NULL,
    created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (workspace_id, item_id, version),
    FOREIGN KEY (workspace_id, item_id) REFERENCES workbench_library_items(workspace_id, id)
        ON DELETE CASCADE ON UPDATE RESTRICT
);

CREATE TABLE workbench_library_decisions (
    workspace_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('review', 'publish')),
    actor TEXT NOT NULL,
    created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (workspace_id, item_id, version, action),
    FOREIGN KEY (workspace_id, item_id, version) REFERENCES workbench_library_versions(workspace_id, item_id, version)
        ON DELETE CASCADE ON UPDATE RESTRICT
);

-- Draft edits append a version. Review and publication append separate decisions.
CREATE FUNCTION workbench_library_reject_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Library revisions and decisions are immutable';
END;
$$;
CREATE TRIGGER workbench_library_version_immutable BEFORE UPDATE ON workbench_library_versions
    FOR EACH ROW EXECUTE FUNCTION workbench_library_reject_update();
CREATE TRIGGER workbench_library_decision_immutable BEFORE UPDATE ON workbench_library_decisions
    FOR EACH ROW EXECUTE FUNCTION workbench_library_reject_update();
