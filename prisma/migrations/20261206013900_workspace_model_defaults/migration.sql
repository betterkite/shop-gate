CREATE TABLE workbench_workspace_model_defaults (
  workspace_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision > 0),
  text_choice JSONB CHECK (jsonb_typeof(text_choice) = 'object'),
  compression TEXT NOT NULL CHECK (compression IN ('off', 'balanced', 'early')),
  image_choice JSONB CHECK (jsonb_typeof(image_choice) = 'object'),
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Older official requests always sent low quality. The gateway never accepted a quality parameter.
ALTER TABLE workbench_image_plans ADD COLUMN image_quality TEXT,
  ADD COLUMN defaults_revision INTEGER CHECK (defaults_revision >= 0),
  ADD CONSTRAINT workbench_image_plan_supported_quality CHECK (
    image_quality IS NULL OR
    (provider = 'openai-images' AND image_quality IN ('low', 'medium', 'high')) OR
    (provider = 'gateway-v1' AND image_quality = 'provider')
  );

-- Receipt and budget updates do not touch the quoted request. Legacy binding repair remains possible.
CREATE FUNCTION wb_preserve_confirmed_image_quote() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Confirmed image quote is immutable' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER wb_confirmed_image_quote BEFORE UPDATE OF provider, model, image_quality, size,
  estimate_cents, cap_cents, defaults_revision ON workbench_image_plans
  FOR EACH ROW WHEN ((OLD.confirmed_at IS NOT NULL OR NEW.confirmed_at IS NOT NULL) AND
    (OLD.provider, OLD.model, OLD.image_quality, OLD.size, OLD.estimate_cents, OLD.cap_cents, OLD.defaults_revision)
    IS DISTINCT FROM
    (NEW.provider, NEW.model, NEW.image_quality, NEW.size, NEW.estimate_cents, NEW.cap_cents, NEW.defaults_revision))
  EXECUTE FUNCTION wb_preserve_confirmed_image_quote();
