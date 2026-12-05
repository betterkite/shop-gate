ALTER TABLE workbench_flow_runs ADD COLUMN service_binding TEXT;

CREATE FUNCTION reject_workbench_flow_service_rebinding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.service_binding IS DISTINCT FROM NEW.service_binding THEN
    RAISE EXCEPTION 'The delegated service of a flow run is immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER workbench_flow_service_binding_immutable BEFORE UPDATE OF service_binding ON workbench_flow_runs
  FOR EACH ROW EXECUTE FUNCTION reject_workbench_flow_service_rebinding();
