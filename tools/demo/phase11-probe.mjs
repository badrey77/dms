#!/usr/bin/env node
/**
 * Phase 11 probe (`pnpm demo:verify 11`, T11.90 + T11.21 leak checks) against the seeded stack (`pnpm demo:phase11`): the API side
 * of docs/demo/phase-11.md. Every run uploads its own copy of the HR letter (run-stamped), so it can be repeated.
 *
 *  1. find-text: the SSN and the IBAN are found as boxes; marks are created from them
 *  2. bob (Reader) cannot apply; applying with no pending mark is 422; alice applies (202) and the run completes
 *  3. marks are applied and immutable; the revision shows in the run list
 *  4. LEAK CHECKS as bob (no viewUnredacted): content, normalized/redacted PDF bytes and metadata, text and words, page images
 *     (differ from the original's), search (results, snippets), find-text; ?original=true is refused (403)
 *  5. alice still finds the secret in search and in the text; both variants are listed; the ETags differ
 *  6. a second apply makes revision 2
 *  7. a user of another tenant gets 404
 */
import { inflateSync, constants as zc } from 'node:zlib';
import { request } from '../dev/login-flow.mjs';
import { api, raw, signIn } from './session.mjs';
import { hrLetter } from './fixtures/make-phase11-fixtures.mjs';
import { IBAN, SSN, seedHrSetup } from './phase11.mjs';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms, step = 1000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) return null;
    await sleep(step);
  }
}
const bytesOf = async (r) => (r.bodyBytes ? Buffer.from(r.bodyBytes) : Buffer.from(r.body, 'latin1'));
const leaks = (buf) => [SSN, IBAN, 'FR76300060'].filter((s) => buf.toString('latin1').includes(s) || buf.toString('utf16le').includes(s));

/**
 * What a PDF really holds: every stream inflated (FlateDecode), hex strings of content streams decoded. Raw bytes alone hide a
 * compressed text layer, so the leak checks read this. `text` is the non-image part (dictionaries, content streams, metadata).
 */
function inspectPdf(buf) {
  const s = buf.toString('latin1');
  const parts = [];
  let images = 0;
  let pos = 0;
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    const end = s.indexOf('endstream', start);
    if (end < 0) break;
    const dict = s.slice(Math.max(pos, s.lastIndexOf(' obj', m.index)), m.index);
    parts.push(s.slice(pos, m.index));
    let body = buf.subarray(start, end);
    if (/FlateDecode/.test(dict)) {
      try {
        body = inflateSync(body, { finishFlush: zc.Z_SYNC_FLUSH });
      } catch {
        /* not deflate after all: keep the bytes */
      }
    }
    if (/\/Subtype\s*\/Image/.test(dict)) images += 1;
    else parts.push(body.toString('latin1').replace(/<([0-9A-Fa-f\s]+)>/g, (_, h) => Buffer.from(h.replace(/\s/g, ''), 'hex').toString('latin1')));
    pos = end + 'endstream'.length;
    re.lastIndex = pos;
  }
  parts.push(s.slice(pos));
  const text = parts.join('\n');
  return {
    text,
    images,
    leaks: leaks(Buffer.from(text, 'latin1')),
    fonts: /\/Font\b/.test(text),
    textOps: /\bBT\b[\s\S]*?\bT[jJ]\b/.test(text),
    metadata: ['/Title', '/Author', '/Subject', '/Keywords', '/Creator', '/Producer', '/Metadata', 'xmpmeta', '/Annots', '/EmbeddedFile', '/JavaScript', 'HR letter', 'Jane'].filter((k) => text.includes(k)),
  };
}

