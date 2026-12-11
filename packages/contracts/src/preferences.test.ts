import { describe, expect, it } from 'vitest';
import { DEFAULT_PREFERENCES, PreferencesPatchSchema, PreferencesSchema, applyPreferencesPatch, resolvePreferences } from './preferences.js';

describe('preferences (T3.03)', () => {
  it('defaults are valid preferences', () => {
    expect(PreferencesSchema.parse(DEFAULT_PREFERENCES)).toEqual(DEFAULT_PREFERENCES);
    expect(resolvePreferences({})).toEqual(DEFAULT_PREFERENCES);
    expect(resolvePreferences(null)).toEqual(DEFAULT_PREFERENCES);
  });

  it('stored overrides win; invalid or obsolete stored values fall back to the default', () => {
    const p = resolvePreferences({ density: 'compact', theme: 'neon', viewer: { zoom: 'actual', old: 1 }, removedKey: true });
    expect(p).toEqual({ ...DEFAULT_PREFERENCES, density: 'compact', viewer: { ...DEFAULT_PREFERENCES.viewer, zoom: 'actual' } });
  });

  it('a patch merges nested objects and keeps only overrides; null resets', () => {
    let s = applyPreferencesPatch({}, { density: 'compact', viewer: { defaultMode: 'text' } });
    expect(s).toEqual({ prefs: { density: 'compact', viewer: { defaultMode: 'text' } }, keys: ['density', 'viewer'] });
    s = applyPreferencesPatch(s.prefs, { viewer: { thumbnails: false } });
    expect(s.prefs).toEqual({ density: 'compact', viewer: { defaultMode: 'text', thumbnails: false } });
    s = applyPreferencesPatch(s.prefs, { density: null, viewer: { defaultMode: null, thumbnails: null } });
    expect(s.prefs).toEqual({});
    // language and browse.columns may be null as values.
    s = applyPreferencesPatch({ language: 'fr' }, { language: null, browse: { columns: null } });
    expect(s.prefs).toEqual({ language: null, browse: { columns: null } });
    expect(resolvePreferences(s.prefs)).toEqual(DEFAULT_PREFERENCES);
    expect(applyPreferencesPatch({ a: 1 }, {}).keys).toEqual([]);
  });

  it('the patch schema rejects unknown keys and bad values', () => {
    expect(PreferencesPatchSchema.safeParse({ fontSize: 3 }).success).toBe(false);
    expect(PreferencesPatchSchema.safeParse({ viewer: { colour: 'red' } }).success).toBe(false);
    expect(PreferencesPatchSchema.safeParse({ density: 'huge' }).success).toBe(false);
    expect(PreferencesPatchSchema.safeParse({ browse: { columns: Array.from({ length: 21 }, (_, i) => `c${i}`) } }).success).toBe(false);
    expect(PreferencesPatchSchema.safeParse({ density: 'compact', viewer: { zoom: 'fit-page' } }).success).toBe(true);
  });
});
