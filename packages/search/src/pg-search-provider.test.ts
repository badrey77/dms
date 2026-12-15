import { describe, expect, it } from 'vitest';
import { snippetHtml } from './pg-search-provider.js';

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
