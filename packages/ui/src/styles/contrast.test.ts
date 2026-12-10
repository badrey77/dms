// @vitest-environment node
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import { contrastRatio, runCheck } from '../../scripts/contrast.mjs';

describe('contrast gate', () => {
  it('computes WCAG ratios', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 1);
    expect(contrastRatio('#2b59c3', '#ffffff')).toBeCloseTo(6.33, 1);
  });

  it('every declared token pair meets its minimum', () => {
    const results = runCheck(
      fileURLToPath(new URL('./theme.css', import.meta.url)),
      fileURLToPath(new URL('./contrast-pairs.json', import.meta.url)),
    ) as Array<{ fg: string; bg: string; ok: boolean; ratio: number; min: number }>;
    const failures = results.filter((r) => !r.ok).map((r) => `${r.fg} on ${r.bg}: ${r.ratio} < ${r.min}`);
    expect(failures).toEqual([]);
    expect(results.length).toBeGreaterThan(20);
  });
});
