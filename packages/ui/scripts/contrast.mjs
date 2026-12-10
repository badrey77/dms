// WCAG 2.x contrast helpers + token parser. Used by check-contrast.mjs (CI) and by the Vitest suite.
import { readFileSync } from 'node:fs';

/** Parses `--color-<name>: #rrggbb;` declarations from a CSS file. */
export function parseColorTokens(css) {
  const tokens = {};
  const re = /--color-([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g;
  let m;
  while ((m = re.exec(css)) !== null) tokens[m[1]] = m[2].toLowerCase();
  return tokens;
}

function channel(c) {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

export function contrastRatio(a, b) {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

/**
 * Checks every declared pair. `min` defaults to 4.5 (text, SC 1.4.3); use 3 for UI component
 * boundaries and focus indicators (SC 1.4.11).
 */
export function checkPairs(tokens, pairs) {
  return pairs.map((p) => {
    const fg = tokens[p.fg];
    const bg = tokens[p.bg];
    const min = p.min ?? 4.5;
    if (!fg || !bg) return { ...p, min, ratio: 0, ok: false, error: `unknown token ${!fg ? p.fg : p.bg}` };
    const ratio = Math.round(contrastRatio(fg, bg) * 100) / 100;
    return { ...p, min, ratio, ok: ratio >= min };
  });
}

export function runCheck(themeCssPath, pairsJsonPath) {
  const tokens = parseColorTokens(readFileSync(themeCssPath, 'utf8'));
  const pairs = JSON.parse(readFileSync(pairsJsonPath, 'utf8')).pairs;
  return checkPairs(tokens, pairs);
}
