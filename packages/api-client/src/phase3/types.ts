/**
 * Phase 3 helpers over the generated model (CORE T3.01–T3.03, PIPE T3.23). The shapes themselves
 * (`Preferences`, `PreferencesPatch`, `RecentDocument`, `RecentDocumentsPage`, `PageText`, `WordBox`) are generated
 * from the contract; this file adds the UI's names for their enums, the defaults and a tolerant parser for cached
 * copies. See docs/planning/phase3-interfaces.md.
 */
import type { Preferences, PreferencesDensity, PreferencesLanguage, ViewerPreferencesDefaultMode, WordBox } from '../generated/model';

/* ------------------------------------------------------------------ preferences (T3.03) */

/** UI density (UI plan §4.3): row 40 / controls 36 px, or row 32 / controls 28 px. */
export type Density = PreferencesDensity;
export const DENSITIES: readonly Density[] = ['comfortable', 'compact'];

/** Document viewer mode (UI plan §3.2): the pages (pdf.js or page images), the text, or both side by side. */
export type ViewMode = ViewerPreferencesDefaultMode;
export const VIEW_MODES: readonly ViewMode[] = ['pages', 'text', 'both'];

/** UI languages at launch (Q3); `null` = follow the browser. */
export type PreferredLanguage = NonNullable<PreferencesLanguage>;

/** The server's defaults (CORE `DEFAULT_PREFERENCES`): what `GET /me/preferences` answers before any change. */
export const DEFAULT_PREFERENCES: Preferences = {
  density: 'comfortable',
  theme: 'light',
  language: null,
  dateFormat: 'locale',
  viewer: { defaultMode: 'pages', thumbnails: true, zoom: 'fit-width' },
  browse: { view: 'table', columns: null },
};

const oneOf = <T extends string>(values: readonly T[], v: unknown, fallback: T): T => (values.includes(v as T) ? (v as T) : fallback);

/** Fills missing or invalid values with the defaults (a cached copy from an older build, a partial document). */
export function withDefaultPreferences(p: unknown): Preferences {
  const o = (p && typeof p === 'object' ? p : {}) as Record<string, unknown>;
  const viewer = (o.viewer && typeof o.viewer === 'object' ? o.viewer : {}) as Record<string, unknown>;
  const browse = (o.browse && typeof o.browse === 'object' ? o.browse : {}) as Record<string, unknown>;
  const d = DEFAULT_PREFERENCES;
  return {
    density: oneOf(DENSITIES, o.density, d.density),
    theme: oneOf(['light', 'dark', 'system'] as const, o.theme, d.theme),
    language: o.language === 'en' || o.language === 'fr' || o.language === 'ar' ? o.language : null,
    dateFormat: oneOf(['locale', 'iso'] as const, o.dateFormat, d.dateFormat),
    viewer: {
      defaultMode: oneOf(VIEW_MODES, viewer.defaultMode, d.viewer.defaultMode),
      thumbnails: typeof viewer.thumbnails === 'boolean' ? viewer.thumbnails : d.viewer.thumbnails,
      zoom: oneOf(['fit-width', 'fit-page', 'actual'] as const, viewer.zoom, d.viewer.zoom),
    },
    browse: {
      view: oneOf(['table', 'thumbnails'] as const, browse.view, d.browse.view),
      columns: Array.isArray(browse.columns) && browse.columns.every((c) => typeof c === 'string') ? (browse.columns as string[]) : null,
    },
  };
}

/* ------------------------------------------------------------------ text layer (T3.23) */

/**
 * A word box of `PageText`: `t` text, `x y w h` fractions 0–1 of the **displayed** page (crop box and `/Rotate`
 * applied, origin top-left; the frame of a pdf.js viewport at its default rotation), `c` OCR confidence.
 */
export type PageWord = WordBox;
