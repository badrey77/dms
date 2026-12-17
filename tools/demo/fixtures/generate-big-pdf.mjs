#!/usr/bin/env node
/**
 * Generates tools/demo/fixtures/big-1gb.pdf (git-ignored): a valid one-page PDF carrying a ~1 GB attachment stream,
 * for the resumable-upload demo (Phase 8 step 5). Size: 1,000,000,000 bytes (just under the sidecar's 1 GiB source
 * cap, so pdfium can still open it). The payload is pseudo-random so nothing compresses it away.
 *
 *   node tools/demo/fixtures/generate-big-pdf.mjs [--bytes N] [--out path]
 */
import { createWriteStream, existsSync, statSync } from 'node:fs';
import { randomFillSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const TARGET = Number(arg('bytes', 1_000_000_000));
const out = arg('out', fileURLToPath(new URL('./big-1gb.pdf', import.meta.url)));
if (existsSync(out) && statSync(out).size === TARGET) {
  console.log(`${out} already exists (${TARGET} bytes)`);
  process.exit(0);
}

const head = Buffer.from(
  [
    '%PDF-1.7',
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(payload.bin) 5 0 R] >> >> >>\nendobj',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> >>\nendobj',
    '',
  ].join('\n'),
);
const content = Buffer.from('BT /F1 24 Tf 72 760 Td (Large upload demo: about 1 GB) Tj ET');
const page4 = Buffer.concat([
  Buffer.from(`4 0 obj\n<< /Length ${content.length} >>\nstream\n`),
  content,
  Buffer.from('\nendstream\nendobj\n'),
]);
const fileSpecPrefix = (len) =>
  Buffer.from(`5 0 obj\n<< /Type /Filespec /F (payload.bin) /EF << /F 6 0 R >> >>\nendobj\n6 0 obj\n<< /Type /EmbeddedFile /Length ${len} >>\nstream\n`);
const tail = Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R /Size 7 >>\n%%EOF\n');
// xref is optional for readers that rebuild it (pdfium does); `trailer` + `%%EOF` keep strict scanners happy.
const fixed = head.length + page4.length + fileSpecPrefix(0).length + tail.length;
let payload = TARGET - fixed;
payload -= String(payload).length - 1; // the /Length digits
const prefix = fileSpecPrefix(payload);
payload = TARGET - (head.length + page4.length + prefix.length + tail.length);

const ws = createWriteStream(out);
const write = (b) => new Promise((resolve, reject) => ws.write(b, (e) => (e ? reject(e) : resolve())));
await write(head);
await write(page4);
await write(prefix);
const chunk = Buffer.alloc(8 * 1024 * 1024);
for (let left = payload; left > 0; left -= chunk.length) {
  randomFillSync(chunk);
  await write(left >= chunk.length ? chunk : chunk.subarray(0, left));
}
await write(tail);
await new Promise((resolve) => ws.end(resolve));
console.log(`${out}: ${statSync(out).size} bytes`);
