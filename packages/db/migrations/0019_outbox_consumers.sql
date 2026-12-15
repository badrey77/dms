-- 0019 Outbox relay and consumers (T5.01, D-07, D-17, D-34).
--
-- The relay (worker, role dms_relay, BYPASSRLS) wakes on NOTIFY dms_outbox, claims unpublished outbox rows across
-- tenants, sends one pg-boss job per subscribed consumer in the same transaction and sets published_at.
-- Consumers run inside the event's tenant and record what they processed in processed_event (redelivery dedupe).

-- Wake-up: one notification per inserting statement, empty payload (no tenant data on the channel; the relay
-- re-reads the table). Fires at commit, so the relay never sees an uncommitted row.
CREATE FUNCTION outbox_notify() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  PERFORM pg_notify('dms_outbox', '');
  RETURN NULL;
END
$$;
CREATE TRIGGER outbox_event_notify AFTER INSERT ON outbox_event
  FOR EACH STATEMENT EXECUTE FUNCTION outbox_notify();

-- Unpublished rows by age, for the relay's claim (the existing partial index on seq) and the lag metric.
CREATE INDEX outbox_event_published_idx ON outbox_event (published_at) WHERE published_at IS NOT NULL;

-- Consumer idempotency: a consumer marks an event processed in the transaction that applies it.
CREATE TABLE processed_event (
  tenant_id    uuid NOT NULL REFERENCES tenant (id),
  id           uuid NOT NULL,
  consumer     text NOT NULL CHECK (consumer ~ '^[a-z][a-z0-9_-]{0,62}$'),
  event_id     uuid NOT NULL,
  event_type   text NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, consumer, event_id)
);
CREATE INDEX processed_event_age_idx ON processed_event (tenant_id, processed_at);
SELECT create_tenant_table_policy('processed_event');
