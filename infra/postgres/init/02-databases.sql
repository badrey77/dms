-- Databases and extensions. Extensions need a superuser, so they are created here and not in migrations.
-- Migrations (packages/db/migrations) run as dms_owner and assume these extensions exist.

CREATE DATABASE dms      OWNER dms_owner;
CREATE DATABASE dms_test OWNER dms_owner;
CREATE DATABASE keycloak OWNER keycloak;

\connect dms
CREATE EXTENSION IF NOT EXISTS ltree;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS unaccent;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
ALTER SCHEMA public OWNER TO dms_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO dms_api, dms_worker, dms_platform, dms_relay, dms_records, dms_audit_admin;

\connect dms_test
CREATE EXTENSION IF NOT EXISTS ltree;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS unaccent;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
ALTER SCHEMA public OWNER TO dms_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO dms_api, dms_worker, dms_platform, dms_relay, dms_records, dms_audit_admin;
