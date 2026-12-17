#!/usr/bin/env node
/**
 * `pnpm demo:phase8` (T8.90): the Phase 7 stack and seed (`phase7.mjs` -> ... -> phase0: tenants acme and globex, users,
 * documents; the stack build includes the imaging image with Tesseract (eng, ara, fas, urd, fra) and Gotenberg), then the
 * Phase 8 prerequisites (docs/planning/phase8-interfaces.md §5):
 *
 *  - imaging (OCR sidecar) and gotenberg (Office to PDF) are up and answering;
 *  - the committed fixtures exist (scan-contract-300dpi.tif, scan-arabic-letter.tif, memo.docx) and big-1gb.pdf is
 *    generated (1,000,000,000 bytes, git-ignored) for the resumable-upload step;
 *  - the realtime stream endpoint answers (GET /api/v1/me/stream, server-sent events through the edge, unbuffered).
 *
 *   pnpm demo:phase8               full reset
 *   pnpm demo:phase8 --no-reset    keep existing data
 *   pnpm demo:phase8 --skip-big    do not generate big-1gb.pdf
 *
 * Env: DMS_EDGE_PORT (default 8080).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const step = (msg) => console.log(`\n\x1b[1m==> ${msg}\x1b[0m`);
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const FIXTURES = here('./fixtures');
const args = process.argv.slice(2);
const skipBig = args.includes('--skip-big');
const seedArgs = args.filter((a) => a !== '--skip-big');

const seed = spawnSync(process.execPath, [here('./phase7.mjs'), ...seedArgs], { stdio: 'inherit', env: { ...process.env, DMS_DEMO_SKIP_CHECKLIST: '1' } });
if (seed.status !== 0) {
  console.error('\n\x1b[31mdemo:phase8 failed while seeding Phase 7 (see above).\x1b[0m');
  process.exit(seed.status ?? 1);
}

const COMPOSE = ['compose', '-f', fileURLToPath(new URL('../../infra/docker-compose.yml', import.meta.url)), '--profile', 'app'];
const containerState = (service) => {
  const r = spawnSync('docker', [...COMPOSE, 'ps', '--format', '{{.Service}} {{.State}} {{.Health}}', service], { encoding: 'utf8' });
  return (r.stdout ?? '').trim() || 'not running';
};

async function up(url) {
  return fetch(url, { signal: AbortSignal.timeout(5000) }).then((r) => r.status, () => 0);
}

try {
  step('Phase 8 seed: OCR sidecar, conversion, fixtures');
  for (const svc of ['imaging', 'gotenberg']) {
    const state = containerState(svc);
    console.log(`  ${svc}: ${state}`);
    if (!/running/.test(state)) {
      // The Phase 0 build builds every image, imaging included; this only starts what is missing.
      spawnSync('docker', [...COMPOSE, 'up', '-d', '--no-build', '--wait', '--wait-timeout', '300', svc], { stdio: 'inherit' });
    }
  }
  const imaging = await up('http://localhost:8090/healthz');
  console.log(`  imaging http://localhost:8090/healthz -> ${imaging || 'NOT answering'}`);
  const gotenberg = await up('http://localhost:3000/health');
  console.log(`  gotenberg http://localhost:3000/health -> ${gotenberg || 'NOT answering'}`);

  for (const f of ['scan-contract-300dpi.tif', 'scan-arabic-letter.tif', 'memo.docx']) {
    const p = `${FIXTURES}/${f}`;
    console.log(`  fixture ${f}: ${existsSync(p) ? `${(statSync(p).size / 1024).toFixed(0)} KB` : 'MISSING (python tools/demo/fixtures/make_phase8_fixtures.py)'}`);
  }
  if (!skipBig) {
    const gen = spawnSync(process.execPath, [`${FIXTURES}/generate-big-pdf.mjs`], { stdio: 'inherit' });
    if (gen.status !== 0) console.log('  big-1gb.pdf was not generated (step 5 needs it); see the message above');
  }

  console.log(`
\x1b[1mPhase 8 demo, facts for the steps (docs/demo/phase-8.md)\x1b[0m
  Sign in             http://acme.localhost:${PORT}      alice / demo   (admin: admin / demo)
  Drag onto Browse    tools/demo/fixtures/scan-contract-300dpi.tif   memo.docx
  Resumable upload    tools/demo/fixtures/big-1gb.pdf
  Arabic scan         tools/demo/fixtures/scan-arabic-letter.tif     (OCR language Auto or Arabic)
  Sidecar fault       pnpm demo:break-sidecar   then   pnpm demo:fix-sidecar
  Realtime stream     GET http://acme.localhost:${PORT}/api/v1/me/stream   (text/event-stream, cookie session)
  OCR language        Admin -> workspace settings (PATCH /api/v1/tenant {"ocrLanguage"}) and folder settings (PATCH /api/v1/folders/{id})
  Then                pnpm demo:verify 8   (automated version)
`);
} catch (e) {
  console.error(`\n\x1b[31mdemo:phase8 failed: ${e.message}\x1b[0m`);
  process.exit(1);
}
