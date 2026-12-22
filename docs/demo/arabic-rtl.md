# Demo: Arabic / right-to-left interface

Short walk-through (about 5 minutes). Works on the demo stack and on the mock build (`pnpm --filter @dms/web dev:mock`).

1. **Switch language.** Sign in, open the avatar menu, Preferences, Language, choose **العربية**. The page flips at once: the side navigation moves to the
   right, the breadcrumbs and chevrons mirror, text is in IBM Plex Sans Arabic. `<html lang="ar" dir="rtl">` (inspect it). The choice is saved to your
   profile (`PATCH /me/preferences`) and follows you; with "Same as the browser" an `ar-*` browser starts in Arabic.
2. **Browse** (تصفح). Names, folders and the table headers read right to left; an English file name inside an Arabic row stays readable (`<bdi dir="auto">`).
   Sizes, dates and counts use Latin digits (one switch: `ARABIC_NUMBERING_SYSTEM`); counts use the Arabic plural forms ("عنصر واحد"، "عنصران"، "3 عناصر"، "11 عنصرًا").
3. **Viewer.** Open a document: the page image is **not** mirrored; annotations and redaction marks sit exactly where they do in English (they are page fractions).
   The previous/next page buttons are mirrored, the toolbar and tabs run right to left.
4. **Search** (بحث): type `ايجار`; the Arabic snippet reads right to left inside the row, other alef forms and diacritics still match.
5. **Tasks** (المهام): due dates read "الاستحقاق خلال يومين" / "متأخرة منذ ساعة واحدة".
6. **Review workbench**: click a word on the page to fill a field; zoom and drag still work (the page area is a left-to-right island inside an Arabic screen).
7. **Admin** (الإدارة): users, roles, templates; emails stay left to right inside Arabic rows.
8. **Keycloak login.** Open the sign-in page of a workspace provisioned after this change (or enable Realm settings, Localization, Arabic on an existing realm);
   the language links at the top show English, Français, **العربية**. Choosing العربية flips the card to right to left and uses the same font.

Back to English at any time from Preferences (or the language links on the login page). Automated: `pnpm --filter @dms/web test`
(locale and RTL unit tests) and `E2E_PORT=4391 pnpm --filter @dms/web exec playwright test rtl.spec.ts --reporter=line` (mock build, axe on every screen).
