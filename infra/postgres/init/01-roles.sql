-- DMS database roles (D-33). Runs once, as the bootstrap superuser, on an empty data directory.
-- Dev passwords equal the role name. Production provisions roles and secrets separately.
--
--   dms_owner        owns the schema; runs migrations only
--   dms_api          HTTP API; NOBYPASSRLS; never a table owner
--   dms_worker       job worker; NOBYPASSRLS; never a table owner
--   dms_platform     core/tenancy only (provisioning, metering, purge, quotas); BYPASSRLS, narrow grants
--   dms_relay        outbox relay and audit sealer; BYPASSRLS, narrow grants
--   dms_records      disposition purge of immutable rows (Phase 15)
--   dms_audit_admin  audit partition maintenance (Phase 2)
--   keycloak         Keycloak's own database

CREATE ROLE dms_owner       LOGIN PASSWORD 'dms_owner'       NOSUPERUSER NOCREATEROLE NOBYPASSRLS;
CREATE ROLE dms_api         LOGIN PASSWORD 'dms_api'         NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;
CREATE ROLE dms_worker      LOGIN PASSWORD 'dms_worker'      NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;
CREATE ROLE dms_platform    LOGIN PASSWORD 'dms_platform'    NOSUPERUSER NOCREATEROLE NOCREATEDB BYPASSRLS;
CREATE ROLE dms_relay       LOGIN PASSWORD 'dms_relay'       NOSUPERUSER NOCREATEROLE NOCREATEDB BYPASSRLS;
CREATE ROLE dms_records     LOGIN PASSWORD 'dms_records'     NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;
CREATE ROLE dms_audit_admin LOGIN PASSWORD 'dms_audit_admin' NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;
CREATE ROLE keycloak        LOGIN PASSWORD 'keycloak'        NOSUPERUSER NOCREATEROLE NOCREATEDB;

-- The test harness clones per-test databases from a migrated template (packages/testing).
ALTER ROLE dms_owner CREATEDB;
