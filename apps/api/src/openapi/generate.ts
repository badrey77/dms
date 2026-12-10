/**
 * `pnpm openapi:gen`: write packages/contracts/openapi.json (committed; CI fails on drift, D-12).
 * Builds the Nest app without listening; no database or Keycloak connection is made.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '@dms/config';
import { createLogger } from '@dms/observability';
import { createApp } from '../bootstrap.js';
import { buildOpenApiDocument } from './document.js';

const out = process.argv[2] ?? fileURLToPath(new URL('../../../../packages/contracts/openapi.json', import.meta.url));
const env = loadConfig({ ...process.env, LOG_LEVEL: 'silent', METRICS_ENABLED: 'false' });
const app = await createApp({ env, logger: createLogger({ service: 'openapi', level: 'silent' }) });
await app.init();
const doc = buildOpenApiDocument(app);
writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
await app.close();
console.log(`[openapi:gen] wrote ${out} (${Object.keys(doc.paths).length} paths)`);
