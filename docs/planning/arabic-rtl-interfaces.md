# Arabic / right-to-left interface

Arabic **content** (OCR, search folding, `<bdi dir="auto">` snippets) has worked since Phase 8. This slice makes the **interface** itself
Arabic and right to left: strings, direction, fonts, numbers and dates, and the Keycloak login theme. `apps/console` stays English only.

## What changed

| Area | Change |
| --- | --- |
| Languages | `ar` added to `SUPPORTED_LANGUAGES` (`apps/web/src/app/i18n.ts`), to the preference contract (`packages/contracts/src/preferences.ts`, OpenAPI enum, generated api-client types) and to Preferences (radio "العربية", each language in its own name). A browser `ar-*` maps to Arabic when no preference is stored; the choice is persisted by `PATCH /me/preferences` like en/fr. |
| Strings | `apps/web/src/locales/ar.json`: every key of `en.json`; the 33 plural keys carry all six CLDR forms (`_zero/_one/_two/_few/_many/_other`). |
| Direction | `<html lang dir>` follows the language (`directionOf`). React Aria's `I18nProvider` gets `intlLocale(lang)`, so menus, popovers, date pickers, sliders and arrow-key navigation mirror. |
| Layout | Physical Tailwind utilities converted to logical ones across `apps/web/src` and `packages/ui/src`; directional icons (`chevron-left/right`, `arrow-left`) flip through `Icon` (`rtl:-scale-x-100`). |
| LTR islands | Viewer scroller, review page scroller, compare scroller (`dir="ltr"`): page images and annotation/redaction geometry (page fractions) never flip. Ids, keys, codes and emails use `dir="ltr"`/`<bdi dir="ltr">`; mixed content uses `<bdi dir="auto">` (search snippets) and text fields use `dir="auto"`. |
| Font | IBM Plex Sans Arabic (OFL), self-hosted through `@fontsource/ibm-plex-sans-arabic` (WOFF2, `unicode-range` so it downloads only when Arabic is rendered), applied on `html:lang(ar)` with taller line heights (`packages/ui/src/styles/theme.css`). |
| Numbers and dates | All `Intl.*` calls use `intlLocale(i18n.language)`. |
| Keycloak | Login theme: `locales=en,fr,ar`, `messages/messages_{en,fr,ar}.properties`, `dir` on `<html>`, a language switcher in `template.ftl`, RTL CSS block and the font in `css/dms.css`. The tenant realm template enables internationalization (`supportedLocales: [en, fr, ar]`, template version 2), so new and demo tenants get it. Realms provisioned earlier keep their settings until re-provisioned or edited in the admin console (Realm settings, Localization). |

## Digit choice

Arabic uses **Latin digits (0-9)** by default: `intlLocale('ar')` returns `ar-u-nu-latn`. Business documents, ids, amounts and the numbers
inside OCR text are Latin, and mixing digit systems in one table is a reading hazard. The switch lives in one constant,
`ARABIC_NUMBERING_SYSTEM` in `apps/web/src/app/i18n.ts`: set it to `'arab'` for Arabic-Indic digits (٠-٩) in every formatter and React Aria
component. Strings in `ar.json` always contain Latin digits (they are templates; numbers are interpolated).

## Glossary (one term per concept)

| English | Arabic |
| --- | --- |
| document | مستند |
| folder | مجلد |
| workflow | سير العمل |
| task | مهمة |
| redaction / redact | حجب (علامة حجب = redaction mark); "redacted copy" = النسخة المحجوبة |
| version | إصدار |
| metadata | البيانات الوصفية |
| template | قالب |
| permissions (ACL) / rights | الأذونات / الصلاحيات |
| role / group | دور / مجموعة |
| workspace | مساحة العمل |
| trash | سلة المحذوفات |
| upload / download | رفع / تنزيل |
| check out / check in | سحب للتحرير / إيداع |
| annotation | تعليق توضيحي |
| claim (a task or review item) | تولّي |
| review queue / queue | طابور المراجعة / الطابور |
| pipeline | مسار المعالجة |
| capture source | مصدر الالتقاط |
| identity provider | موفّر الهوية |
| legal hold | حجز قانوني |
| escalated / overdue | مُصعَّدة / متأخرة |
| OCR | التعرّف الضوئي (OCR) |
| delegate | تفويض |

Accessible names that extend a visible label (`aria-label` on a button whose text is "الأدوار…") must contain the visible text
(WCAG 2.5.3, axe `label-content-name-mismatch`): write "الأدوار لـ {{name}}…", not "أدوار {{name}}…".
Plural forms "one", "two" and "zero" may spell the number out ("ملف واحد", "ملفان"), except where the count is also visible as a digit
(the notification bell keeps `{{count}}`). Text arrows are written for the reading direction (`←` for "outgoing" in Arabic).

## Lint rule: no physical direction classes

`dms/logical-css` (`tooling/eslint-config/logical-css.js`, opt in with `@dms/eslint-config/rtl`, enabled in `apps/web`, `apps/console`, `packages/ui`)
rejects `ml-/mr-/pl-/pr-/left-/right-`, `text-left/right`, `rounded-l/r/tl/tr/bl/br`, `border-l/r` and `float-left/right` in string literals and
template strings of non-test sources. Use `ms-/me-/ps-/pe-/start-/end-`, `text-start/end`, `rounded-s/e/ss/se/es/ee`, `border-s/e`.
Justified exceptions (page geometry) take an allow-comment with the reason:

```tsx
// eslint-disable-next-line dms/logical-css -- page geometry is physical (the page image is never mirrored)
className={cx('absolute left-1/2 top-1/2', ...)}
```

Still physical on purpose: the page canvas and its overlays (`PageViewer`, `PageLayers`, `AnnotationLayer`, `ReviewPageView`: inline `left/top` are page
fractions), the label above a field box in the review page. Centred fixed banners use `inset-x-0 mx-auto` (no left/right pair).

## How to add a language

1. Add the code to `SUPPORTED_LANGUAGES`, `LANGUAGE_NAMES` (its own name) and, if it is right to left, to `RTL_LANGUAGES` in `i18n.ts`; import its JSON in `initI18n`.
2. Add it to `LANGUAGES` in `packages/contracts/src/preferences.ts`, the OpenAPI enum (`pnpm openapi:gen`) and the generated api-client types; add a Radio in `PreferencesPage`.
3. Create `apps/web/src/locales/<code>.json` with every `en.json` key and the plural forms of its CLDR category set; `locales.test.ts` checks keys, placeholders and plural forms.
4. Self-host a font if the script needs one (`packages/ui/src/fonts.ts`, `theme.css` `html:lang(...)`).
5. Keycloak: `locales=` in `theme.properties`, `messages_<code>.properties`, the realm template `supportedLocales`.

## Known gaps

- Strings that come from the server in English: problem `detail` texts without a known code, audit/event descriptions, OCR/engine messages.
- E-mail notification templates (API side) and exported PDFs (redacted copies keep the original page layout) are not localised in this slice.
- The Keycloak theme translates the DMS strings and relies on Keycloak's own Arabic bundle for the standard login texts.
- `apps/console` is English only by design; it shares `@dms/ui`, so it now uses logical utilities and the Arabic font is simply never selected.
