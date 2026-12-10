-- pg-boss lives in schema "pgboss" at platform level (D-07, D-34).
-- The worker owns it (pg-boss creates and migrates its own tables); the API may send jobs.

\connect dms
CREATE SCHEMA IF NOT EXISTS pgboss AUTHORIZATION dms_worker;
GRANT USAGE ON SCHEMA pgboss TO dms_api, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_worker IN SCHEMA pgboss GRANT ALL ON TABLES TO dms_api, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_worker IN SCHEMA pgboss GRANT ALL ON SEQUENCES TO dms_api, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_worker IN SCHEMA pgboss GRANT EXECUTE ON FUNCTIONS TO dms_api, dms_platform, dms_relay;

\connect dms_test
CREATE SCHEMA IF NOT EXISTS pgboss AUTHORIZATION dms_worker;
GRANT USAGE ON SCHEMA pgboss TO dms_api, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_worker IN SCHEMA pgboss GRANT ALL ON TABLES TO dms_api, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_worker IN SCHEMA pgboss GRANT ALL ON SEQUENCES TO dms_api, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_worker IN SCHEMA pgboss GRANT EXECUTE ON FUNCTIONS TO dms_api, dms_platform, dms_relay;
