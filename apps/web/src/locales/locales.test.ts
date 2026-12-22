import { describe, expect, it } from 'vitest';
import ar from './ar.json';
import en from './en.json';
import fr from './fr.json';

type Tree = { [k: string]: string | Tree };

function flatten(o: Tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(o)) {
    if (typeof v === 'string') out.set(prefix + k, v);
    else for (const [kk, vv] of flatten(v, `${prefix}${k}.`)) out.set(kk, vv);
  }
  return out;
}

const placeholders = (s: string) => [...new Set([...s.matchAll(/\{\{\s*([\w.]+)[^}]*\}\}/g)].map((m) => m[1]!))].sort();
const tags = (s: string) => [...s.matchAll(/<\/?\w+[^>]*>/g)].map((m) => m[0]).sort();

const EN = flatten(en as Tree);
const AR_PLURALS = ['zero', 'one', 'two', 'few', 'many', 'other'] as const;
const pluralBase = (k: string) => /_(one|other)$/.exec(k) && k.replace(/_(one|other)$/, '');
const PLURAL_BASES = new Set([...EN.keys()].map(pluralBase).filter((b): b is string => !!b));

describe('locale files', () => {
  it('fr has exactly the keys of en, with the same placeholders and tags', () => {
    const FR = flatten(fr as Tree);
    expect([...FR.keys()].sort()).toEqual([...EN.keys()].sort());
    for (const [k, v] of EN) {
      expect(placeholders(FR.get(k)!), k).toEqual(placeholders(v));
      expect(tags(FR.get(k)!), k).toEqual(tags(v));
    }
  });

  it('ar has every en key (plural keys in all six CLDR forms)', () => {
    const AR = flatten(ar as Tree);
    const expected = new Set<string>();
    for (const k of EN.keys()) {
      if (/_(one|other)$/.test(k)) continue;
      expected.add(k);
    }
    for (const b of PLURAL_BASES) for (const f of AR_PLURALS) expected.add(`${b}_${f}`);
    expect([...AR.keys()].filter((k) => !expected.has(k))).toEqual([]);
    expect([...expected].filter((k) => !AR.has(k))).toEqual([]);
    expect(PLURAL_BASES.size).toBeGreaterThanOrEqual(30);
    for (const v of AR.values()) expect(v.trim()).not.toBe('');
  });

  it('ar keeps the interpolation placeholders and tags of en', () => {
    const AR = flatten(ar as Tree);
    for (const [k, v] of AR) {
      const m = /^(.*)_(zero|one|two|few|many|other)$/.exec(k);
      const ref = m && PLURAL_BASES.has(m[1]!) ? EN.get(`${m[1]}_other`)! : EN.get(k)!;
      expect(ref, k).toBeDefined();
      const want = placeholders(ref);
      const got = placeholders(v);
      if (m && (m[2] === 'zero' || m[2] === 'one' || m[2] === 'two')) {
        // "zero", "one" and "two" may spell the number out ("a day", "two days", "none") instead of printing the count.
        expect(want.filter((p) => !got.includes(p) && p !== 'count' && p !== 'formatted'), k).toEqual([]);
        expect(got.filter((p) => !want.includes(p)), k).toEqual([]);
      } else {
        expect(got, k).toEqual(want);
      }
      expect(tags(v), k).toEqual(tags(ref));
    }
  });
});
