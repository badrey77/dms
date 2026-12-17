#!/usr/bin/env node
/**
 * `pnpm demo:meter-usage` (T7.05, demo step 7): runs the usage metering now (what the daily job does), through the
 * platform API as the operator, then lists the signed `tenant.usage_reported` deliveries the webhook sink received.
 *
 * Env: DMS_EDGE_PORT (8080), KEYCLOAK_URL (http://localhost:8180), SINK_URL (http://localhost:8099).
 */
import { operatorToken, platformApi } from './platform-session.mjs';

const SINK = process.env.SINK_URL ?? 'http://localhost:8099';

try {
  await fetch(`${SINK}/deliveries`, { method: 'DELETE' }).catch(() => undefined);
  const token = await operatorToken();
  const r = await platformApi(token, 'POST', '/platform/v1/usage/meter', {});
  console.log(`metered ${r.day}: ${r.reported}/${r.tenants} tenants reported, ${r.failed} failed, webhook ${r.webhook ? 'sent' : 'NOT configured (USAGE_WEBHOOK_URL)'}`);
  const sink = await fetch(`${SINK}/deliveries`).then((x) => x.json(), () => null);
  if (!sink) console.log(`(webhook sink at ${SINK} is not answering)`);
  else {
    for (const d of sink.items.slice().reverse()) {
      const p = d.payload ?? {};
      console.log(`  ${d.validSignature ? '\x1b[32mvalid\x1b[0m  ' : '\x1b[31mINVALID\x1b[0m'} ${d.type} ${String(d.slug).padEnd(10)} ${d.day}  storage ${p.storageBytes ?? '?'} B, ${p.documents ?? '?'} docs, ${p.users ?? '?'} users, ${p.apiCalls ?? '?'} api calls`);
    }
    console.log(`open ${SINK}/ to see them in the browser`);
  }
} catch (e) {
  console.error(`demo:meter-usage failed: ${e.message}`);
  process.exit(1);
}
