-- 0034 SLAs, notifications, delegation grants and the connector hook (T13.01-T13.04).

-- A workflow waiting for an external system (T13.04): the instance is `awaiting_external`, `external` holds the pending request.
ALTER TABLE workflow_instance DROP CONSTRAINT workflow_instance_status_check;
ALTER TABLE workflow_instance ADD CONSTRAINT workflow_instance_status_check CHECK (status IN ('running', 'awaiting_external', 'completed', 'cancelled'));
DROP INDEX workflow_instance_running_uq;
CREATE UNIQUE INDEX workflow_instance_running_uq ON workflow_instance (tenant_id, document_id) WHERE status IN ('running', 'awaiting_external');
ALTER TABLE workflow_instance ADD COLUMN external jsonb;

-- SLA state of a task (T13.01). `remind_at` / `escalate_at` are fixed at creation from the step's SLA and the Clock; each action
-- stamps its own `*_at` column once, so the evaluation job is idempotent. `escalation` = {action, to}; an escalation target
-- (`escalated_to_*`) can also act on the task (action `escalate`), `reassign` replaces the assignee.
ALTER TABLE workflow_task
  ADD COLUMN remind_at timestamptz,
  ADD COLUMN escalate_at timestamptz,
  ADD COLUMN escalation jsonb,
  ADD COLUMN reminded_at timestamptz,
  ADD COLUMN overdue_at timestamptz,
  ADD COLUMN escalated_at timestamptz,
  ADD COLUMN escalated_to_type text CHECK (escalated_to_type IN ('user', 'group', 'role')),
  ADD COLUMN escalated_to_id uuid,
  ADD COLUMN delegated_from uuid;
CREATE INDEX workflow_task_sla_idx ON workflow_task (tenant_id, due_at) WHERE status = 'open' AND due_at IS NOT NULL;

-- Temporary rights on one document for a principal, granted by a workflow task and revoked when it closes (D-24, CORE 3.1).
-- Checked on direct access (DocumentAccessService) and for task visibility; not part of search filtering.
CREATE TABLE acl_grant (
  tenant_id      uuid NOT NULL REFERENCES tenant (id),
  id             uuid NOT NULL,
  document_id    uuid NOT NULL,
  principal_type text NOT NULL CHECK (principal_type IN ('user', 'group', 'role')),
  principal_id   uuid NOT NULL,
  rights         integer NOT NULL CHECK (rights BETWEEN 1 AND 8191),
  source         text NOT NULL DEFAULT 'workflow_task',
  source_id      uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  revoked_at     timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id)
);
CREATE INDEX acl_grant_active_idx ON acl_grant (tenant_id, principal_id, document_id) WHERE revoked_at IS NULL;
CREATE INDEX acl_grant_source_idx ON acl_grant (tenant_id, source_id) WHERE revoked_at IS NULL;
SELECT create_tenant_table_policy('acl_grant');

-- In-app notifications (T13.02). `email_status`: none (not wanted), pending (the mail consumer sends it), sent, failed.
CREATE TABLE notification (
  tenant_id    uuid NOT NULL REFERENCES tenant (id),
  id           uuid NOT NULL,
  user_id      uuid NOT NULL,
  event_type   text NOT NULL,
  title        text NOT NULL,
  body         text,
  link         text,
  document_id  uuid,
  task_id      uuid,
  read_at      timestamptz,
  in_app       boolean NOT NULL DEFAULT true,
  email_status text NOT NULL DEFAULT 'none' CHECK (email_status IN ('none', 'pending', 'sent', 'failed')),
  emailed_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES "user" (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id)
);
CREATE INDEX notification_user_idx ON notification (tenant_id, user_id, created_at DESC, id DESC) WHERE in_app;
CREATE INDEX notification_unread_idx ON notification (tenant_id, user_id) WHERE read_at IS NULL AND in_app;
SELECT create_tenant_table_policy('notification');

-- Per-user preference per event type; no row = defaults (in-app on, email on).
CREATE TABLE notification_setting (
  tenant_id  uuid NOT NULL REFERENCES tenant (id),
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL,
  event_type text NOT NULL,
  email      boolean NOT NULL DEFAULT true,
  in_app     boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, user_id, event_type),
  FOREIGN KEY (tenant_id, user_id) REFERENCES "user" (tenant_id, id)
);
SELECT create_tenant_table_policy('notification_setting');

-- Dev-only clock offset (DEV_CLOCK=1): shared by the API and the worker so both read the same shifted time.
CREATE TABLE dev_clock (
  tenant_id  uuid NOT NULL REFERENCES tenant (id),
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  offset_ms  bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id)
);
SELECT create_tenant_table_policy('dev_clock');
