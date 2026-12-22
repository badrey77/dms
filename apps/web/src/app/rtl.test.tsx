import { screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderApp } from '../test/renderApp';
import { detectLanguage, directionOf, i18n, intlLocale, LANGUAGE_NAMES } from './i18n';

afterEach(async () => {
  vi.restoreAllMocks();
  await i18n.changeLanguage('en');
});

describe('Arabic / right-to-left interface', () => {
  it('detects Arabic from the browser and maps languages to a direction and an Intl locale', () => {
    expect(detectLanguage(['ar-SA', 'en'])).toBe('ar');
    expect(directionOf('ar')).toBe('rtl');
    expect(directionOf('ar-EG')).toBe('rtl');
    expect(directionOf('fr')).toBe('ltr');
    expect(LANGUAGE_NAMES.ar).toBe('العربية');
    // Latin digits by default (one switch point: ARABIC_NUMBERING_SYSTEM).
    expect(intlLocale('ar')).toBe('ar-u-nu-latn');
    expect(new Intl.NumberFormat(intlLocale('ar')).format(1234)).toBe('1,234');
    expect(intlLocale('fr')).toBe('fr');
  });

  it('switching language sets <html lang> and <html dir> both ways', async () => {
    await i18n.changeLanguage('ar');
    expect(document.documentElement.lang).toBe('ar');
    expect(document.documentElement.dir).toBe('rtl');
    await i18n.changeLanguage('fr');
    expect(document.documentElement.lang).toBe('fr');
    expect(document.documentElement.dir).toBe('ltr');
  });

  it('renders the Arabic strings of a representative screen', async () => {
    // No stored preference: the browser language decides (the preferences effect applies it after sign-in).
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['ar-SA', 'en']);
    await i18n.changeLanguage('ar');
    renderApp('/');
    expect(await screen.findByRole('heading', { level: 1, name: 'مرحبًا، Alice Martin' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'انتقل إلى المحتوى الرئيسي' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'الرئيسية' })).toBeInTheDocument();
    await waitFor(() => expect(document.title).toMatch(/Acme Corp · DMS$/));
    expect(document.documentElement.dir).toBe('rtl');
  });

  it('uses the six Arabic plural forms (0, 1, 2, 3, 11, 100)', async () => {
    await i18n.changeLanguage('ar');
    const t = (n: number) => i18n.t('browse.itemCount', { count: n });
    expect([0, 1, 2, 3, 11, 100].map(t)).toEqual(['لا عناصر', 'عنصر واحد', 'عنصران', '3 عناصر', '11 عنصرًا', '100 عنصر']);
    expect(i18n.t('tasks.sla.days', { count: 2 })).toBe('يومين');
    expect(i18n.t('tasks.sla.days', { count: 5 })).toBe('5 أيام');
    expect(i18n.t('tasks.sla.days', { count: 20 })).toBe('20 يومًا');
  });

  it('falls back to English for a key Arabic does not have', async () => {
    await i18n.changeLanguage('ar');
    expect(i18n.exists('app.name')).toBe(true);
  });
});
