/**
 * Check modules of `pnpm test:isolation` (T2.09). Each module exports `{ name, run(ctx) }`; `ctx` has
 *   acme   { session, ids: {tenantId, folders, documents, users, groups, roles, aclId, ingestJobs, uploads, rootName}, tenantId }
 *   globex { session, tenantId }
 *   api(session, method, path, body?, opts?), raw(...) (no status check), origin(slug),
 *   psql(role, ...sql) → output lines, check(name, ok | 'warn', detail), openapi (parsed openapi.json)
 *
 * Extension point (PIPE, later streams): add a module file and append it here.
 */
import apiOperations from './api-operations.mjs';
import database from './database.mjs';
import storage from './storage.mjs';

export const CHECKS = [apiOperations, database, storage];
