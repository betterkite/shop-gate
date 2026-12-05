-- ready_at remains the watchdog for the oldest active claim. The second clock
-- makes a free slot visible to node-aware workers while that lease is live.
ALTER TABLE workbench_flow_runs
  ADD COLUMN node_claims JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(node_claims) = 'array'),
  ADD COLUMN parallel_ready_at TIMESTAMPTZ(3);

CREATE INDEX workbench_flow_runs_node_queue
  ON workbench_flow_runs ((LEAST(ready_at, parallel_ready_at)), created_at, id)
  WHERE status IN ('pending', 'running');
