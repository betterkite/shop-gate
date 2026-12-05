ALTER TABLE workbench_image_plans
  ADD COLUMN provider TEXT NOT NULL DEFAULT 'gateway-v1' CHECK (provider IN ('gateway-v1', 'openai-images')),
  ADD COLUMN provider_binding TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN upstream_request_id TEXT;
