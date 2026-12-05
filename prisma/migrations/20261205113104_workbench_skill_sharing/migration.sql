-- A digest addresses the whole published archive, including its auxiliary resources.
CREATE TABLE workbench_skill_packages (
    sha256 text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    archive bytea NOT NULL CHECK (octet_length(archive) BETWEEN 1 AND 5242880),
    markdown text NOT NULL
);
CREATE TABLE workbench_skill_shares (
    id text PRIMARY KEY,
    origin_workspace text NOT NULL,
    target_workspace text NOT NULL CHECK (target_workspace <> origin_workspace),
    skill_id text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    version_label text NOT NULL,
    title text NOT NULL,
    sha256 text NOT NULL REFERENCES workbench_skill_packages(sha256),
    shared_by text NOT NULL,
    shared_at timestamptz NOT NULL DEFAULT now(),
    revoked_by text,
    revoked_at timestamptz,
    CHECK ((revoked_by IS NULL) = (revoked_at IS NULL)),
    UNIQUE(target_workspace, id)
);
CREATE UNIQUE INDEX workbench_skill_active_offer ON workbench_skill_shares
    (origin_workspace, target_workspace, skill_id, version, sha256) WHERE revoked_at IS NULL;
CREATE INDEX workbench_skill_incoming ON workbench_skill_shares(target_workspace, shared_at DESC, id);
CREATE INDEX workbench_skill_outgoing ON workbench_skill_shares(origin_workspace, shared_at DESC, id);

CREATE TABLE workbench_skill_imports (
    workspace_id text NOT NULL,
    share_id text NOT NULL,
    item_id text NOT NULL,
    item_version integer NOT NULL DEFAULT 1 CHECK (item_version = 1),
    imported_by text NOT NULL,
    imported_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(workspace_id, share_id),
    UNIQUE(workspace_id, item_id),
    FOREIGN KEY(workspace_id, share_id) REFERENCES workbench_skill_shares(target_workspace, id),
    FOREIGN KEY(workspace_id, item_id, item_version) REFERENCES workbench_library_versions(workspace_id, item_id, version)
);

CREATE FUNCTION protect_workbench_skill_share() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'workbench_skill_shares' AND TG_OP = 'UPDATE' THEN
        IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL AND NEW.revoked_by IS NOT NULL
           AND (to_jsonb(OLD) - 'revoked_at' - 'revoked_by') = (to_jsonb(NEW) - 'revoked_at' - 'revoked_by') THEN
            RETURN NEW;
        END IF;
    END IF;
    RAISE EXCEPTION 'Imported skill packages, grants and receipts are immutable';
END;
$$;
CREATE TRIGGER workbench_skill_package_immutable BEFORE UPDATE OR DELETE ON workbench_skill_packages
    FOR EACH ROW EXECUTE FUNCTION protect_workbench_skill_share();
CREATE TRIGGER workbench_skill_share_immutable BEFORE UPDATE OR DELETE ON workbench_skill_shares
    FOR EACH ROW EXECUTE FUNCTION protect_workbench_skill_share();
CREATE TRIGGER workbench_skill_import_immutable BEFORE UPDATE OR DELETE ON workbench_skill_imports
    FOR EACH ROW EXECUTE FUNCTION protect_workbench_skill_share();

CREATE FUNCTION protect_workbench_imported_skill_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM workbench_skill_imports WHERE workspace_id = OLD.workspace_id AND item_id = OLD.id) THEN
        IF TG_OP = 'UPDATE' THEN
            IF OLD.published_version IS NULL AND NEW.published_version = 1
               AND (to_jsonb(OLD) - 'published_version') = (to_jsonb(NEW) - 'published_version') THEN
                RETURN NEW;
            END IF;
        END IF;
        RAISE EXCEPTION 'Imported skill library items are immutable';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER workbench_skill_library_immutable BEFORE UPDATE OR DELETE ON workbench_library_items
    FOR EACH ROW WHEN (OLD.id LIKE 'shared-skill-%') EXECUTE FUNCTION protect_workbench_imported_skill_item();
