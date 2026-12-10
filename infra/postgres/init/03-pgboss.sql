-- pg-boss lives in schema "pgboss" at platform level (D-07, D-34).
-- Either the worker or the API may be the first to start pg-boss (which creates and migrates its own tables),
-- so both get USAGE + CREATE, and whatever one creates is fully usable by the other (default privileges).
-- dms_platform and dms_relay may enqueue (platform cron fan-out, outbox relay).

\connect dms
CREATE SCHEMA IF NOT EXISTS pgboss AUTHORIZATION dms_worker;
GRANT USAGE, CREATE ON SCHEMA pgboss TO dms_api, dms_worker;
GRANT USAGE ON SCHEMA pgboss TO dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_worker IN SCHEMA pgboss GRANT ALL ON TABLES TO dms_api, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_worker IN SCHEMA pgboss GRANT ALL ON SEQUENCES TO dms_api, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_worker IN SCHEMA pgboss GRANT EXECUTE ON FUNCTIONS TO dms_api, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_api IN SCHEMA pgboss GRANT ALL ON TABLES TO dms_worker, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_api IN SCHEMA pgboss GRANT ALL ON SEQUENCES TO dms_worker, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_api IN SCHEMA pgboss GRANT EXECUTE ON FUNCTIONS TO dms_worker, dms_platform, dms_relay;

\connect dms_test
CREATE SCHEMA IF NOT EXISTS pgboss AUTHORIZATION dms_worker;
GRANT USAGE, CREATE ON SCHEMA pgboss TO dms_api, dms_worker;
GRANT USAGE ON SCHEMA pgboss TO dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_worker IN SCHEMA pgboss GRANT ALL ON TABLES TO dms_api, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_worker IN SCHEMA pgboss GRANT ALL ON SEQUENCES TO dms_api, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_worker IN SCHEMA pgboss GRANT EXECUTE ON FUNCTIONS TO dms_api, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_api IN SCHEMA pgboss GRANT ALL ON TABLES TO dms_worker, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_api IN SCHEMA pgboss GRANT ALL ON SEQUENCES TO dms_worker, dms_platform, dms_relay;
ALTER DEFAULT PRIVILEGES FOR ROLE dms_api IN SCHEMA pgboss GRANT EXECUTE ON FUNCTIONS TO dms_worker, dms_platform, dms_relay;
