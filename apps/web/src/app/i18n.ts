import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from '../locales/en.json';
import ar from '../locales/ar.json';
import fr from '../locales/fr.json';

export const SUPPORTED_LANGUAGES = ['en', 'fr', 'ar'] as const;
export type Language = (typeof SUPPORTED_LANGUAGES)[number];

/** Each language in its own name (for switchers) and its writing direction. */
export const LANGUAGE_NAMES: Record<Language, string> = { en: 'English', fr: 'Français', ar: 'العربية' };
const RTL_LANGUAGES: readonly string[] = ['ar'];

/** `rtl` for Arabic, `ltr` otherwise. */
export function directionOf(lang: string): 'rtl' | 'ltr' {
  return RTL_LANGUAGES.includes(lang.toLowerCase().split('-')[0] ?? '') ? 'rtl' : 'ltr';
}

/**
 * Digits for Arabic (single switch point): `latn` = Latin digits 0-9 (the business default, matches ids, amounts and
 * the numbers in documents); set to `arab` for Arabic-Indic digits (٠-٩). Applies to every Intl formatter and to
 * React Aria (date pickers, number fields).
 */
export const ARABIC_NUMBERING_SYSTEM: 'latn' | 'arab' = 'latn';

/** The locale tag every `Intl.*` formatter and React Aria's `I18nProvider` use for UI language `lang`. */
export function intlLocale(lang: string): string {
  const base = lang.toLowerCase().split('-')[0] ?? 'en';
  return base === 'ar' ? `ar-u-nu-${ARABIC_NUMBERING_SYSTEM}` : base;
}

/** Picks the first supported browser language (user preference storage arrives with U1 in Phase 1). */
export function detectLanguage(languages: readonly string[] = typeof navigator !== 'undefined' ? navigator.languages : []): Language {
  for (const tag of languages) {
    const base = tag.toLowerCase().split('-')[0];
    if ((SUPPORTED_LANGUAGES as readonly string[]).includes(base ?? '')) return base as Language;
  }
  return 'en';
}

let initialised = false;

/** Initialises i18next once. Every UI string lives in src/locales/*.json; English is the reference. */
export function initI18n(lng: Language = detectLanguage()) {
  if (!initialised) {
    initialised = true;
    void i18n.use(initReactI18next).init({
      resources: { en: { translation: en }, fr: { translation: fr }, ar: { translation: ar } },
      lng,
      fallbackLng: 'en',
      supportedLngs: SUPPORTED_LANGUAGES,
      interpolation: { escapeValue: false }, // React escapes
      initAsync: false,
    });
    const setLang = (l: string) => {
      if (typeof document === 'undefined') return;
      document.documentElement.lang = l;
      document.documentElement.dir = directionOf(l);
    };
    setLang(lng);
    i18n.on('languageChanged', setLang);
  }
  return i18n;
}

export { i18n };
