-- 0024 Permission admin.tenant (T7.03): the admin system role gets it; existing tenants are upgraded.

CREATE OR REPLACE FUNCTION app_seed_tenant_iam() RETURNS uuid
  LANGUAGE plpgsql
  AS $$
DECLARE
  t uuid := app_current_tenant();
  admin_id uuid;
BEGIN
  IF t IS NULL THEN RAISE EXCEPTION 'app_seed_tenant_iam: app.tenant_id is not set'; END IF;
  INSERT INTO role (tenant_id, id, key, name, description, permissions, system)
  SELECT t, gen_random_uuid(), s.key, s.name, s.description, s.permissions, true
    FROM (VALUES
      ('admin', 'Administrator', 'Tenant administration. Owner on the root folder through the root ACL, not by bypass.',
       ARRAY['admin.users','admin.roles','admin.acls','admin.templates','admin.volumes','admin.pipeline','admin.workflows',
             'admin.stamps','admin.tenant','capture.review','audit.read','acl.break_glass','ingest.read','ingest.admin']),
      ('indexer', 'Indexer', 'Reviews and indexes captured documents.', ARRAY['capture.review']),
      ('records-manager', 'Records manager', 'Retention, legal holds and disposition.',
       ARRAY['records.manage','records.legal_hold','records.dispose_approve']),
      ('auditor', 'Auditor', 'Reads and exports the audit log.', ARRAY['audit.read','audit.export','ingest.read'])
    ) AS s(key, name, description, permissions)
  ON CONFLICT (tenant_id, key) DO UPDATE SET permissions = excluded.permissions, system = true;
  SELECT id INTO admin_id FROM role WHERE tenant_id = t AND key = 'admin';
  -- Every tenant seeding path (provisioning, test tenants, upgrades) goes through here: default stamps (T6.02).
  PERFORM app_seed_tenant_stamps();
  RETURN admin_id;
END
$$;

DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT id FROM tenant LOOP
    PERFORM set_config('app.tenant_id', t.id::text, true);
    PERFORM app_seed_tenant_iam();
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END
$$;
