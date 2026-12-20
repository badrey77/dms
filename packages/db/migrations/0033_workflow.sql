-- 0033 Workflow approvals (T12.02-T12.05, D-24): definitions with immutable versions, instances, tasks, history, task comments.

-- One row per version of a definition. `definition` never changes after insert; only `enabled` does. At most one version of a
-- key is enabled (the one new instances use); running instances keep the version they started with.
CREATE TABLE workflow_def (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  key         text NOT NULL CHECK (key ~ '^[a-z][a-z0-9-]{0,62}$'),
  version     integer NOT NULL CHECK (version >= 1),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description text,
  -- `json`, not `jsonb`: the order of steps and outcomes is part of the definition (task buttons, the admin view).
  definition  json NOT NULL,
  -- Denormalised from definition.trigger for the auto-start lookup on document.filed.
  trigger_template_key text,
  enabled     boolean NOT NULL DEFAULT true,
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  row_version integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, key, version),
  FOREIGN KEY (tenant_id, created_by) REFERENCES "user" (tenant_id, id)
);
CREATE UNIQUE INDEX workflow_def_enabled_uq ON workflow_def (tenant_id, key) WHERE enabled;
CREATE TRIGGER workflow_def_updated_at BEFORE UPDATE ON workflow_def FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('workflow_def');

-- A run of a definition on a document. `state` is the pure engine state (@dms/domain/workflow). A document has at most one
-- running instance; a restart after a reject or cancel is a new instance (`run_no` counts them) with its own history.
CREATE TABLE workflow_instance (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  def_id      uuid NOT NULL,
  def_key     text NOT NULL,
  def_version integer NOT NULL,
  def_name    text NOT NULL,
  document_id uuid NOT NULL,
  run_no      integer NOT NULL DEFAULT 1,
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'cancelled')),
  result      text CHECK (result IN ('approved', 'rejected')),
  state       jsonb NOT NULL,
  start_mode  text NOT NULL CHECK (start_mode IN ('auto', 'manual')),
  started_by  uuid,
  started_at  timestamptz NOT NULL DEFAULT now(),
  ended_at    timestamptz,
  ended_by    uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  row_version integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, def_id) REFERENCES workflow_def (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id),
  FOREIGN KEY (tenant_id, started_by) REFERENCES "user" (tenant_id, id),
  FOREIGN KEY (tenant_id, ended_by) REFERENCES "user" (tenant_id, id)
);
CREATE UNIQUE INDEX workflow_instance_running_uq ON workflow_instance (tenant_id, document_id) WHERE status = 'running';
CREATE INDEX workflow_instance_doc_idx ON workflow_instance (tenant_id, document_id, run_no DESC);
CREATE TRIGGER workflow_instance_updated_at BEFORE UPDATE ON workflow_instance FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('workflow_instance');

-- A human task. The assignee is concrete (an expression assignee is resolved to a user when the task is created). A group or
-- role task can be claimed (`claimed_by`); a claim is released on request and never expires in this phase.
CREATE TABLE workflow_task (
  tenant_id     uuid NOT NULL REFERENCES tenant (id),
  id            uuid NOT NULL,
  instance_id   uuid NOT NULL,
  document_id   uuid NOT NULL,
  task_key      text NOT NULL,
  step_key      text NOT NULL,
  title         text NOT NULL,
  assignee_type text NOT NULL CHECK (assignee_type IN ('user', 'group', 'role')),
  assignee_id   uuid NOT NULL,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'cancelled')),
  claimed_by    uuid,
  claimed_at    timestamptz,
  outcome       text,
  comment       text,
  completed_by  uuid,
  completed_at  timestamptz,
  due_at        timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  row_version   integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, instance_id) REFERENCES workflow_instance (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id),
  FOREIGN KEY (tenant_id, claimed_by) REFERENCES "user" (tenant_id, id),
  FOREIGN KEY (tenant_id, completed_by) REFERENCES "user" (tenant_id, id)
);
CREATE INDEX workflow_task_open_assignee_idx ON workflow_task (tenant_id, assignee_type, assignee_id, due_at, created_at, id) WHERE status = 'open';
CREATE INDEX workflow_task_open_claim_idx ON workflow_task (tenant_id, claimed_by) WHERE status = 'open' AND claimed_by IS NOT NULL;
CREATE INDEX workflow_task_instance_idx ON workflow_task (tenant_id, instance_id, created_at, id);
CREATE INDEX workflow_task_doc_idx ON workflow_task (tenant_id, document_id);
CREATE UNIQUE INDEX workflow_task_open_key_uq ON workflow_task (tenant_id, instance_id, task_key) WHERE status = 'open';
CREATE TRIGGER workflow_task_updated_at BEFORE UPDATE ON workflow_task FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('workflow_task');

-- History of an instance, in `seq` order: started, task_created, task_claimed, task_released, task_completed, task_cancelled,
-- completed, cancelled.
CREATE TABLE workflow_event (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  instance_id uuid NOT NULL,
  document_id uuid NOT NULL,
  seq         integer NOT NULL,
  kind        text NOT NULL,
  task_id     uuid,
  step_key    text,
  actor_id    uuid,
  outcome     text,
  comment     text,
  data        jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, instance_id, seq),
  FOREIGN KEY (tenant_id, instance_id) REFERENCES workflow_instance (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES "user" (tenant_id, id)
);
CREATE INDEX workflow_event_doc_idx ON workflow_event (tenant_id, document_id, created_at);
SELECT create_tenant_table_policy('workflow_event');

CREATE TABLE workflow_task_comment (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  task_id     uuid NOT NULL,
  instance_id uuid NOT NULL,
  document_id uuid NOT NULL,
  author_id   uuid NOT NULL,
  body        text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, task_id) REFERENCES workflow_task (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id),
  FOREIGN KEY (tenant_id, author_id) REFERENCES "user" (tenant_id, id)
);
CREATE INDEX workflow_task_comment_idx ON workflow_task_comment (tenant_id, task_id, created_at, id);
SELECT create_tenant_table_policy('workflow_task_comment');
