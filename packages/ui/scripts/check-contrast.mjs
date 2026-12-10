#!/usr/bin/env node
// CI gate (T0.41): fails if any declared foreground/background token pair is below its WCAG minimum.
// Usage: pnpm --filter @dms/ui contrast
import { fileURLToPath } from 'node:url';
import { runCheck } from './contrast.mjs';

const theme = fileURLToPath(new URL('../src/styles/theme.css', import.meta.url));
const pairs = fileURLToPath(new URL('../src/styles/contrast-pairs.json', import.meta.url));

const results = runCheck(theme, pairs);
let failed = 0;
for (const r of results) {
  const mark = r.ok ? 'ok  ' : 'FAIL';
  if (!r.ok) failed++;
  console.log(`${mark} ${r.ratio.toFixed(2).padStart(5)} (min ${r.min})  ${r.fg} on ${r.bg}${r.error ? `  ${r.error}` : ''}${r.use ? `  — ${r.use}` : ''}`);
}
console.log(`\n${results.length - failed}/${results.length} pairs pass.`);
process.exit(failed ? 1 : 0);
