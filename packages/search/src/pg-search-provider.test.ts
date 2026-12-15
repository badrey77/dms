import { describe, expect, it } from 'vitest';
import { fuzzyNameSnippet, snippetHtml } from './pg-search-provider.js';

describe('snippetHtml', () => {
  it('escapes HTML before turning markers into <mark>', () => {
    expect(snippetHtml('a <b>\u0001due\u0002</b> & "x"')).toBe('a &lt;b&gt;<mark>due</mark>&lt;/b&gt; &amp; &quot;x&quot;');
  });
  it('collapses whitespace', () => {
    expect(snippetHtml('  line\n\n next\t')).toBe('line next');
  });
  it('a marker-looking string in the text cannot inject markup', () => {
    expect(snippetHtml('<mark>x</mark>')).toBe('&lt;mark&gt;x&lt;/mark&gt;');
  });
});

describe('fuzzyNameSnippet', () => {
  it('marks the name words close to a fuzzy term, escaped', () => {
    expect(fuzzyNameSnippet('Acme Corporation - framework <contract>', ['acmee'])).toBe('<mark>Acme</mark> Corporation - framework &lt;contract&gt;');
    expect(fuzzyNameSnippet('ACME INV-4471', ['acmee'])).toBe('<mark>ACME</mark> INV-4471');
  });
  it('returns null when no word is close', () => {
    expect(fuzzyNameSnippet('Globex INV-5003.pdf', ['acmee'])).toBeNull();
  });
});
