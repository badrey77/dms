import { describe, expect, it } from 'vitest';
import { formatBytes, slugify } from './format';

describe('formatBytes', () => {
  it('picks the largest binary unit, no decimals for bytes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1,023 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(20 * 1024 ** 2)).toBe('20 MB');
    expect(formatBytes(5 * 1024 ** 4)).toBe('5 TB');
  });
});

describe('slugify', () => {
  it('lowercases, strips accents and collapses separators', () => {
    expect(slugify('Initech')).toBe('initech');
    expect(slugify('  Société Générale & Co ')).toBe('societe-generale-co');
    expect(slugify('x'.repeat(40))).toHaveLength(30);
  });
});
