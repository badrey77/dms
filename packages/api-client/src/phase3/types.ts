/**
 * Hand-typed Phase 3 shapes (T3.01–T3.03 CORE, T3.23 PIPE) used by the web app until the contract is regenerated.
 * Every assumption is listed in docs/planning/phase3-interfaces-ui.md. `PageText` and `DocumentListPage` already
 * exist in the generated model and are reused as is.
 */
import type { Document, DocumentLock, PageText } from '../generated/model';
import type { Right } from '../phase2/types';

/* ------------------------------------------------------------------ preferences (T3.03) */

/** UI density (UI plan §4.3): row 40 / controls 36 px, or row 32 / controls 28 px. */
export type Density = 'comfortable' | 'compact';
export const DENSITIES: readonly Density[] = ['comfortable', 'compact'];

/** Document viewer mode (UI plan §3.2): page images / PDF, the text, or both side by side. */
export type ViewMode = 'page' | 'text' | 'both';
export const VIEW_MODES: readonly ViewMode[] = ['page', 'text', 'both'];

/** UI languages at launch (Q3); `null` = follow the browser. */
export type PreferredLanguage = 'en' | 'fr';

/** `GET /me/preferences` (also `GET /me` → `preferences`). Unknown keys from the server are ignored. */
export interface Preferences {
  density: Density;
  language: PreferredLanguage | null;
  defaultView: ViewMode;
}

export const DEFAULT_PREFERENCES: Preferences = { density: 'comfortable', language: null, defaultView: 'page' };

/** `PATCH /me/preferences` body: JSON merge patch, only the keys that change. */
export type PreferencesPatch = Partial<Preferences>;

/** Fills missing or unknown values with the defaults (older servers, partial documents). */
export function withDefaultPreferences(p: Partial<Record<keyof Preferences, unknown>> | null | undefined): Preferences {
  const density = p?.density === 'compact' || p?.density === 'comfortable' ? p.density : DEFAULT_PREFERENCES.density;
  const language = p?.language === 'en' || p?.language === 'fr' ? p.language : null;
  const defaultView = VIEW_MODES.includes(p?.defaultView as ViewMode) ? (p?.defaultView as ViewMode) : DEFAULT_PREFERENCES.defaultView;
  return { density, language, defaultView };
}

/* ------------------------------------------------------------------ home (T3.02) */

/** One row of `GET /me/recent-documents`: documents the caller viewed, newest first, one row per document. */
export interface RecentDocument {
  id: string;
  name: string;
  folderId: string;
  folderPath: string;
  status: Document['status'];
  mime: string | null;
  pageCount: number | null;
  currentVersionNo: number | null;
  lock: DocumentLock | null;
  rights: Right[];
  /** Last time the caller viewed it (from the `document.viewed` audit events). */
  viewedAt: string;
}

export interface RecentDocumentsPage {
  items: RecentDocument[];
  nextCursor: string | null;
}

/* ------------------------------------------------------------------ text layer (T3.23) */

/** A word box of `PageText` (`t` text, `x y w h` normalised, `c` confidence). */
export type PageWord = PageText['words'][number];
