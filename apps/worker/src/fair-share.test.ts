import { describe, expect, it } from 'vitest';
import { FairShare } from './fair-share.js';

describe('FairShare', () => {
  it('caps a tenant without limiting the others', () => {
    const fs = new FairShare();
    const a = [fs.tryAcquire('a', 2), fs.tryAcquire('a', 2), fs.tryAcquire('a', 2)];
    expect(a.map((r) => r !== null)).toEqual([true, true, false]);
    // A flooding tenant at its cap does not take the slot of another tenant.
    expect(fs.tryAcquire('b', 2)).not.toBeNull();
    expect(fs.inFlight('a')).toBe(2);
  });

  it('frees a slot once, whatever the number of release calls', () => {
    const fs = new FairShare();
    const r = fs.tryAcquire('a', 1)!;
    expect(fs.tryAcquire('a', 1)).toBeNull();
    r();
    r();
    expect(fs.inFlight('a')).toBe(0);
    expect(fs.tryAcquire('a', 1)).not.toBeNull();
  });

  it('the cap is the weight: a larger cap gets more slots', () => {
    const fs = new FairShare();
    const grab = (t: string, cap: number) => Array.from({ length: 10 }, () => fs.tryAcquire(t, cap)).filter(Boolean).length;
    expect(grab('trial', 2)).toBe(2);
    expect(grab('enterprise', 8)).toBe(8);
  });
});
