import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OCR_LANGUAGE_CHOICES } from './phase8/api';

describe('phase 8 adapter', () => {
  it('OCR_LANGUAGE_CHOICES equals the list in @dms/contracts (the web app does not depend on contracts)', () => {
    const source = readFileSync(resolve(process.cwd(), '../contracts/src/ingest/ingest.ts'), 'utf8');
    const match = /export const OCR_LANGUAGE_CHOICES = \[([^\]]*)\]/.exec(source);
    expect(match).not.toBeNull();
    const contracts = [...match![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect([...OCR_LANGUAGE_CHOICES]).toEqual(contracts);
  });
});
