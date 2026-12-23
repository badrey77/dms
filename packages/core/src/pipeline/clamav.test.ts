import { describe, expect, it } from 'vitest';
import { DisabledScanner, SCAN_DISABLED_ENGINE } from './clamav.js';

describe('DisabledScanner (MALWARE_SCAN=off)', () => {
  it('drains the stream, reports it clean and records the engine as disabled', async () => {
    let read = 0;
    async function* chunks(): AsyncIterable<Uint8Array> {
      for (const c of [Buffer.from('abc'), Buffer.from('defg')]) {
        read += c.length;
        yield c;
      }
    }
    const s = new DisabledScanner();
    await expect(s.scan(chunks())).resolves.toEqual({ infected: false });
    expect(read).toBe(7);
    await expect(s.version()).resolves.toBe(SCAN_DISABLED_ENGINE);
  });
});
