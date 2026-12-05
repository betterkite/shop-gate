CREATE TABLE workbench_space_policies (
  workspace_id text PRIMARY KEY,
  revision integer NOT NULL CHECK (revision > 0),
  monthly_tokens bigint CHECK (monthly_tokens >= 0),
  monthly_image_cents bigint CHECK (monthly_image_cents >= 0),
  storage_bytes bigint CHECK (storage_bytes >= 0),
  private_chat_days integer CHECK (private_chat_days BETWEEN 7 AND 3650),
  rates jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(rates)='object'),
  updated_by text NOT NULL,
  updated_at timestamptz(3) NOT NULL DEFAULT now()
);

ALTER TABLE workbench_agent_operations ADD COLUMN planned_tokens bigint NOT NULL DEFAULT 66048,
  ADD COLUMN rate_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE INDEX workbench_agents_space_month ON workbench_agent_operations(workspace_id,started_at);
CREATE INDEX workbench_images_space_month ON workbench_image_plans(workspace_id,confirmed_at);

CREATE FUNCTION wb_month_start() RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT date_trunc('month', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
$$;

CREATE FUNCTION wb_monthly_tokens(ws text) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT COALESCE(sum(CASE WHEN state='running' THEN GREATEST(tokens,planned_tokens) ELSE tokens END),0)::bigint
  FROM workbench_agent_operations WHERE workspace_id=ws AND started_at>=wb_month_start()
$$;

CREATE FUNCTION wb_monthly_images(ws text) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT COALESCE(sum(COALESCE(actual_cents,cap_cents)),0)::bigint
  FROM workbench_image_plans WHERE workspace_id=ws AND confirmed_at>=wb_month_start()
$$;

-- A confirmed image has already incurred a possible external charge. Hold room for the
-- maximum accepted output before submitting. Completing or reconciling it can then settle.
CREATE FUNCTION wb_image_storage(confirmed timestamptz, state text, result bytea) RETURNS bigint
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN result IS NOT NULL THEN octet_length(result)
    WHEN confirmed IS NOT NULL AND state IN ('running','unknown') THEN 8388608 ELSE 0 END::bigint
$$;
CREATE FUNCTION wb_space_storage(ws text) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT
    (SELECT COALESCE(sum(octet_length(body)),0) FROM workbench_library_versions WHERE workspace_id=ws) +
    (SELECT COALESCE(sum(octet_length(bundle::text)),0) FROM workbench_studio_versions WHERE workspace_id=ws) +
    (SELECT COALESCE(sum(size_bytes),0) FROM workbench_chat_files WHERE workspace_id=ws) +
    (SELECT COALESCE(sum(size_bytes),0) FROM workbench_image_references WHERE workspace_id=ws) +
    (SELECT COALESCE(sum(wb_image_storage(confirmed_at,state,result)),0) FROM workbench_image_plans WHERE workspace_id=ws)
$$;

CREATE FUNCTION wb_budget_model_start() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ceiling bigint;
BEGIN
  SELECT COALESCE((definition->'budget'->>'inputTokens')::bigint,64000)
       + COALESCE((definition->'budget'->>'outputTokens')::bigint,2048)
  INTO NEW.planned_tokens FROM workbench_agent_releases
  WHERE workspace_id=NEW.workspace_id AND agent_id=NEW.agent_id AND version=NEW.version;
  SELECT monthly_tokens,rates INTO ceiling,NEW.rate_snapshot FROM workbench_space_policies WHERE workspace_id=NEW.workspace_id FOR UPDATE;
  NEW.rate_snapshot := COALESCE(NEW.rate_snapshot,'{}'::jsonb);
  IF ceiling IS NOT NULL AND NOT EXISTS (SELECT FROM workbench_agent_operations
       WHERE workspace_id=NEW.workspace_id AND operation_id=NEW.operation_id)
     AND wb_monthly_tokens(NEW.workspace_id)+NEW.planned_tokens>ceiling THEN
    RAISE EXCEPTION USING ERRCODE='SG101',MESSAGE='Workspace monthly model budget exhausted';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER wb_model_budget BEFORE INSERT ON workbench_agent_operations
  FOR EACH ROW EXECUTE FUNCTION wb_budget_model_start();

CREATE FUNCTION wb_space_asset_limit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cap workbench_space_policies; added bigint; previous bigint := 0;
BEGIN
  SELECT * INTO cap FROM workbench_space_policies WHERE workspace_id=NEW.workspace_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='workbench_image_plans' THEN
    IF TG_OP='UPDATE' THEN
      previous := wb_image_storage(OLD.confirmed_at,OLD.state,OLD.result);
      IF OLD.confirmed_at IS NULL AND NEW.confirmed_at IS NOT NULL AND cap.monthly_image_cents IS NOT NULL
         AND wb_monthly_images(NEW.workspace_id)+NEW.cap_cents>cap.monthly_image_cents THEN
        RAISE EXCEPTION USING ERRCODE='SG102',MESSAGE='Workspace monthly image budget exhausted';
      END IF;
    END IF;
    added := wb_image_storage(NEW.confirmed_at,NEW.state,NEW.result)-previous;
  ELSIF TG_TABLE_NAME IN ('workbench_image_references','workbench_chat_files') THEN added := octet_length(NEW.content);
  ELSIF TG_TABLE_NAME='workbench_studio_versions' THEN added := octet_length(NEW.bundle::text);
  ELSE added := octet_length(NEW.body); END IF;
  IF added>0 AND cap.storage_bytes IS NOT NULL AND wb_space_storage(NEW.workspace_id)+added>cap.storage_bytes THEN
    RAISE EXCEPTION USING ERRCODE='SG103',MESSAGE='Workspace asset storage exhausted';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER wb_image_space_budget BEFORE INSERT OR UPDATE OF confirmed_at,state,result ON workbench_image_plans
  FOR EACH ROW EXECUTE FUNCTION wb_space_asset_limit();
CREATE TRIGGER wb_reference_space_budget BEFORE INSERT ON workbench_image_references FOR EACH ROW EXECUTE FUNCTION wb_space_asset_limit();
CREATE TRIGGER wb_library_space_budget BEFORE INSERT ON workbench_library_versions FOR EACH ROW EXECUTE FUNCTION wb_space_asset_limit();
CREATE TRIGGER wb_studio_space_budget BEFORE INSERT ON workbench_studio_versions FOR EACH ROW EXECUTE FUNCTION wb_space_asset_limit();

CREATE TABLE workbench_policy_history (
  workspace_id text NOT NULL, revision integer NOT NULL, policy jsonb NOT NULL,
  PRIMARY KEY(workspace_id,revision)
);
CREATE FUNCTION wb_record_policy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO workbench_policy_history VALUES(NEW.workspace_id,NEW.revision,to_jsonb(NEW));
  RETURN NEW;
END; $$;
CREATE TRIGGER wb_policy_history AFTER INSERT OR UPDATE ON workbench_space_policies
  FOR EACH ROW EXECUTE FUNCTION wb_record_policy();
CREATE TABLE workbench_retention_receipts (
  workspace_id text NOT NULL,chat_id text NOT NULL,revision integer NOT NULL,removed_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,chat_id)
);

CREATE TRIGGER wb_chat_file_space_budget BEFORE INSERT ON workbench_chat_files FOR EACH ROW EXECUTE FUNCTION wb_space_asset_limit();
