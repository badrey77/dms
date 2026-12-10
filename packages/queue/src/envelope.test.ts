import { describe, expect, it } from 'vitest';
import { InvalidEnvelopeError, openEnvelope, prepareSend, TenantContextError } from './envelope.js';
import { defineQueue } from './queue-definition.js';

const T = '0190a8e2-7c4b-7def-8abc-0123456789ab';
const U = '0190a8e2-7c4b-7def-8abc-0123456789ff';
const tenantQ = defineQueue<{ n: number }>('test.tenant');
const platformQ = defineQueue<{ n: number }>('test.platform', { platform: true });

describe('prepareSend', () => {
  it('requires a UUID tenantId on tenant queues', () => {
    expect(() => prepareSend(tenantQ, { n: 1 }, {})).toThrow(TenantContextError);
    expect(() => prepareSend(tenantQ, { n: 1 }, { tenantId: 'acme' })).toThrow(TenantContextError);
    expect(() => prepareSend(tenantQ, { n: 1 }, { tenantId: T, userId: 'bob' })).toThrow(TenantContextError);
  });

  it('builds the envelope, namespaces singleton keys and groups by tenant', () => {
    const p = prepareSend(tenantQ, { n: 1 }, { tenantId: T, userId: U, traceparent: 'tp', singletonKey: 'k' });
    expect(p.envelope).toEqual({ v: 1, tenantId: T, userId: U, traceparent: 'tp', payload: { n: 1 } });
    expect(p.singletonKey).toBe(`${T}:k`);
    expect(p.groupId).toBe(T);
  });

  it('forbids tenantId on platform queues', () => {
    expect(() => prepareSend(platformQ, { n: 1 }, { tenantId: T })).toThrow(TenantContextError);
    const p = prepareSend(platformQ, { n: 1 }, { singletonKey: 'k' });
    expect(p.envelope.tenantId).toBeNull();
    expect(p.singletonKey).toBe('k');
    expect(p.groupId).toBeUndefined();
  });

  it('runs the payload validator', () => {
    const q = defineQueue<{ n: number }>('test.validated', {
      parse: (d) => {
        if (typeof (d as { n?: unknown }).n !== 'number') throw new Error('bad');
        return d;
      },
    });
    expect(() => prepareSend(q, { n: 'x' } as unknown as { n: number }, { tenantId: T })).toThrow('bad');
  });
});

describe('openEnvelope', () => {
  it('rejects missing or foreign envelopes', () => {
    expect(() => openEnvelope(tenantQ, { n: 1 })).toThrow(InvalidEnvelopeError);
    expect(() => openEnvelope(tenantQ, { v: 1, tenantId: null, payload: {} })).toThrow(InvalidEnvelopeError);
    expect(() => openEnvelope(platformQ, { v: 1, tenantId: T, payload: {} })).toThrow(InvalidEnvelopeError);
  });

  it('round-trips', () => {
    const { envelope } = prepareSend(tenantQ, { n: 2 }, { tenantId: T });
    expect(openEnvelope(tenantQ, JSON.parse(JSON.stringify(envelope)))).toEqual(envelope);
  });
});

describe('defineQueue', () => {
  it('validates names and applies defaults', () => {
    expect(() => defineQueue('Bad Name')).toThrow();
    const q = defineQueue('ingest.scan', { retryLimit: 3 });
    expect(q.options).toMatchObject({ retryLimit: 3, retryBackoff: true, expireInSeconds: 120 });
    expect(q.platform).toBe(false);
  });
});
