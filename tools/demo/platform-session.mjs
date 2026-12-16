/**
 * Platform-side demo helpers: an operator token from the `platform` realm (direct grant of the dev client
 * `dms-platform-cli`, created by `pnpm demo:phase7`) and calls to `/platform/v1` through the edge on platform.localhost.
 */
import { request } from '../dev/login-flow.mjs';

export const PORT = process.env.DMS_EDGE_PORT ?? '8080';
export const KC = process.env.KEYCLOAK_URL ?? 'http://localhost:8180';

export async function operatorToken(username = 'operator', password = 'demo') {
  const r = await fetch(`${KC}/realms/platform/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'password', client_id: 'dms-platform-cli', username, password }),
  });
  if (!r.ok) throw new Error(`operator sign-in failed: ${r.status} ${(await r.text()).slice(0, 200)} (run pnpm demo:phase7 first)`);
  return (await r.json()).access_token;
}

/** `{status, json}`; throws on a status outside `expect` (default 2xx). */
export async function platformRaw(token, method, path, body, host = `platform.localhost:${PORT}`) {
  const headers = { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) };
  const r = await request(`http://${host}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, cookies: false });
  let json = null;
  try {
    json = r.body ? JSON.parse(r.body) : null;
  } catch {
    json = null;
  }
  return { status: r.status, json, body: r.body };
}

export async function platformApi(token, method, path, body, expect = [200, 201, 202, 204]) {
  const r = await platformRaw(token, method, path, body);
  if (!expect.includes(r.status)) throw new Error(`${method} ${path} -> ${r.status} ${r.body.slice(0, 300)}`);
  return r.json;
}
