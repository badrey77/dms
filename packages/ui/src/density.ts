import { useSyncExternalStore } from 'react';

/**
 * UI density (UI plan §4.3). The attribute `data-density` on `<html>` drives the CSS variables `--control-h` and
 * `--row-h` (theme.css); `applyDensity` sets it, and `useDensity` lets JS layouts that need pixel sizes (virtualised
 * tables) follow it without a reload.
 */
export type Density = 'comfortable' | 'compact';

/** Row heights in px per density (match `--row-h` in theme.css). */
export const ROW_HEIGHT: Record<Density, number> = { comfortable: 40, compact: 32 };
/** Control heights in px per density (match `--control-h`). */
export const CONTROL_HEIGHT: Record<Density, number> = { comfortable: 36, compact: 28 };

function read(): Density {
  if (typeof document === 'undefined') return 'comfortable';
  return document.documentElement.dataset.density === 'compact' ? 'compact' : 'comfortable';
}

/** Switches the whole app's density at once (no reload). */
export function applyDensity(density: Density) {
  if (typeof document === 'undefined') return;
  if (document.documentElement.dataset.density !== density) document.documentElement.dataset.density = density;
}

function subscribe(onChange: () => void) {
  if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return () => undefined;
  const mo = new MutationObserver(onChange);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-density'] });
  return () => mo.disconnect();
}

/** The current density; re-renders when `data-density` changes. */
export function useDensity(): Density {
  return useSyncExternalStore(subscribe, read, () => 'comfortable');
}
