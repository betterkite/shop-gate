CREATE TABLE workbench_skill_candidates (
    workspace_id text NOT NULL,
    id text NOT NULL,
    skill_id text NOT NULL,
    sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    instructions text NOT NULL,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id,id),
    UNIQUE (workspace_id,created_by,sha256)
);
CREATE FUNCTION reject_workbench_skill_candidate_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Candidate snapshots are immutable';
END;
$$;
CREATE TRIGGER workbench_skill_candidate_immutable BEFORE UPDATE OR DELETE ON workbench_skill_candidates
    FOR EACH ROW EXECUTE FUNCTION reject_workbench_skill_candidate_change();

CREATE TABLE workbench_model_connections (
    workspace_id text NOT NULL,
    id text NOT NULL,
    model_id text NOT NULL,
    protocol text NOT NULL,
    wire_model text NOT NULL,
    sealed_key text,
    revision integer NOT NULL DEFAULT 1 CHECK(revision > 0),
    state text NOT NULL DEFAULT 'untested' CHECK(state IN ('untested','verified','disabled')),
    updated_by text NOT NULL,
    checked_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(workspace_id,id),
    UNIQUE(workspace_id,model_id),
    CHECK((state='disabled') = (sealed_key IS NULL))
);
