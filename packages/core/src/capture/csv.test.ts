import { describe, expect, it } from 'vitest';
import { parseCsv } from './csv.js';

describe('parseCsv', () => {
  it('numbers records by their physical line, even with quoted newlines', () => {
    const r = parseCsv('a,b\n1,"x\ny"\n2,z\n');
    expect(r.records.map((x) => [x.line, x.cells])).toEqual([
      [1, ['a', 'b']],
      [2, ['1', 'x\ny']],
      [4, ['2', 'z']],
    ]);
  });
  it('reads a BOM, CRLF, escaped quotes and the semicolon delimiter', () => {
    const r = parseCsv('\ufeffa;b\r\n"he said ""hi""";2\r\n');
    expect(r.delimiter).toBe(';');
    expect(r.records[1]!.cells).toEqual(['he said "hi"', '2']);
  });
  it('skips blank lines', () => {
    expect(parseCsv('a\n\n\nb\n').records.map((x) => x.line)).toEqual([1, 4]);
  });
});
