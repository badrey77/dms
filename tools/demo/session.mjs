/**
 * Demo helpers: sign a user in through the BFF (real Keycloak login, like a browser) and call the API with the
 * session cookie + CSRF header. Used by demo:phase1/phase2 seeding and the isolation suite.
 */
import { randomUUID } from 'node:crypto';
import { cookieJar, login, request } from '../dev/login-flow.mjs';

export const PORT = process.env.DMS_EDGE_PORT ?? '8080';
export const origin = (slug) => `http://${slug}.localhost:${PORT}`;

/**
 * Sign `username` in on tenant `slug` (optionally through a brokered IdP alias). Keycloak's SSO cookies are
 * dropped first, so several users can sign in one after the other.
 */
export async function signIn(slug, username, password = 'demo', idpAlias) {
  cookieJar('auth.localhost:8180').clear();
  cookieJar('localhost:8180').clear();
  cookieJar(`${slug}.localhost:${PORT}`).clear();
  const s = await login(`${slug}.localhost:${PORT}`, username, password, idpAlias);
  const session = { slug, username, cookie: s.cookie, csrf: s.csrf };
  session.me = await api(session, 'GET', '/api/v1/me');
  return session;
}

/** Call the API as `session`; throws on an unexpected status unless `opts.expect` lists it. Returns parsed JSON. */
export async function api(session, method, path, body, opts = {}) {
  const r = await raw(session, method, path, body, opts);
  const want = opts.expect ?? [200, 201, 202, 204];
  if (!want.includes(r.status)) throw new Error(`${session.username}@${session.slug} ${method} ${path} -> ${r.status} ${r.body.slice(0, 300)}`);
  return r.json;
}

/** Same as {@link api} without the status check: `{status, headers, body, json}`. */
export async function raw(session, method, path, body, opts = {}) {
  const headers = { Cookie: session.cookie, ...(opts.headers ?? {}) };
  if (method !== 'GET' && method !== 'HEAD') headers['X-CSRF-Token'] = session.csrf;
  let payload;
  if (body instanceof Buffer) payload = body;
  else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const host = opts.host ?? origin(session.slug);
  const r = await request(`${host}${path}`, { method, headers, body: payload, cookies: false });
  let json = null;
  try {
    json = r.body ? JSON.parse(r.body) : null;
  } catch {
    json = null;
  }
  return { ...r, json };
}

/** Upload one small file straight into a folder (multipart `POST /ingest`). Returns the ingest job. */
export async function ingestFile(session, folderId, filename, bytes, contentType) {
  const boundary = `----dms${randomUUID().replaceAll('-', '')}`;
  const parts = [
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="targetFolderId"\r\n\r\n${folderId}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ];
  return api(session, 'POST', '/api/v1/ingest', Buffer.concat(parts), {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'Idempotency-Key': randomUUID() },
    expect: [201, 202],
  });
}

/** Wait until an ingest job is completed; returns the job (throws when it fails or takes too long). */
export async function waitForIngest(session, jobId, timeoutMs = 120_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const job = await api(session, 'GET', `/api/v1/ingest/${jobId}`);
    if (job.status === 'completed') return job;
    if (job.status === 'failed' || job.status === 'cancelled') throw new Error(`ingest ${jobId} ${job.status}: ${JSON.stringify(job.errors)}`);
    if (Date.now() > until) throw new Error(`ingest ${jobId} still ${job.status} after ${timeoutMs / 1000} s`);
    await new Promise((res) => setTimeout(res, 1000));
  }
}

/** Replace a resource's ACL (`kind` = folders | documents) with the given entries. */
export async function setAcl(session, kind, id, entries) {
  const r = await raw(session, 'GET', `/api/v1/${kind}/${id}/acl`);
  if (r.status !== 200) throw new Error(`GET ${kind}/${id}/acl -> ${r.status}`);
  return api(session, 'PUT', `/api/v1/${kind}/${id}/acl`, { inherit: false, entries }, { headers: { 'If-Match': r.headers.etag } });
}

export const PRESET = {
  viewer: ['readMeta', 'readContent'],
  editor: ['readMeta', 'readContent', 'download', 'annotate', 'editMeta', 'editContent', 'create', 'delete', 'redact', 'startWorkflow'],
  owner: [
    'readMeta',
    'readContent',
    'download',
    'annotate',
    'editMeta',
    'editContent',
    'create',
    'delete',
    'manageAcl',
    'viewUnredacted',
    'redact',
    'startWorkflow',
    'manageRecords',
  ],
};
