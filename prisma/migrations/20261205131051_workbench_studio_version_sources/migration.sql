-- A NULL source denotes the initial app provenance for versions saved before
-- per-version imports. Old writers can continue to append ordinary snapshots.
ALTER TABLE workbench_studio_versions ADD COLUMN source JSONB
  CHECK (source IS NULL OR jsonb_typeof(source) = 'object');