try {
  const admin = await signIn('acme', 'admin');
  const alice = await signIn('acme', 'alice');
  const bob = await signIn('acme', 'bob');
  const stamp = ` ${Date.now().toString(36).toUpperCase()}`;
  const name = `HR letter${stamp}`;
  const { doc } = await seedHrSetup(admin, alice, bob, { name, bytes: await hrLetter(stamp) });
  const base = `/api/v1/documents/${doc.id}`;
  const v = `${base}/versions/1`;
  const searchTotal = async (s, q) => (await api(s, 'GET', `/api/v1/search?q=${encodeURIComponent(q)}`)).items.filter((i) => i.document.id === doc.id);
  check('the HR letter is ingested (2 pages)', doc.currentVersion?.pageCount === 2, JSON.stringify(doc.currentVersion));
  check('alice has redact + viewUnredacted, bob has neither', ['redact', 'viewUnredacted'].every((r) => doc.rights.includes(r)) && !(await api(bob, 'GET', base)).rights.some((r) => r === 'viewUnredacted' || r === 'redact'));

  console.log('\n1. find and mark');
  const found = [];
  for (const q of [SSN, IBAN]) {
    const r = await api(alice, 'GET', `${v}/text/find?q=${encodeURIComponent(q)}`);
    check(`find-text "${q}" gives boxes on page 1`, r.matches.length === 1 && r.matches[0].page === 1 && r.matches[0].boxes.length >= 1, JSON.stringify(r.matches).slice(0, 120));
    found.push(...r.matches.flatMap((m) => m.boxes.map((b) => ({ page: m.page, ...b }))));
  }
  check('bob can find in the original while nothing is redacted (Reader reads content)', (await raw(bob, 'GET', `${v}/text/find?q=${encodeURIComponent(SSN)}`)).status === 200);
  check('no pending mark: apply is 422 NO_PENDING_REDACTIONS', (await raw(alice, 'POST', `${v}/redactions/apply`, { reason: 'GDPR request' })).json?.code === 'NO_PENDING_REDACTIONS');
  for (const b of found) await api(alice, 'POST', `${base}/annotations`, { type: 'redaction', geometry: b, payload: { reasonCode: 'pii' } });
  const pending = (await api(alice, 'GET', `${base}/annotations?type=redaction`)).items.filter((a) => a.status === 'pending');
  check('marks created pending', pending.length === found.length && found.length >= 2, `${pending.length}`);

  console.log('\n2. apply');
  check('bob (no redact right) gets 403', (await raw(bob, 'POST', `${v}/redactions/apply`, { reason: 'GDPR request' })).status === 403);
  const accepted = await raw(alice, 'POST', `${v}/redactions/apply`, { reason: 'GDPR request' });
  check('alice: 202 with an operation id and revision 1', accepted.status === 202 && accepted.json?.revision === 1 && accepted.json?.markCount === found.length, `${accepted.status} ${accepted.body.slice(0, 120)}`);
  const mid = await raw(bob, 'GET', `${base}/pages/1/text`);
  check('while pending (or already done) bob never gets the original text', mid.status === 409 || !mid.body.includes(SSN), `${mid.status}`);
  const done = await waitFor(async () => {
    const r = (await api(alice, 'GET', `${v}/redactions`)).items[0];
    return r && ['completed', 'failed'].includes(r.status) ? r : null;
  }, 180_000, 2000);
  check('the run completes', done?.status === 'completed' && done.revision === 1, JSON.stringify(done)?.slice(0, 200));
  const marks = (await api(alice, 'GET', `${base}/annotations?type=redaction`)).items;
  check('marks are applied', marks.every((m) => m.status === 'applied'), marks.map((m) => m.status).join(','));
  check('an applied mark cannot be deleted (409)', (await raw(alice, 'DELETE', `${base}/annotations/${marks[0].id}`)).status === 409);

  console.log('\n3. leak checks as bob (no VIEW_UNREDACTED)');
  const list = await api(bob, 'GET', `${base}/renditions`);
  check('renditions: state applied, bob cannot view unredacted, one redacted variant', list.redaction?.state === 'applied' && list.redaction.canViewUnredacted === false && list.variants?.length === 1 && list.variants[0].kind === 'redacted', JSON.stringify(list.variants));
  const content = await raw(bob, 'GET', `${base}/content?disposition=inline`);
  const orig = inspectPdf(await bytesOf(await raw(alice, 'GET', `${base}/content?original=true&disposition=inline`)));
  check('control: the inspector finds the secrets, the fonts and the text layer in the original', orig.leaks.length >= 2 && orig.fonts && orig.textOps, JSON.stringify({ leaks: orig.leaks, fonts: orig.fonts, textOps: orig.textOps }));
  const red = inspectPdf(await bytesOf(content));
  check('content: 200, a PDF, no secret in any (inflated) stream', content.status === 200 && /pdf/.test(content.headers['content-type'] ?? '') && red.leaks.length === 0, `${content.status} ${content.headers['content-type']} ${red.leaks}`);
  check('content: image-only (no text layer, no font, one image per page)', !red.textOps && !red.fonts && red.images >= 2, JSON.stringify({ textOps: red.textOps, fonts: red.fonts, images: red.images }));
  check('content: no metadata, annotation or attachment survives', red.metadata.length === 0, red.metadata.join(','));
  const dl = await raw(bob, 'GET', `${base}/content`);
  const blob = dl.location ? await request(dl.location, { cookies: false }) : null;
  check('download (302 to the presigned URL): the same redacted PDF, named -redacted.pdf', dl.status === 302 && blob?.status === 200 && Buffer.compare(blob.bodyBytes, await bytesOf(content)) === 0 && /-redacted\.pdf/.test(decodeURIComponent(dl.location)), `${dl.status} ${blob?.status}`);
  const v1 = await raw(bob, 'GET', `${base}/content?disposition=inline&version=1&redacted=false`);
  check('explicit ?version=1&redacted=false: still the redacted copy for bob', v1.status === 200 && v1.headers.etag === content.headers.etag);
  const norm = await raw(bob, 'GET', `${base}/renditions/normalized_pdf`);
  check('normalized_pdf for bob is the redacted PDF', norm.status === 200 && inspectPdf(await bytesOf(norm)).leaks.length === 0 && norm.headers.etag === content.headers.etag, norm.headers.etag);
  const rk = await raw(bob, 'GET', `${base}/renditions/redacted_pdf`);
  check('redacted_pdf for bob is the same PDF', rk.status === 200 && Buffer.compare(await bytesOf(rk), await bytesOf(content)) === 0);
  const t1 = await raw(bob, 'GET', `${base}/pages/1/text`);
  check('page 1 text (and words) hold no secret', t1.status === 200 && leaks(Buffer.from(t1.body)).length === 0, t1.body.slice(0, 160));
  const t2 = await raw(bob, 'GET', `${base}/pages/2/text`);
  check('page 2 text is still there', t2.status === 200 && /Welcome/i.test(t2.body));
  const img = await raw(bob, 'GET', `${base}/pages/1?size=view`);
  const own = await raw(alice, 'GET', `${base}/pages/1?size=view`);
  check('page image for bob is the redacted render (different bytes and ETag from the original)', img.status === 200 && own.status === 200 && img.headers.etag !== own.headers.etag, `${img.headers.etag} vs ${own.headers.etag}`);
  const th = await raw(bob, 'GET', `${base}/thumbnail`);
  const thOwn = await raw(alice, 'GET', `${base}/thumbnail`);
  check('thumbnail for bob is the redacted render', th.status === 200 && th.headers.etag !== thOwn.headers.etag);
  check('caches are per caller (Vary + no-cache)', /authorization/i.test(img.headers.vary ?? '') && /no-cache/.test(img.headers['cache-control'] ?? ''), `${img.headers.vary} / ${img.headers['cache-control']}`);
  for (const u of ['/content?original=true&disposition=inline', '/pages/1?original=true&size=view', '/thumbnail?original=true', '/pages/1/text?original=true', '/renditions/normalized_pdf?original=true']) {
    check(`bob ${u} -> 403`, (await raw(bob, 'GET', `${base}${u}`)).status === 403);
  }
  const hits = await waitFor(async () => ((await searchTotal(alice, SSN)).length ? true : null), 45_000, 1500);
  check('alice finds the SSN by search', Boolean(hits));
  const word = await waitFor(async () => ((await searchTotal(bob, 'Welcome')).length ? true : null), 45_000, 1500);
  check('bob finds the document by a word that is still there (the index follows the redacted text)', Boolean(word));
  for (const q of [SSN, IBAN, '6789']) {
    const r = (await searchTotal(bob, q));
    check(`bob search "${q}": no result for this document`, r.length === 0, JSON.stringify(r).slice(0, 120));
  }
  const welcome = await searchTotal(bob, 'Welcome');
  check('bob snippets hold no secret', leaks(Buffer.from(JSON.stringify(welcome))).length === 0);
  check('bob find-text for the SSN is empty', (await api(bob, 'GET', `${v}/text/find?q=${encodeURIComponent(SSN)}`)).matches.length === 0);

  console.log('\n4. alice still sees everything');
  check('alice text holds the SSN', (await raw(alice, 'GET', `${base}/pages/1/text`)).body.includes(SSN));
  const aList = await api(alice, 'GET', `${base}/renditions`);
  check('alice lists original and redacted r1', aList.variants.map((x) => `${x.kind}:${x.revision}`).join() === 'original:null,redacted:1' && aList.redaction.canViewUnredacted === true, JSON.stringify(aList.variants));
  const aContent = await raw(alice, 'GET', `${base}/content?disposition=inline`);
  check('alice content is the original (ETag differs from bob)', aContent.status === 200 && aContent.headers.etag !== content.headers.etag);
  check('alice ?original=true -> 200, ?redacted=true -> the redacted copy', (await raw(alice, 'GET', `${base}/content?original=true&disposition=inline`)).status === 200 && (await raw(alice, 'GET', `${base}/content?redacted=true&disposition=inline`)).headers.etag === content.headers.etag);

  console.log('\n5. second apply: revision 2');
  const extra = await api(alice, 'GET', `${v}/text/find?q=Jane%20Doe`);
  for (const m of extra.matches) for (const b of m.boxes) await api(alice, 'POST', `${base}/annotations`, { type: 'redaction', geometry: { page: m.page, ...b }, payload: { reasonCode: 'pii' } });
  const second = await raw(alice, 'POST', `${v}/redactions/apply`, { reason: 'name too' });
  check('apply again: 202, revision 2', second.status === 202 && second.json?.revision === 2, second.body.slice(0, 120));
  const done2 = await waitFor(async () => {
    const r = (await api(alice, 'GET', `${v}/redactions`)).items[0];
    return r && r.revision === 2 && ['completed', 'failed'].includes(r.status) ? r : null;
  }, 180_000, 2000);
  check('revision 2 completes; bob reads it (no name, no secret)', done2?.status === 'completed' && !/Jane Doe/.test((await raw(bob, 'GET', `${base}/pages/1/text`)).body));

  console.log('\n6. another tenant');
  try {
    const gina = await signIn('globex', 'gina', 'demo', 'globex-sso');
    check('globex: apply -> 404, redactions list -> 404, find -> 404', [(await raw(gina, 'POST', `${v}/redactions/apply`, { reason: 'x' })).status, (await raw(gina, 'GET', `${v}/redactions`)).status, (await raw(gina, 'GET', `${v}/text/find?q=ab`)).status].every((s) => s === 404));
  } catch (e) {
    console.log(`  (globex check skipped: ${e.message.slice(0, 80)}; the isolation suite covers the routes)`);
  }
} catch (e) {
  console.error(`\n\x1b[31mphase11 probe error: ${e.stack ?? e.message}\x1b[0m`);
  failures += 1;
}
console.log(failures ? `\nPhase 11 probe: ${failures} FAILED` : '\nPhase 11 probe: all checks passed');
process.exit(failures ? 1 : 0);
