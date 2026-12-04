-- Existing installations can have materialized profile grants. Seed only the
-- new actions for the four built-in profiles, preserving explicit decisions.
INSERT INTO permission_profile_grants (id, profile_id, permission_key, effect, created_at, updated_at)
SELECT 'workbench_' || md5(p.id || ':' || actions.permission_key), p.id,
       actions.permission_key, 'allow', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM permission_profiles p
JOIN (VALUES
  ('member-default', 'workbench.read'), ('member-default', 'workbench.edit'), ('member-default', 'workbench.run'),
  ('standard-researcher', 'workbench.read'), ('standard-researcher', 'workbench.edit'), ('standard-researcher', 'workbench.run'),
  ('readonly-default', 'workbench.read'), ('read-only', 'workbench.read')
) AS actions(profile_key, permission_key) ON actions.profile_key = p.key
ON CONFLICT (profile_id, permission_key) DO NOTHING;
