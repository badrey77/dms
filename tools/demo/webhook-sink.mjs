#!/usr/bin/env node
/**
 * Webhook sink of the Phase 7 demo (T7.05, :8099): receives the signed `tenant.usage_reported` webhooks, verifies the
 * `x-dms-signature` header (`t=<unix>,v1=<hex HMAC-SHA256("<t>.<raw body>")>`) and lists what it received.
 *
 *   POST /hook          the webhook endpoint (204; 401 on a bad signature, the delivery is still listed as invalid)
 *   GET  /              HTML list of the deliveries (newest first)
 *   GET  /deliveries    the same as JSON (used by demo:meter-usage and the phase 7 probe)
 *   DELETE /deliveries  forget them
 *
 * Runs as the `webhook-sink` compose service (profile app); `node tools/demo/webhook-sink.mjs` works too.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 8099);
const SECRET = process.env.USAGE_WEBHOOK_SECRET ?? 'dev-usage-webhook-secret';
const deliveries = [];

function verify(header, body) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(header ?? ''));
  if (!m) return false;
  if (Math.abs(Date.now() / 1000 - Number(m[1])) > 600) return false;
  const want = createHmac('sha256', SECRET).update(`${m[1]}.${body}`).digest();
  return timingSafeEqual(want, Buffer.from(m[2], 'hex'));
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://sink');
  if (req.method === 'GET' && url.pathname === '/healthz') return void res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n');
  if (req.method === 'GET' && url.pathname === '/deliveries') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ items: deliveries }));
  if (req.method === 'DELETE' && url.pathname === '/deliveries') {
    deliveries.length = 0;
    return void res.writeHead(204).end();
  }
  if (req.method === 'GET' && url.pathname === '/') {
    const rows = deliveries
      .map((d) => `<tr><td>${esc(d.receivedAt)}</td><td>${esc(d.type)}</td><td>${esc(d.slug)}</td><td>${esc(d.day)}</td><td>${d.validSignature ? 'valid' : '<b>INVALID</b>'}</td><td><code>${esc(d.signature)}</code></td></tr>`)
      .join('');
    return void res
      .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      .end(`<!doctype html><meta charset="utf-8"><title>Usage webhook sink</title><style>body{font:14px system-ui;margin:2rem}td,th{padding:.3rem .8rem;text-align:left;border-bottom:1px solid #ddd}</style><h1>tenant.usage_reported (${deliveries.length})</h1><table><tr><th>received</th><th>event</th><th>tenant</th><th>day</th><th>signature</th><th>header</th></tr>${rows}</table>`);
  }
  if (req.method === 'POST' && url.pathname === '/hook') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const signature = String(req.headers['x-dms-signature'] ?? '');
      const valid = verify(signature, body);
      let parsed = {};
      try {
        parsed = JSON.parse(body);
      } catch {}
      deliveries.unshift({
        receivedAt: new Date().toISOString(),
        type: parsed.type ?? '?',
        slug: parsed.payload?.slug ?? '?',
        day: parsed.payload?.day ?? '?',
        payload: parsed.payload ?? null,
        signature,
        validSignature: valid,
        deliveryId: req.headers['x-dms-delivery'] ?? null,
      });
      if (deliveries.length > 500) deliveries.length = 500;
      res.writeHead(valid ? 204 : 401).end();
    });
    return;
  }
  res.writeHead(404).end();
}).listen(PORT, '0.0.0.0', () => console.log(`webhook sink on :${PORT}`));
