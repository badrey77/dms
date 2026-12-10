-- 0001 RLS framework (D-33).
-- Every tenant-owned table calls create_tenant_table_policy('<table>') right after CREATE TABLE.
-- The RLS coverage test (packages/db/src/rls-coverage.int.test.ts) fails when a table outside the
-- platform allowlist lacks tenant_id, forced RLS, this policy, unique (tenant_id, id) or composite FKs.

-- Tenant and user of the current transaction, set by Db.tx through set_config(..., true).
-- nullif: after a transaction-local setting ends, current_setting returns '' rather than NULL.
CREATE FUNCTION app_current_tenant() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;

CREATE FUNCTION app_current_user() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

-- Enable + force RLS, install the single tenant_isolation policy and grant DML to the app roles.
-- When app.tenant_id is unset no row is visible and every write fails (fail closed).
CREATE FUNCTION create_tenant_table_policy(tbl regclass) RETURNS void
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = tbl AND attname = 'tenant_id' AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'create_tenant_table_policy: % has no tenant_id column', tbl;
  END IF;
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
  EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
  EXECUTE format(
    'CREATE POLICY tenant_isolation ON %s USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
    tbl);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO dms_api, dms_worker', tbl);
END
$$;

-- Generic updated_at maintenance.
CREATE FUNCTION set_updated_at() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
