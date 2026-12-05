CREATE TABLE workbench_image_bill_settlements (
  plan_id text PRIMARY KEY,
  workspace_id text NOT NULL,
  actor_id text NOT NULL,
  provider text NOT NULL,
  provider_binding text NOT NULL,
  bill_line text NOT NULL CHECK (char_length(bill_line) BETWEEN 1 AND 160),
  evidence text NOT NULL CHECK (char_length(evidence) BETWEEN 1 AND 600),
  actual_cents integer NOT NULL CHECK (actual_cents >= 0),
  reviewed_by text NOT NULL,
  reviewed_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (workspace_id, actor_id, plan_id)
    REFERENCES workbench_image_plans(workspace_id, actor_id, id) ON DELETE CASCADE,
  UNIQUE (workspace_id, provider, provider_binding, bill_line)
);

CREATE INDEX workbench_image_bill_history
  ON workbench_image_bill_settlements(workspace_id, reviewed_at DESC, plan_id);

-- Late provider receipts corroborate or dispute a manual charge without replacing it.
CREATE TABLE workbench_image_bill_provider_receipts (
  plan_id text NOT NULL REFERENCES workbench_image_bill_settlements(plan_id) ON DELETE CASCADE,
  receipt_id text NOT NULL,
  reported_cents integer NOT NULL CHECK (reported_cents >= 0),
  observed_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (plan_id, receipt_id, reported_cents)
);
