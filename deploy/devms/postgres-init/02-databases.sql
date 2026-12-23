-- devMS databases and extensions (as infra/postgres/init/02-databases.sql, without the test database).
CREATE DATABASE dms      OWNER dms_owner;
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
