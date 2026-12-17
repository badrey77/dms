import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signWebhook } from './metering.service.js';
import { formatBytes } from './quota-check.js';
import { mergeQuota } from './quota.service.js';

describe('signWebhook', () => {
  it('signs "<t>.<body>" with HMAC-SHA256 and the given timestamp', () => {
    const body = '{"type":"tenant.usage_reported"}';
    const expected = createHmac('sha256', 's3cret').update(`1700000000.${body}`).digest('hex');
    expect(signWebhook('s3cret', body, 1700000000)).toBe(`t=1700000000,v1=${expected}`);
  });

  it('changes with the secret, the body and the timestamp', () => {
    const a = signWebhook('a', 'x', 1);
    expect(signWebhook('b', 'x', 1)).not.toBe(a);
    expect(signWebhook('a', 'y', 1)).not.toBe(a);
    expect(signWebhook('a', 'x', 2)).not.toBe(a);
  });

  it('defaults the timestamp to now (unix seconds)', () => {
    const t = Number(/^t=(\d+),v1=[0-9a-f]{64}$/.exec(signWebhook('k', 'b'))?.[1]);
    expect(Math.abs(t - Date.now() / 1000)).toBeLessThan(5);
  });
});

describe('mergeQuota', () => {
  it('fills defaults, then plan values, then overrides', () => {
    const q = mergeQuota({ storageBytes: 1000, users: 5 }, { storageBytes: 20 * 1024 ** 2 });
    expect(q.storageBytes).toBe(20 * 1024 ** 2);
    expect(q.users).toBe(5);
    expect(q.documents).toBeNull();
    expect(q.maxFileBytes).toBe(2147483648);
    expect(q.apiRatePerMinute).toBe(1200);
  });

  it('an explicit null override lifts a plan limit', () => {
    expect(mergeQuota({ users: 5 }, { users: null }).users).toBeNull();
  });
});

describe('formatBytes', () => {
  it('uses binary units with at most one decimal', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(20 * 1024 ** 2)).toBe('20 MB');
    expect(formatBytes(25 * 1024 ** 2 + 1)).toBe('25 MB');
    expect(formatBytes(3 * 1024 ** 3)).toBe('3 GB');
  });
});
