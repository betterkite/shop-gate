CREATE TABLE workbench_agent_turn_budgets (
  id text PRIMARY KEY,
  workspace_id text NOT NULL, actor_id text NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  agent_id text NOT NULL, version integer NOT NULL, turn_key text NOT NULL,
  cap_cents integer NOT NULL CHECK (cap_cents >= 0),
  remaining_cents integer NOT NULL CHECK (remaining_cents BETWEEN 0 AND cap_cents),
  rates jsonb NOT NULL,
  UNIQUE(workspace_id,actor_id,agent_id,version,turn_key)
);
ALTER TABLE workbench_agent_operations ADD COLUMN turn_budget_id text REFERENCES workbench_agent_turn_budgets(id);
ALTER TABLE workbench_image_plans ADD COLUMN budget_operation_id text REFERENCES workbench_agent_operations(id);
CREATE TABLE workbench_agent_turn_charges (
  operation_id text NOT NULL REFERENCES workbench_agent_operations(id) ON DELETE CASCADE,
  attempt_key text NOT NULL,
  held_cents integer NOT NULL CHECK (held_cents >= 0),
  actual_cents integer CHECK (actual_cents BETWEEN 0 AND held_cents),
  PRIMARY KEY(operation_id,attempt_key)
);

-- All amounts round up to a whole fen per attempt. Rates are yuan per million tokens.
CREATE FUNCTION wb_turn_text_price(rate jsonb, inputs integer, outputs integer, hits integer)
RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(rate->'input')='number' AND jsonb_typeof(rate->'output')='number'
    AND jsonb_typeof(rate->'cached')='number' AND inputs >= 0 AND outputs >= 0
    AND (hits IS NULL OR hits BETWEEN 0 AND inputs)
    AND least((rate->>'input')::numeric,(rate->>'cached')::numeric,(rate->>'output')::numeric)>=0
    THEN ceil((outputs*(rate->>'output')::numeric + CASE WHEN hits IS NULL
      THEN inputs*greatest((rate->>'input')::numeric,(rate->>'cached')::numeric)
      ELSE (inputs-hits)*(rate->>'input')::numeric + hits*(rate->>'cached')::numeric END)/10000) END
$$;
