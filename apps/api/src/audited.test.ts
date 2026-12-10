/**
 * T1.03: every mutating route (POST/PUT/PATCH/DELETE) of every API controller carries @Audited. Fails on any
 * route without it — including routes PIPE adds (register controllers in API_CONTROLLERS).
 */
import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { describe, expect, it } from 'vitest';
import { API_CONTROLLERS } from './app.module.js';
import { AUDITED, type AuditedMeta } from './http/audited.js';

const MUTATING = new Set([RequestMethod.POST, RequestMethod.PUT, RequestMethod.PATCH, RequestMethod.DELETE]);

function routes() {
  const out: { route: string; method: RequestMethod; audited: AuditedMeta | undefined }[] = [];
  for (const ctrl of API_CONTROLLERS) {
    const base = String(Reflect.getMetadata(PATH_METADATA, ctrl) ?? '');
    const proto = ctrl.prototype as unknown as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(proto)) {
      const handler = proto[name];
      if (name === 'constructor' || typeof handler !== 'function') continue;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      if (method === undefined) continue;
      const path = String(Reflect.getMetadata(PATH_METADATA, handler) ?? '');
      out.push({ route: `${RequestMethod[method]} /${base}/${path}`.replace(/\/+/g, '/'), method, audited: Reflect.getMetadata(AUDITED, handler) });
    }
  }
  return out;
}

describe('@Audited coverage (T1.03)', () => {
  it('finds the routes', () => {
    expect(routes().length).toBeGreaterThan(10);
  });

  it('every mutating route is audited', () => {
    const missing = routes()
      .filter((r) => MUTATING.has(r.method) && !r.audited)
      .map((r) => r.route);
    expect(missing).toEqual([]);
  });

  it('audit actions are <resource>.<verb_snake>', () => {
    for (const r of routes()) if (r.audited) expect(r.audited.action).toMatch(/^[a-z][a-z_]*\.[a-z][a-z_]*$/);
  });
});
