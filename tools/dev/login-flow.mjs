#!/usr/bin/env node
/**
 * Drive the BFF login (Authorization Code + PKCE through Keycloak) like a browser, without a browser.
 * Every *.localhost host is sent to 127.0.0.1 (Node cannot resolve *.localhost on all platforms), and
 * Keycloak's Secure cookies are kept over http (as browsers do on localhost).
 *
 *   node tools/dev/login-flow.mjs <tenant-host:port> <username> <password> [idp-alias]
 *   e.g. node tools/dev/login-flow.mjs acme.localhost:3000 alice demo
 *        node tools/dev/login-flow.mjs globex.localhost:3000 gina demo globex-sso
 *
 * Prints JSON {cookie, csrf, me}; `cookie` is the tenant's Cookie header (dms_sid + dms_csrf).
 * Also usable as a module: `import { login, request } from './login-flow.mjs'`.
 */
import http from 'node:http';

/** host → 'path|name' → {path, name, value} */
const jars = new Map();

function jarFor(host) {
  const h = host.replace(/:\d+$/, '');
  if (!jars.has(h)) jars.set(h, new Map());
  return jars.get(h);
}

export function request(url, { method = 'GET', headers = {}, body, cookies = true } = {}) {
  const u = new URL(url);
  const jar = jarFor(u.host);
  const cookieHeader = [...jar.values()].filter((c) => u.pathname.startsWith(c.path)).map((c) => `${c.name}=${c.value}`).join('; ');
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: u.hostname.endsWith('localhost') ? '127.0.0.1' : u.hostname,
        port: u.port || 80,
        path: u.pathname + u.search,
        method,
        headers: { Host: u.host, ...(cookies && cookieHeader ? { Cookie: cookieHeader } : {}), ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const bodyBytes = Buffer.concat(chunks);
          const data = bodyBytes.toString('utf8');
          for (const sc of res.headers['set-cookie'] ?? []) {
            const [pair, ...attrs] = sc.split(';');
            const path = attrs.map((a) => a.trim()).find((a) => /^path=/i.test(a))?.slice(5) || '/';
            const i = pair.indexOf('=');
            const name = pair.slice(0, i).trim();
            const value = pair.slice(i + 1).trim();
            if (/max-age=0|expires=thu, 01 jan 1970/i.test(sc) || value === '') jar.delete(`${path}|${name}`);
            else jar.set(`${path}|${name}`, { path, name, value });
          }
          const location = res.headers.location ? new URL(res.headers.location, url).href : undefined;
          resolve({ status: res.statusCode, headers: res.headers, body: data, bodyBytes, location });
        });
      },
    );
    req.on('error', reject);
    if (body) req.end(body);
    else req.end();
  });
}

const decode = (s) => s.replace(/&amp;/g, '&');

export async function login(hostport, username, password, idpAlias) {
  const base = `http://${hostport}`;
  let r = await request(`${base}/auth/login?returnTo=/`);
  if (r.status !== 302) throw new Error(`/auth/login → ${r.status} ${r.body}`);
  r = await request(r.location);
  if (idpAlias) {
    const m = r.body.match(new RegExp(`href="([^"]*broker/${idpAlias}/login[^"]*)"`));
    if (!m) throw new Error(`IdP button ${idpAlias} not found on the tenant login page`);
    r = await request(new URL(decode(m[1]), 'http://auth.localhost:8180').href);
    while (r.status >= 300 && r.status < 400 && r.location) r = await request(r.location);
  }
  const action = r.body.match(/action="([^"]*)"/);
  if (!action) throw new Error('login form not found');
  r = await request(decode(action[1]), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username, password }).toString(),
  });
  for (let i = 0; i < 10 && r.location && !r.location.startsWith(`${base}/auth/callback`); i++) r = await request(r.location);
  if (!r.location?.startsWith(`${base}/auth/callback`)) {
    const msg = r.body.match(/id="input-error[^>]*>\s*([^<]+)/)?.[1] ?? r.body.match(/kc-feedback-text">([^<]+)/)?.[1];
    throw new Error(`did not reach the callback (status ${r.status}${msg ? `: ${msg.trim()}` : ''})`);
  }
  r = await request(r.location);
  if (r.status !== 302) throw new Error(`/auth/callback → ${r.status} ${r.body}`);
  const jar = jarFor(hostport);
  const sid = (jar.get('/|dms_sid') ?? jar.get('/|__Host-dms_sid'))?.value;
  const csrf = (jar.get('/|dms_csrf') ?? jar.get('/|__Host-dms_csrf'))?.value;
  return { cookie: `dms_sid=${sid}; dms_csrf=${csrf}`, csrf };
}

/** Access token straight from a tenant realm (for bearer tests); needs directAccessGrants, so not used by default. */
export function cookieJar(host) {
  return jarFor(host);
}

if (import.meta.url === new URL(`file://${process.argv[1]?.replace(/\\/g, '/').replace(/^\/?/, '/')}`).href) {
  const [hostport, user, pass, idp] = process.argv.slice(2);
  if (!hostport || !user || !pass) {
    console.error('usage: node tools/dev/login-flow.mjs <tenant-host:port> <username> <password> [idp-alias]');
    process.exit(2);
  }
  try {
    const s = await login(hostport, user, pass, idp);
    const me = await request(`http://${hostport}/api/v1/me`, { cookies: false, headers: { Cookie: s.cookie } });
    console.log(JSON.stringify({ ...s, me: JSON.parse(me.body) }, null, 2));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
