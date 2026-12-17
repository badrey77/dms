/**
 * @dms/testing (T0.10): Testcontainers Postgres + MinIO, template-DB cloning, a test JWT issuer per tenant,
 * tenant factories. Test-only: never import from production code.
 */
export { createTestDatabase, execAs, stopTestDatabases, type TestDatabase } from './database.js';
export { TestIssuer, type IssuedTokenOptions } from './test-issuer.js';
export { createTestTenant, type TestTenant, type CreateTestTenantOptions } from './tenants.js';
export { startMinio, type TestS3 } from './minio.js';
export { startClamd, clamavTestsEnabled, CLAMAV_IMAGE, type TestClamd } from './clamav.js';
export { checkRlsCoverage, startPgServer, type PgServer, type DbRole } from '@dms/db/testing';
