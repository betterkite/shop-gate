CREATE TABLE workbench_automation_plans (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    name TEXT NOT NULL,
    flow_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 0),
    input TEXT NOT NULL,
    connection_id TEXT,
    schedule JSONB NOT NULL,
    next_at TIMESTAMPTZ(3),
    created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT wb_auto_plan_scope UNIQUE (workspace_id, id)
);
CREATE INDEX wb_auto_plan_due ON workbench_automation_plans (next_at, id);

CREATE TABLE workbench_automation_runs (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual')),
    trigger_key TEXT NOT NULL,
    scheduled_at TIMESTAMPTZ(3) NOT NULL,
    created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    status TEXT NOT NULL CHECK (status IN (
        'queued', 'tracking', 'ready', 'sending', 'completed', 'failed',
        'cancelled', 'interrupted', 'delivery_failed', 'delivery_unknown', 'skipped'
    )),
    flow_attempt INTEGER NOT NULL DEFAULT 1,
    flow_run_id TEXT,
    flow_status TEXT,
    output TEXT,
    receipt JSONB,
    events JSONB NOT NULL,
    available_at TIMESTAMPTZ(3) NOT NULL,
    lease_id TEXT,
    lease_until TIMESTAMPTZ(3),
    CONSTRAINT wb_auto_run_plan FOREIGN KEY (workspace_id, plan_id)
        REFERENCES workbench_automation_plans (workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT wb_auto_run_trigger UNIQUE (plan_id, trigger_key)
);
CREATE INDEX wb_auto_run_history ON workbench_automation_runs (workspace_id, plan_id, created_at, id);
CREATE INDEX wb_auto_run_due ON workbench_automation_runs (status, available_at, lease_until);
CREATE UNIQUE INDEX wb_auto_run_one_active ON workbench_automation_runs (plan_id)
    WHERE status IN ('queued', 'tracking', 'ready', 'sending', 'interrupted');
