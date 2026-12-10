/**
 * The `scan` stage's ClamAV client against a real clamd (T1.24): EICAR is found, clean corpus files pass,
 * the engine version is readable. Skipped with SKIP_CLAMAV_IT=1 (signature DB load takes 30-90 s).
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClamAvScanner } from '@dms/core';
import { clamavTestsEnabled, startClamd, type TestClamd } from '@dms/testing';

const CORPUS = new URL('../../../services/imaging/tests/corpus/', import.meta.url);
const EICAR = Buffer.from(
  ['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join(''),
);

async function* once(b: Uint8Array) {
  yield b;
}

describe.skipIf(!clamavTestsEnabled())('ClamAvScanner against clamd', () => {
  let clamd: TestClamd;
  let scanner: ClamAvScanner;

  beforeAll(async () => {
    clamd = await startClamd();
    scanner = new ClamAvScanner({
      CLAMAV_HOST: clamd.host,
      CLAMAV_PORT: clamd.port,
      CLAMAV_TIMEOUT_MS: 60_000,
    });
  }, 300_000);

  afterAll(async () => {
    await clamd?.stop();
  });

  it('reports the engine and signature DB version', async () => {
    expect(await scanner.version()).toMatch(/^ClamAV \d+\.\d+/);
  });

  it('finds EICAR, also when split across stream chunks', async () => {
    expect(await scanner.scan(once(EICAR))).toMatchObject({
      infected: true,
      signature: expect.stringMatching(/Eicar/i),
    });
    // (The EICAR signature only matches a file of at most 128 bytes, so it cannot be padded.)
    async function* split() {
      for (let i = 0; i < EICAR.length; i += 7) yield EICAR.subarray(i, i + 7);
    }
    expect((await scanner.scan(split())).infected).toBe(true);
  });

  it.each(['invoice-3p.pdf', 'photo.jpg', 'scan.png', 'multipage.tif'])(
    '%s is clean',
    async (name) => {
      expect(await scanner.scan(once(readFileSync(new URL(name, CORPUS))))).toEqual({
        infected: false,
      });
    },
  );
});
