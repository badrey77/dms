#!/usr/bin/env node
/**
 * `pnpm demo:clock +3d` / `pnpm demo:clock reset` (T13.01, T13.90): shifts the demo workspace's clock through the dev-only route
 * `POST /api/v1/dev/clock` (the API and the worker run with DEV_CLOCK=1 in the demo compose) and evaluates the SLAs right away.
 * The offset is relative to the real time (+3d twice is still +3d); units y (365.25 days), d, h, m (`+8y`, `+36h`, `-1d`, `+90m`).
 */
import { raw, signIn } from './session.mjs';

const arg = process.argv[2];
if (!arg || !(arg === 'reset' || /^[+-]\d{1,4}[ydhm]$/.test(arg))) {
  console.error('usage: pnpm demo:clock +3d | -2h | +90m | +8y | reset');
  process.exit(2);
}
const admin = await signIn('acme', 'admin');
const r = await raw(admin, 'POST', '/api/v1/dev/clock', arg === 'reset' ? { reset: true } : { offset: arg });
if (r.status === 404) {
  console.error('The dev clock route does not exist: the api and worker must run with DEV_CLOCK=1 (the demo compose sets it; recreate them: docker compose -f infra/docker-compose.yml --profile app up -d api worker).');
  process.exit(1);
}
if (r.status !== 200) {
  console.error(`POST /api/v1/dev/clock -> ${r.status} ${r.body.slice(0, 300)}`);
  process.exit(1);
}
const { now, realNow, offsetMs, evaluated } = r.json;
console.log(`clock: ${arg === 'reset' ? 'real time' : arg} (offset ${offsetMs / 3_600_000} h), now ${now} (real ${realNow})`);
console.log(`SLA evaluation: ${evaluated.reminded} reminded, ${evaluated.overdue} overdue, ${evaluated.escalated} escalated`);
