-- Every folder of every tenant, with who has which rights (read-only).
-- Run as the postgres superuser, which sees all tenants (row-level security does not apply to it):
--   docker compose -f infra/docker-compose.yml exec -T postgres psql -U postgres -d dms < docs/folder-acl-report.sql
-- Add  AND t.slug = 'acme'  to the WHERE clause for one tenant.
SELECT t.slug                                            AS tenant,
       (SELECT string_agg(a.name, ' / ' ORDER BY nlevel(a.path))
          FROM folder a
         WHERE a.tenant_id = f.tenant_id AND a.path @> f.path)  AS folder,
       CASE WHEN f.acl_inherited THEN 'inherited' ELSE 'own' END AS acl,
       e.principal_type                                  AS type,
       COALESCE(u.display_name, g.name, r.name, 'All users') AS who,
       CASE e.allow_mask
         WHEN 3    THEN 'Viewer'
         WHEN 7    THEN 'Reader'
         WHEN 2175 THEN 'Contributor'
         WHEN 3327 THEN 'Editor'
         WHEN 8191 THEN 'Owner'
         ELSE 'Custom (' || e.allow_mask || ')'
       END                                               AS access
FROM folder f
JOIN tenant t          ON t.id = f.tenant_id
LEFT JOIN acl_entry e  ON e.tenant_id = f.tenant_id AND e.acl_id = f.acl_id
LEFT JOIN "user" u     ON e.principal_type = 'user'  AND u.tenant_id = e.tenant_id AND u.id = e.principal_id
LEFT JOIN "group" g    ON e.principal_type = 'group' AND g.tenant_id = e.tenant_id AND g.id = e.principal_id
LEFT JOIN role r       ON e.principal_type = 'role'  AND r.tenant_id = e.tenant_id AND r.id = e.principal_id
WHERE f.deleted_at IS NULL
ORDER BY t.slug, folder, e.principal_type, who;
