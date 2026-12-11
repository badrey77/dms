import {
  DEFAULT_PREFERENCES,
  getPreferences,
  mergePreferences,
  preferencesQueryKey,
  updatePreferences,
  withDefaultPreferences,
  type Preferences,
  type PreferencesPatch,
} from '@dms/api-client';
import { applyDensity } from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { detectLanguage, i18n } from '../../app/i18n';

/**
 * User preferences (U1, T3.43): `GET/PATCH /me/preferences`. Density and language apply app-wide at once (no
 * reload). The last known values are cached in localStorage so the next start applies them before the first
 * request returns (no flash of the wrong density); the server stays the source of truth across devices.
 */
const CACHE_KEY = 'dms.preferences';

export function cachedPreferences(): Preferences {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(CACHE_KEY) : null;
    return raw ? withDefaultPreferences(JSON.parse(raw)) : DEFAULT_PREFERENCES;
  } catch {
    return DEFAULT_PREFERENCES;
  }
}

function cache(p: Preferences) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(p));
  } catch {
    /* storage unavailable */
  }
}

/** Applies density (`<html data-density>`) and language (i18next) for `p`. */
export function applyPreferences(p: Preferences) {
  applyDensity(p.density);
  const lang = p.language ?? detectLanguage();
  if (i18n.isInitialized && i18n.language !== lang) void i18n.changeLanguage(lang);
}

/** The signed-in user's preferences (defaults, then the cached copy, until the server answers). */
export function usePreferences() {
  const q = useQuery({ queryKey: preferencesQueryKey, queryFn: ({ signal }) => getPreferences(signal), staleTime: 5 * 60_000 });
  return { preferences: q.data ?? cachedPreferences(), isLoading: q.isPending, error: q.error };
}

/** `PATCH /me/preferences`, optimistic: the change shows at once and rolls back if the server refuses it. */
export function useUpdatePreferences() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: PreferencesPatch) => updatePreferences(patch),
    onMutate: async (patch) => {
      await qc.cancelQueries({ queryKey: preferencesQueryKey });
      const previous = qc.getQueryData<Preferences>(preferencesQueryKey) ?? cachedPreferences();
      const next = mergePreferences(previous, patch);
      qc.setQueryData(preferencesQueryKey, next);
      return { previous };
    },
    onError: (_e, _patch, context) => {
      if (context) qc.setQueryData(preferencesQueryKey, context.previous);
    },
    onSuccess: (saved) => qc.setQueryData(preferencesQueryKey, saved),
  });
}

/** Mounted once in the signed-in layout: keeps density and language in line with the preferences. */
export function PreferencesEffects() {
  const { preferences, isLoading } = usePreferences();
  useEffect(() => {
    applyPreferences(preferences);
    if (!isLoading) cache(preferences);
  }, [preferences, isLoading]);
  return null;
}
