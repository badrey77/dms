-- 0005 Audit v0 (T1.03, D-11, D-37): insert-only, monthly-partitioned audit_event under RLS.
-- The hash chain (audit_seal) arrives with the sealer in Phase 2; rows carry no hash (D-11).
-- No foreign keys: audit outlives users and documents.

CREATE TABLE audit_event (
  tenant_id     uuid NOT NULL REFERENCES tenant (id),
  id            uuid NOT NULL,
  occurred_at   timestamptz NOT NULL DEFAULT now(),
  actor_type    text NOT NULL CHECK (actor_type IN ('user', 'service', 'system', 'platform_operator')),
  actor_id      uuid,
  on_behalf_of  uuid,
  action        text NOT NULL CHECK (action ~ '^[a-z][a-z_]*\.[a-z][a-z_]*$'),
  resource_type text NOT NULL,
  resource_id   uuid,
  document_id   uuid,
  version_no    integer,
  outcome       text NOT NULL DEFAULT 'success' CHECK (outcome IN ('success', 'denied', 'error')),
  request_id    text,
  ip            inet,
  user_agent    text,
  details       jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- unique (tenant_id, id) must include the partition key on a partitioned table.
  PRIMARY KEY (tenant_id, id, occurred_at)
) PARTITION BY RANGE (occurred_at);

CREATE INDEX audit_event_document_idx ON audit_event (tenant_id, document_id, occurred_at DESC, id DESC) WHERE document_id IS NOT NULL;
CREATE INDEX audit_event_resource_idx ON audit_event (tenant_id, resource_type, resource_id, occurred_at DESC);
CREATE INDEX audit_event_actor_idx ON audit_event (tenant_id, actor_id, occurred_at DESC);

-- Monthly partitions. The audit.partitions job (Phase 2) keeps creating them ahead; until then 2026-01..2028-12
-- exist and the default partition catches anything outside (it must stay empty for a month to be attached later).
CREATE FUNCTION audit_event_create_partition(month date) RETURNS void
  LANGUAGE plpgsql
  AS $$
DECLARE
  first date := date_trunc('month', month)::date;
  name  text := format('audit_event_%s', to_char(first, 'YYYY_MM'));
BEGIN
  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS %I PARTITION OF audit_event FOR VALUES FROM (%L) TO (%L)',
    name, first, (first + interval '1 month')::date);
END
$$;

SELECT audit_event_create_partition(m::date)
  FROM generate_series(date '2026-01-01', date '2028-12-01', interval '1 month') AS m;
CREATE TABLE audit_event_default PARTITION OF audit_event DEFAULT;

SELECT create_tenant_table_policy('audit_event');
-- Insert-only: the tenant roles may INSERT and SELECT, never UPDATE or DELETE (D-11) ...
REVOKE UPDATE, DELETE, TRUNCATE ON audit_event FROM dms_api, dms_worker;
-- ... and a trigger rejects it for everyone else too (owner included).
CREATE TRIGGER audit_event_immutable BEFORE UPDATE OR DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
-- The sealer (Phase 2) reads across tenants.
GRANT SELECT ON audit_event TO dms_relay;
