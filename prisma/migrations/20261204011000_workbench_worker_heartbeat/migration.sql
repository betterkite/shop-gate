CREATE TABLE workbench_worker_health (
  lane text PRIMARY KEY,
  checked_at timestamptz(3) NOT NULL DEFAULT now()
);
