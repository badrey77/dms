/** User preferences (T3.03): `GET/PATCH /me/preferences`, also in `GET /me`. See docs/planning/phase3-interfaces.md. */
import { z } from 'zod';

export const DENSITIES = ['comfortable', 'compact'] as const;
export const THEMES = ['light', 'dark', 'system'] as const;
export const LANGUAGES = ['en', 'fr', 'ar'] as const;
export const VIEWER_MODES = ['pages', 'text', 'both'] as const;

/** Defaults: what a user who never changed anything gets. */
export const DEFAULT_PREFERENCES = {
  density: 'comfortable',
  theme: 'light',
  language: null,
  dateFormat: 'locale',
  viewer: { defaultMode: 'pages', thumbnails: true, zoom: 'fit-width' },
  browse: { view: 'table', columns: null },
} as const satisfies Preferences;

const ColumnsSchema = z.array(z.string().min(1).max(64)).max(20).nullable();

const ViewerPreferencesSchema = z
  .object({
    defaultMode: z.enum(VIEWER_MODES),
    thumbnails: z.boolean(),
    zoom: z.enum(['fit-width', 'fit-page', 'actual']),
  })
  .meta({ id: 'ViewerPreferences' });

const BrowsePreferencesSchema = z
  .object({
    view: z.enum(['table', 'thumbnails']),
    /** Visible grid columns, in order; null = the grid's defaults. */
    columns: ColumnsSchema,
  })
  .meta({ id: 'BrowsePreferences' });

/** `GET /me/preferences` (and `GET /me`.preferences): every key, defaults filled in. */
export const PreferencesSchema = z
  .object({
    density: z.enum(DENSITIES),
    theme: z.enum(THEMES),
    /** null = follow the browser language. */
    language: z.enum(LANGUAGES).nullable(),
    dateFormat: z.enum(['locale', 'iso']),
    viewer: ViewerPreferencesSchema,
    browse: BrowsePreferencesSchema,
  })
  .meta({ id: 'Preferences' });
export type Preferences = z.infer<typeof PreferencesSchema>;

/**
 * `PATCH /me/preferences`: a deep partial. Nested objects are merged; `null` resets a key to its default
 * (for `language` and `browse.columns`, whose value may itself be null, null means "browser" / "grid defaults").
 * Unknown keys are rejected (400).
 */
export const PreferencesPatchSchema = z
  .strictObject({
    density: z.enum(DENSITIES).nullable().optional(),
    theme: z.enum(THEMES).nullable().optional(),
    language: z.enum(LANGUAGES).nullable().optional(),
    dateFormat: z.enum(['locale', 'iso']).nullable().optional(),
    viewer: z
      .strictObject({
        defaultMode: z.enum(VIEWER_MODES).nullable().optional(),
        thumbnails: z.boolean().nullable().optional(),
        zoom: z.enum(['fit-width', 'fit-page', 'actual']).nullable().optional(),
      })
      .optional(),
    browse: z
      .strictObject({
        view: z.enum(['table', 'thumbnails']).nullable().optional(),
        columns: ColumnsSchema.optional(),
      })
      .optional(),
  })
  .meta({ id: 'PreferencesPatch' });
export type PreferencesPatch = z.infer<typeof PreferencesPatchSchema>;

type Stored = Record<string, unknown>;

/**
 * Applies a patch to the stored overrides (only changed keys are kept; null removes the override).
 * Returns the new overrides and the top-level keys the patch touched.
 */
export function applyPreferencesPatch(stored: Stored, patch: PreferencesPatch): { prefs: Stored; keys: string[] } {
  const out: Stored = structuredClone(stored ?? {});
  const keys: string[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    keys.push(k);
    if (k === 'viewer' || k === 'browse') {
      const nested: Stored = { ...((out[k] as Stored | undefined) ?? {}) };
      for (const [nk, nv] of Object.entries(v as Stored)) {
        if (nv === undefined) continue;
        if (nv === null && !(k === 'browse' && nk === 'columns')) delete nested[nk];
        else nested[nk] = nv;
      }
      if (Object.keys(nested).length) out[k] = nested;
      else delete out[k];
    } else if (v === null && k !== 'language') delete out[k];
    else out[k] = v;
  }
  return { prefs: out, keys };
}

/** Stored overrides → full preferences. Invalid or obsolete stored values fall back to the default. */
export function resolvePreferences(stored: unknown): Preferences {
  const s = (stored && typeof stored === 'object' ? stored : {}) as Stored;
  const d = DEFAULT_PREFERENCES;
  const pick = <T extends z.ZodType>(schema: T, value: unknown, fallback: z.infer<T>): z.infer<T> => {
    if (value === undefined) return fallback;
    const r = schema.safeParse(value);
    return r.success ? r.data : fallback;
  };
  const sv = (s.viewer && typeof s.viewer === 'object' ? s.viewer : {}) as Stored;
  const sb = (s.browse && typeof s.browse === 'object' ? s.browse : {}) as Stored;
  const shape = PreferencesSchema.shape;
  return {
    density: pick(shape.density, s.density, d.density),
    theme: pick(shape.theme, s.theme, d.theme),
    language: pick(shape.language, s.language, d.language),
    dateFormat: pick(shape.dateFormat, s.dateFormat, d.dateFormat),
    viewer: {
      defaultMode: pick(ViewerPreferencesSchema.shape.defaultMode, sv.defaultMode, d.viewer.defaultMode),
      thumbnails: pick(ViewerPreferencesSchema.shape.thumbnails, sv.thumbnails, d.viewer.thumbnails),
      zoom: pick(ViewerPreferencesSchema.shape.zoom, sv.zoom, d.viewer.zoom),
    },
    browse: {
      view: pick(BrowsePreferencesSchema.shape.view, sb.view, d.browse.view),
      columns: pick(BrowsePreferencesSchema.shape.columns, sb.columns, d.browse.columns),
    },
  };
}
