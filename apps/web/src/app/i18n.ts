import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from '../locales/en.json';
import fr from '../locales/fr.json';

export const SUPPORTED_LANGUAGES = ['en', 'fr'] as const;
export type Language = (typeof SUPPORTED_LANGUAGES)[number];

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
      resources: { en: { translation: en }, fr: { translation: fr } },
      lng,
      fallbackLng: 'en',
      supportedLngs: SUPPORTED_LANGUAGES,
      interpolation: { escapeValue: false }, // React escapes
      initAsync: false,
    });
    const setLang = (l: string) => {
      if (typeof document !== 'undefined') document.documentElement.lang = l;
    };
    setLang(lng);
    i18n.on('languageChanged', setLang);
  }
  return i18n;
}

export { i18n };
