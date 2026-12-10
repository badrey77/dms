-- 0006 Platform write side: transactional outbox (T1.04, D-07, D-17, D-34) and Idempotency-Key store (T1.08).

-- Outbox: written in the business transaction; the relay (Phase 5, role dms_relay) publishes and sets
-- published_at. Until then rows accumulate harmlessly.
CREATE TABLE outbox_event (
  tenant_id      uuid NOT NULL REFERENCES tenant (id),
  id             uuid NOT NULL,                      -- = envelope eventId
  seq            bigint GENERATED ALWAYS AS IDENTITY, -- relay order
  type           text NOT NULL CHECK (type ~ '^[a-z][a-z_]*\.[a-z][a-z_]*$'),
  version        integer NOT NULL,
  aggregate_type text NOT NULL,
  aggregate_id   text NOT NULL,
  document_id    uuid,
  envelope       jsonb NOT NULL,                     -- the whole validated EventEnvelope
  occurred_at    timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz,
  attempts       integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX outbox_event_seq_uq ON outbox_event (seq);
CREATE INDEX outbox_event_unpublished_idx ON outbox_event (seq) WHERE published_at IS NULL;
CREATE INDEX outbox_event_aggregate_idx ON outbox_event (tenant_id, aggregate_type, aggregate_id, seq);
SELECT create_tenant_table_policy('outbox_event');
-- Producers only insert (and read back in tests); the relay updates published_at across tenants.
REVOKE UPDATE, DELETE ON outbox_event FROM dms_api, dms_worker;
GRANT SELECT, UPDATE (published_at, attempts) ON outbox_event TO dms_relay;
GRANT DELETE ON outbox_event TO dms_relay; -- pruning of published rows after 7 days

-- Idempotency keys (CONC §4): stored 24 h per (principal, method, route, key) with the request hash.
-- Replay returns the stored response; the same key with another request hash → 422 IDEMPOTENCY_KEY_REUSED.
CREATE TABLE idempotency_key (
  tenant_id        uuid NOT NULL REFERENCES tenant (id),
  id               uuid NOT NULL,
  principal_id     uuid NOT NULL,
  method           text NOT NULL,
  route            text NOT NULL,
  key              text NOT NULL CHECK (length(key) BETWEEN 1 AND 255),
  request_hash     text NOT NULL,
  state            text NOT NULL DEFAULT 'in_progress' CHECK (state IN ('in_progress', 'completed')),
  response_status  integer,
  response_headers jsonb NOT NULL DEFAULT '{}'::jsonb,
  response_body    jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, principal_id) REFERENCES "user" (tenant_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX idempotency_key_uq ON idempotency_key (tenant_id, principal_id, method, route, key);
CREATE INDEX idempotency_key_expiry_idx ON idempotency_key (expires_at);
SELECT create_tenant_table_policy('idempotency_key');
