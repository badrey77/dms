-- 0015 Audit tamper evidence (T2.07, D-11, D-37): one hash chain per tenant in seal order.
-- hash(n) = sha256_hex(hash(n-1) || '|' || audit_event_canonical(event)); hash(0) = 64 zeros.
-- The sealer (worker job audit.seal, per tenant) appends rows; audit_seal is insert-only like audit_event.

CREATE TABLE audit_seal (
  tenant_id         uuid NOT NULL REFERENCES tenant (id),
  id                uuid NOT NULL,
  seq               bigint NOT NULL CHECK (seq > 0),
  audit_id          uuid NOT NULL,
  audit_occurred_at timestamptz NOT NULL,
  prev_hash         text NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  hash              text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  sealed_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  UNIQUE (tenant_id, audit_id)
);
SELECT create_tenant_table_policy('audit_seal');
REVOKE UPDATE, DELETE, TRUNCATE ON audit_seal FROM dms_api, dms_worker;
CREATE TRIGGER audit_seal_immutable BEFORE UPDATE OR DELETE ON audit_seal FOR EACH ROW EXECUTE FUNCTION reject_mutation();
GRANT SELECT, INSERT ON audit_seal TO dms_relay;

-- The sealer reads recent events in time order.
CREATE INDEX audit_event_time_idx ON audit_event (tenant_id, occurred_at, id);

-- The canonical text of an audit row: a JSON array of every column in a fixed order. jsonb's text output is
-- deterministic; the timestamp is rendered with microseconds in UTC.
CREATE FUNCTION audit_event_canonical(e audit_event) RETURNS text
  LANGUAGE sql STABLE
  AS $$
  SELECT jsonb_build_array(
    e.tenant_id, e.id,
    to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    e.actor_type, e.actor_id, e.on_behalf_of, e.action, e.resource_type, e.resource_id, e.document_id,
    e.version_no, e.outcome, e.request_id, host(e.ip), e.user_agent, e.details
  )::text
$$;
GRANT EXECUTE ON FUNCTION audit_event_canonical(audit_event) TO dms_api, dms_worker, dms_relay;
