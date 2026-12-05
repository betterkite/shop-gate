-- Fence concurrent checks of the same credential revision.
ALTER TABLE workbench_model_connections ADD COLUMN verification_id text;

-- Receipts retain public model attribution only. The operation ledger owns quota settlement.
CREATE TABLE workbench_model_connection_tests (
    workspace_id text NOT NULL,
    connection_id text NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    operation_id text PRIMARY KEY REFERENCES workbench_agent_operations(id),
    protocol text NOT NULL,
    wire_model text NOT NULL,
    reported_model text NOT NULL,
    tokens bigint NOT NULL CHECK (tokens >= 0),
    checked_at timestamptz NOT NULL,
    FOREIGN KEY (workspace_id,connection_id) REFERENCES workbench_model_connections(workspace_id,id)
);
CREATE INDEX workbench_model_connection_test_history ON workbench_model_connection_tests
    (workspace_id,connection_id,revision,checked_at DESC);

CREATE FUNCTION reject_workbench_model_connection_test_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Model connection test receipts are immutable';
END;
$$;
CREATE TRIGGER workbench_model_connection_test_immutable BEFORE UPDATE OR DELETE ON workbench_model_connection_tests
    FOR EACH ROW EXECUTE FUNCTION reject_workbench_model_connection_test_change();
