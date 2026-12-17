-- 0025 Volumes move to the platform console (T7.22, D-36).
--
-- `volume` is already a platform table (0010). The platform console now also edits the tenant -> volume mapping:
-- `tenant_volume` keeps its FORCED RLS for the tenant roles; dms_platform (BYPASSRLS) gets the privileges.
-- A volume is never deleted (objects reference it): it is retired through `status`.
GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_volume TO dms_platform;
