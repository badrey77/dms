-- T2.04: named ACL names are unique per tenant regardless of case ("HR only" vs "hr ONLY").
CREATE UNIQUE INDEX acl_name_ci_uq ON acl (tenant_id, lower(name)) WHERE name IS NOT NULL;
