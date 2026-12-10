# DMS — UI plan (web client, admin console; mobile and portal outline)

> **Superseded where it conflicts with [MASTER_PLAN.md](MASTER_PLAN.md) decision log (D-05, D-08, D-09, D-12, D-16, D-18, D-21, D-27, D-28, D-31, D-32–D-39 multi-tenancy).** Read MASTER_PLAN.md first; delivery sequencing follows its Phase overview and §4; its §3.5 endpoint list and §3.4 event catalogue are canonical.

Status: planning draft, UI agent, 2026-12-09. Source of truth for scope: `design_handoff_dms_architecture/README.md` (module 05 Access). The handoff is low fidelity for UI, so every screen below is new design work. Read this alongside the conception plan (domain model, API contract) and the backend #1 and #2 plans. The chief agent should reconcile the endpoint names in §6 with the conception agent's OpenAPI.

---

## 1. Tech choices and app structure

### 1.1 Choices

| Concern | Choice | Why |
|---|---|---|
| Framework | **Vite + React 19 + React Router v7 (SPA, data/library mode)** | This is an authenticated internal app. SEO and SSR give us nothing. A static SPA deploys behind the same gateway as the NestJS API, has no second Node server to run or secure, and builds and runs HMR fast. We use Next.js only later, for the public portal, where SEO and anonymous SSR matter (§1.4). |
| Data layer | **TanStack Query v5** | Server-state cache, pagination, optimistic updates (metadata, task completion), and polling or SSE invalidation for ingest jobs. |
| API client | **Orval**, generated from the NestJS OpenAPI spec into `packages/api-client`. It produces typed fetchers, TanStack Query hooks, Zod schemas and MSW mocks. | One contract. We get compile errors when the API changes. MSW mocks let the UI move before the backend exists. CI regenerates the client and fails on drift. |
| Components | **React Aria Components (Adobe) + Tailwind CSS v4**, wrapped in our own `packages/ui` | A DMS needs an accessible **Tree**, **Table/Grid** (keyboard navigation, multi-select), ComboBox, and drag-and-drop with keyboard alternatives. Radix/shadcn does not ship tree, grid or accessible DnD, so we would build those by hand. React Aria covers WCAG 2.2 behaviors, including focus management and the alternatives to dragging that SC 2.5.7 requires. We use shadcn's pattern: we own the source and style it with tokens. |
| Tables | TanStack Table (headless) inside the RAC Table, plus TanStack Virtual | Folders with more than 10k items, column chooser, sorting. |
| Forms | react-hook-form + Zod. Template-driven forms are built at runtime from `template_field` definitions. | Metadata editing and the review queue are dynamic forms. |
| Viewer | **pdf.js** (`pdfjs-dist`) for born-digital PDFs. Server-rendered page images (WebP/PNG tiles at 2–3 zoom levels) for scans. An SVG overlay draws annotations, OCR word boxes and search hits. | A single coordinate model (normalized 0–1 page space). Office files are viewed through a server-side PDF rendition (open question Q6). |
| Local UI state | URL search params (folder, sort, search query, facets, page, so state is shareable) + Zustand for viewer-only state (zoom, tool, selection). | Deep links and back/forward work everywhere. |
| Auth | **OIDC Authorization Code + PKCE through a NestJS BFF**. The session lives in an httpOnly SameSite=Lax cookie, with a CSRF header on mutations. | Page images and downloads use `<img src>` and `<a href>`, and those cannot carry a bearer token. Keeping tokens out of JS also follows the IETF browser-based-apps BCP. Fallback if the backend refuses a BFF: `oidc-client-ts` with in-memory tokens and short-lived signed blob URLs. Needs a decision (Q1). |
| Realtime | SSE `GET /events` (ingest job progress, new tasks, review queue counts). Falls back to Query polling. | Simpler than WebSockets and passes through proxies. |
| i18n | `react-i18next` + ICU. Every string is externalized from day one. `Intl` handles dates and numbers. Logical CSS properties keep RTL possible. | Languages are an open question (Q3). Retrofitting is expensive. |
| Uploads | **Uppy** core (headless) + our own UI. tus or S3 multipart (presigned) for large files. | Resumable batch upload for scan batches. |
| Tooling | pnpm workspaces + Turborepo, TypeScript strict, ESLint (incl. `jsx-a11y`), Prettier, Vitest, Storybook 8, Playwright, axe-core | |

### 1.2 Monorepo layout (UI-owned parts)

```
apps/
  web/                    # main SPA: web client + admin console (one app, /admin route subtree, role-gated)
    src/
      app/                # router, providers (Query, i18n, auth), app shell, error boundaries
      features/
        browse/ viewer/ search/ upload/ review/ tasks/ records/ admin/ home/ settings/
        (each: routes.tsx, components/, hooks/, *.test.tsx)
      lib/                # permissions helpers, url-state, sse, formatting
    e2e/                  # Playwright specs + fixtures
  portal/                 # LATER (Next.js), public read-only portal
  mobile/                 # LATER (Expo/React Native), task approvals
packages/
  ui/                     # design system: tokens (CSS vars), Tailwind preset, RAC-based components, Storybook
  api-client/             # GENERATED by Orval from openapi.json (+ MSW handlers, Zod); never hand-edited
  viewer-core/            # framework-light page/annotation geometry, OCR text model, pdf.js wrapper (reused by mobile/portal)
  config/                 # tsconfig, eslint, prettier, tailwind base, vitest presets
```

The admin console stays inside `apps/web` and is not a separate app. It shares the shell, auth and components. Route-level code splitting (`/admin/*`, `viewer`, `pdf.js`) keeps the main bundle small. Budget: initial JS under 250 KB gzip, with the viewer chunk loaded on demand.

### 1.3 Cross-cutting conventions
- **Permission-aware UI.** The API returns effective rights per resource (`_rights: ["read","write","delete","annotate","redact","manageAcl"]`). The UI hides actions the user can never perform and disables, with a tooltip reason, actions blocked by state (for example "Checked out by J. Doe", "Under legal hold"). The server stays authoritative.
- **Errors.** RFC 9457 `problem+json`. Field errors map onto form fields. A 409 (lock or ETag) shows a "reload / compare" dialog.
- **Concurrency.** Metadata and ACL writes send `If-Match: <etag>`.
- **Lists.** Cursor pagination plus a total-count estimate. Infinite scroll in grids, with a "Load more" button for keyboard and screen-reader users.

### 1.4 Later clients (outline only)
- **Mobile app (later, after phase 4).** Expo + React Native. Scope: task inbox, approve/reject with comment, a document preview using page images and OCR text, push notifications, and mobile capture (camera + edge crop) once phase 3 capture APIs are stable. Reuses `api-client` (fetchers, not DOM hooks), the tokens (exported as JSON) and `viewer-core` geometry. Auth: OIDC through AppAuth with the system browser. Alternative to weigh: an installable PWA of `apps/web` restricted to `/tasks`. That costs less but gives weaker push and camera support on iOS (Q8).
- **Public portal (later).** Next.js (SSR/ISR, SEO) with read-only, anonymous or citizen login. It only shows documents published to the portal (redacted renditions only), with search and a viewer. It uses a separate, narrower API scope (`/public/*`) and never calls the internal endpoints.

---

## 2. Information architecture

### 2.1 Navigation map

```
┌ Top bar: [≡] DMS logo · Global search (/) ·································· [+ Upload] [🔔 n] [Avatar ▾]
├ Left nav (collapsible, 56px icons / 232px labels)
│   Home
│   Browse  ─────────── folder tree (lazy) appears in a secondary panel on Browse routes
│   Search  ─ Saved searches (sub-list)
│   Review queue (badge)          [role: indexer]       phase 3
│   Tasks (badge)                                       phase 4
│   Records                       [role: records mgr]   phase 5
│   ── Admin                      [role: admin]
│       Users · Roles · Templates · Volumes · Pipeline · Workflows · Retention · Legal holds · Audit
└ Content area (routes below). Document viewer can open full-page or as a split view from lists.
```

Keyboard: `/` focuses search, `g b` browse, `g t` tasks, `g r` review, `?` opens the shortcut sheet. Every shortcut has a menu equivalent and can be turned off (SC 2.1.4).

### 2.2 Screens

The API column uses the README sketch names. `+` marks additions requested in §6.

| # | Route | Screen | Purpose | Key components | API endpoints | Phase |
|---|---|---|---|---|---|---|
| S0 | `/login`, `/auth/callback` | Sign-in redirect, session expired | OIDC handoff. No password form of our own. | Full-page status, retry | `+GET /auth/login`, `+GET /auth/session`, `+POST /auth/logout` | 1 |
| S1 | `/` | Home | Recent documents, checked-out by me. Later: my tasks, review count, saved searches. | Card list, stat tiles | `+GET /me`, `+GET /documents?recent=me`, `+GET /documents?checkedOutBy=me`; P3/P4 counters | 1 (grows) |
| S2 | `/browse/:folderId?` | Folder browser | Navigate the tree, list contents, file operations | FolderTree, Breadcrumbs, DocumentGrid (table/thumbnail toggle), Toolbar, Selection bar, Details side panel | `GET /folders/{id}/children`, `+GET /folders/{id}` (with ancestors), `POST /folders`, `+PATCH /folders/{id}`, `+DELETE /folders/{id}`, `+PATCH /documents/{id}` (move/rename), `+GET /documents/{id}/thumbnail` | 1 |
| S3 | dialog | New folder / Rename / Move to… | Accessible alternative to drag-to-move | Dialog, FolderPicker (tree) | as S2 | 1 |
| S4 | dialog | Permissions (folder/document) | View and edit ACL entries, show inheritance | PrincipalPicker, RightsMatrix, InheritanceNotice | `+GET/PUT /folders/{id}/acl`, `+GET/PUT /documents/{id}/acl`, `+GET /principals?q=` | 1 |
| S5 | `/documents/:id` (`?v=&page=`) | Document viewer | Read pages, OCR text, versions, metadata, activity | PageCanvas, Thumbnails rail, Text pane, Info panel tabs, Check-out bar | `GET /documents/{id}`, `GET /documents/{id}/pages/{n}`, `GET /documents/{id}/pages/{n}/text` (+ word boxes), `GET /documents/{id}/versions`, `+GET /documents/{id}/content` (download original), `POST /documents/{id}/checkout`, `POST /documents/{id}/checkin` (+ file), `+DELETE /documents/{id}/checkout` (cancel), `+GET /audit?resource=` | 1 |
| S6 | `/documents/:id/versions/compare?a=&b=` | Version compare | Side-by-side pages + metadata diff | Synced PageCanvas ×2, DiffList | versions, pages, `+GET /documents/{id}/versions/{v}/metadata` | 2 |
| S7 | Viewer tab "Metadata" | Metadata editor | Edit template fields, tags, links | TemplateForm, TagInput, LinkList | `PUT /documents/{id}/metadata`, `+GET /templates/{id}`, `+GET /tags?q=`, `+POST/DELETE /documents/{id}/links` | 1 (name/tags), 2 (template fields) |
| S8 | Viewer tool mode | Annotations | Highlight, sticky note, stamp, freehand-free rectangle | AnnotationToolbar, overlay layer, AnnotationList (accessible list of all annotations) | `POST /documents/{id}/annotations`, `+GET`, `+PATCH`, `+DELETE …/annotations/{aid}`, `+GET /stamps` | 2 |
| S9 | Viewer tool mode | Redaction | Mark regions or text and request a burned-in redacted rendition | RedactTool, ReasonPicker, Rendition switcher | `+POST /documents/{id}/redactions` (marks), `+POST /documents/{id}/renditions/redacted` (job), `+GET /documents/{id}/renditions` | 2 (late) |
| S10 | `/search?q=&f.*=&folder=&sort=` | Search | Full-text + field + fuzzy search with facets | SearchBar (query chips), FacetPanel, ResultList with hit snippets, Preview pane, Save search | `GET /search` (+facets, +highlights), `+GET /search/suggest?q=`, `POST /saved-searches` | 2 |
| S11 | `/search/saved` | Saved searches | Run, rename, share, delete | Table | `+GET/PATCH/DELETE /saved-searches/{id}` | 2 |
| S12 | drawer (global) `/upload` | Upload | Drag/pick files or folders, choose destination + template, add CSV manifest | Dropzone (with button), FileQueue, DestinationPicker, progress | `POST /ingest` (+ presigned/multipart: `+POST /uploads`, `+PUT part`, `+POST /uploads/{id}/complete`), `GET /ingest/{id}` | 3 |
| S13 | `/ingest` | My imports / Pipeline status | Track ingest jobs per stage, retry failed ones | JobTable, StagePipeline indicator, ErrorDetails | `+GET /ingest?mine=1&status=`, `GET /ingest/{id}`, `+POST /ingest/{id}/retry`, SSE | 3 |
| S14 | `/review` | Review queue | Low-confidence items waiting for a human | QueueTable (filters: doc type, reason, age), Claim, bulk assign | `+GET /review-items?status=&type=`, `+POST /review-items/{id}/claim`, `+POST /review-items/{id}/release` | 3 |
| S15 | `/review/:itemId` | Review workbench | Validate fields side by side with the page image, reclassify, split/merge pages | PageCanvas + field boxes, ExtractionForm (confidence), ClassPicker, PageOps | `+GET /review-items/{id}` (fields, confidence, bbox, candidates), `+POST /review-items/{id}/submit`, `+POST …/reject`, `+GET /lookups/{source}?q=` | 3 |
| S16 | `/tasks?view=mine|group|sent|done` | Task inbox | Approvals and work items with SLA status | TaskList (split view), SLA badge, Filters, bulk approve (if allowed) | `GET /tasks?assignee=me` (+filters, counts), SSE | 4 |
| S17 | `/tasks/:id` | Task detail | Act on a task: view doc, fill outcome form, comment, delegate | Viewer (embedded), OutcomeForm, History timeline | `+GET /tasks/{id}`, `POST /tasks/{id}/complete`, `+POST /tasks/{id}/claim`, `+POST /tasks/{id}/delegate`, `+POST /tasks/{id}/comments` | 4 |
| S18 | dialog | Start workflow | Start a definition on selected documents | DefinitionPicker, start form | `+GET /workflows`, `POST /workflows/{def}/start` | 4 |
| S19 | Viewer tab "Workflow" | Document workflow history | Instances, current step, who holds it | Timeline | `+GET /documents/{id}/workflows` | 4 |
| S20 | `/records/due` | Retention due | Documents reaching end of retention. Request disposition. | Table with schedule, trigger date, hold flag | `GET /retention/due`, `+POST /dispositions` | 5 |
| S21 | `/records/dispositions` | Disposition approvals | Approve/reject disposition batches. Show the log. | Batch table, ApproveDialog (with typed confirmation) | `+GET /dispositions`, `+POST /dispositions/{id}/approve|reject` | 5 |
| S22 | `/records/holds` (+ `/admin/legal-holds`) | Legal holds | Create a hold (scope = folders, documents, search), list held items, release | HoldForm, ScopeBuilder, HeldItems table | `POST /legal-holds`, `+GET /legal-holds`, `+GET /legal-holds/{id}/items`, `+POST /legal-holds/{id}/release` | 5 |
| S23 | Viewer tab "Records" | Document records info | Schedule, trigger, disposal date, holds | Key/value list | in `GET /documents/{id}` | 5 |
| A1 | `/admin/users` | Users | List and search users synced from IdP, assign roles and groups, deactivate | Table, UserDrawer | `GET /users`, `+PATCH /users/{id}`, `+GET /groups` | 1 |
| A2 | `/admin/roles` | Roles | Define roles and their global rights | Table, RoleEditor (rights checklist) | `GET/POST /roles`, `+PATCH/DELETE /roles/{id}` | 1 |
| A3 | `/admin/templates` (+`/:id`) | Templates | Document types, fields (type, required, validation, lookup), extraction hints | FieldListEditor (reorder with keyboard), FieldDialog, preview form | `/templates` CRUD, `+/templates/{id}/fields` | 2 |
| A4 | `/admin/volumes` | Volumes | Storage volumes, capacity, status, default volume | Table, capacity meter, VolumeForm | `/volumes` CRUD, `+GET /volumes/{id}/stats` | 3 |
| A5 | `/admin/pipeline` | Pipeline monitor | All ingest jobs and stage throughput, failure triage, capture sources (watched folders, mailboxes) | Stage counters, JobTable, SourceForm | `+GET /ingest` (all), `+GET /pipeline/stats`, `+/capture-sources` CRUD | 3 |
| A6 | `/admin/workflows` | Workflow definitions | List, enable/disable, inspect step graph (read-only). No visual designer in this plan (Q9). | Table, StepList | `+GET /workflows`, `+PATCH /workflows/{id}` | 4 |
| A7 | `/admin/retention` | Retention schedules | Trigger event, period, action, approval required. Assign to templates/folders. | Table, ScheduleForm | `/retention-schedules` CRUD | 5 |
| A8 | `/admin/audit` | Audit explorer | Search the audit log by actor, action, resource, time. Export CSV. | FilterBar, virtualized table, EventDetail drawer | `GET /audit?resource=&actor=&action=&from=&to=` (+cursor), `+GET /audit/export` | 5 |
| U1 | `/settings` | Preferences | Density, language, default view, notification prefs | Form | `+GET/PATCH /me/preferences` | 1 |
| E* | — | 403, 404, offline, lock conflict, server error | Consistent, recoverable error states | ErrorState | — | 1 |

---

## 3. Key interaction designs

Geometry convention, shared with backend and conception: every bbox (OCR words, extracted fields, annotations, redactions, search hits) is `{page, x, y, w, h}` normalized 0–1 in the unrotated page space of a specific `version_id`. The viewer applies zoom and rotation.

### 3.1 Folder browser (S2)

```
┌────────────────────────────────────────────────────────────────────────────────────────────┐
│ Browse › Finance › Invoices › 2026                        [New folder] [Upload] [⋯]        │
├───────────────────────┬────────────────────────────────────────────────┬───────────────────┤
│ FOLDERS               │ ☐ Name ▲          Type     Modified   By    ⓘ  │ DETAILS           │
│ ▾ Finance             │ ☐ 📁 Q1                    2026-03-31 AL       │ INV-4471.pdf      │
│   ▾ Invoices          │ ☐ 📁 Q2                    2026-06-30 AL       │ [thumbnail]       │
│     ▸ 2025            │ ☑ 📄 INV-4471.pdf  Invoice 2026-11-02 JD  🔒  │ TYPE  Invoice     │
│     ▸ 2026  ◀ current │ ☐ 📄 INV-4472.pdf  Invoice 2026-11-03 OCR…    │ VENDOR Acme SA    │
│   ▸ Contracts         │ ☐ 📄 scan_0012.tif —       2026-11-04 ⚠review │ v3 · checked out  │
│ ▸ HR                  │                                                │  by J. Doe        │
│                       │ 1 selected  [Open] [Download] [Move…] [Delete] │ [Open] [Perms…]   │
└───────────────────────┴────────────────────────────────────────────────┴───────────────────┘
```
- The tree is an ARIA `tree` (RAC Tree). Children load lazily. Type-ahead works. The current folder is synced with the URL. The tree pane is resizable with a keyboard-operable splitter and collapses below 1024px.
- The grid is an ARIA `grid`. Arrow keys move between rows, Space selects, Shift/Ctrl extend the selection, Enter opens, and `F2` renames. Clicking a column header sorts. A column chooser persists to preferences. A table/thumbnail toggle is available.
- Status icons always carry text (lock + "Checked out by J. Doe", "Processing: OCR", "Needs review", "Legal hold"), never color alone.
- Dragging rows onto tree folders moves them. A "Move to…" dialog does the same job (SC 2.5.7). Dropping files from the OS opens the Upload drawer (phase 3) with the destination prefilled.
- The details panel shows a summary of the selected item and its main actions. Double-click or Enter opens the viewer.
- Empty folder: an explanation plus the Upload/New folder actions, if the user has rights.

### 3.2 Document viewer (S5, S7–S9)

```
┌────────────────────────────────────────────────────────────────────────────────────────────┐
│ ← Back  INV-4471.pdf   v3 ▾  [Checked out by you · Check in…] [Download▾] [Start wf] [⋯]  │
├──────┬─────────────────────────────────────────────────────────┬───────────────────────────┤
│ PAGES│  [−] 125% [+] [Fit w] [⟳]  │ View: Page | Text | Both │ │ Info Metadata Versions    │
│ ┌──┐ │  Tools: [Select] [Highlight] [Note] [Stamp] [Redact]   │ Annotations Activity      │
│ │1 │ │ ┌───────────────────────────────────────────┐           │ ─────────────────────────│
│ └──┘ │ │ ACME SA                    INVOICE        │           │ TEMPLATE  Invoice         │
│ ┌──┐ │ │ ░░░░░░░░ (highlight)                       │           │ INVOICE NO [INV-4471  ]  │
│ │2 │ │ │        ┌─sticky──┐                        │           │ VENDOR     [Acme SA  ▾]  │
│ └──┘ │ │        │ check VAT│                        │           │ DATE       [2026-11-02]  │
│  …   │ │ ██████████ (redaction mark, pending)       │           │ AMOUNT     [1 240,00  ]  │
│      │ └───────────────────────────────────────────┘           │ TAGS  [q4] [paid] [+]     │
│      │  Page 1 of 4   ◀ ▶     Find in document [ vat     ] 3/7 │ [Cancel] [Save]           │
└──────┴─────────────────────────────────────────────────────────┴───────────────────────────┘
```
- **Pages.** A virtualized canvas, so only visible pages plus one are rendered. It uses pdf.js for PDF originals and image tiles for scans. A thumbnail rail is optional and can be toggled off. `PgUp/PgDn`, `Home/End` and "go to page" work. Rotation is a view-only setting unless the user saves a new version.
- **OCR text.** The "Text" view shows the per-page OCR text as real, selectable HTML. This is the accessible alternative to the canvas image (SC 1.1.1) and lets screen-reader users read scans. "Both" overlays invisible word boxes on the image, so selection and copy, find-in-document and search-hit highlights (sticky yellow `#ffe98a`) line up. A "Low OCR confidence" notice appears when the backend flags it.
- **Versions tab.** A list of version number, author, date, comment and size. Clicking a version views it read-only, with a "Viewing v2, not current" banner. Actions: compare (phase 2), restore as new version (writes a new version and never alters history), download that version.
- **Check-out/in.** Check-out locks the document and shows a banner. Check-in opens a dialog for a new file (optional, so a metadata-only check-in works), a comment, and a major/minor version flag if the backend supports it. Cancel check-out is offered. Other users see "Checked out by X since …" and edit actions are disabled with that reason.
- **Metadata tab.** A form generated from the template. It is read-only by default; "Edit" switches the form to edit mode. It shows validation inline, saves with ETag, and changing the template prompts for field mapping. In phase 1 it holds name, tags and a basic key/value view only.
- **Annotations (phase 2).** A tool palette with highlight (text-snapped when OCR words exist, rectangle otherwise), sticky note, stamp (from the admin stamp list) and a rectangle. Every annotation also appears in the **Annotations tab list**, where it can be focused, edited and deleted by keyboard. Creating one by keyboard: select text in the Text view, then "Highlight selection" or "Add note". Annotations are stored separately and never touch the file. Show/hide toggles exist per type.
- **Redaction (phase 2, late).** The Redact tool marks regions or text selections and can search-and-redact a term across pages, with a reason code. Marks stay *pending* (hatched outline, not a solid fill, so they are not mistaken for applied redaction) until "Apply redactions" queues a **server-side burn into a derived rendition**. The original is untouched. The rendition switcher (`Original | Redacted r1`) lets users without the `viewOriginal` right see only the redacted rendition. They get no client-side masking of originals, because the server must never send them the original. Applying requires confirmation and is audited.
- **Activity tab.** Audit events for the document (viewed, downloaded, versioned, permissions changed).

### 3.3 Search with facets (S10)

```
┌────────────────────────────────────────────────────────────────────────────────────────────┐
│ [ vendor:"Acme SA"  amount>1000  vat                              ] [Search] [Save search] │
│  Scope: (•) Everywhere ( ) Finance/Invoices   Fuzzy [on]      412 results · sorted Relevance│
├──────────────────────┬───────────────────────────────────────────┬─────────────────────────┤
│ FILTERS   Clear all  │ 📄 INV-4471.pdf  · Invoice · Finance/…/2026│  Preview: page 2        │
│ DOCUMENT TYPE        │   …total incl. <mark>VAT</mark> 20% …  p.2 │  [page image with       │
│ ☑ Invoice (380)      │   VENDOR Acme SA · DATE 2026-11-02         │   hit highlights]       │
│ ☐ Contract (32)      │ 📄 INV-4390.pdf  · Invoice …               │                         │
│ MODIFIED             │   …                                        │  [Open document]        │
│ ○ Last 7 days (12)   │                                            │                         │
│ ○ Custom… [from][to] │                                            │                         │
│ VENDOR  [filter…]    │                                            │                         │
│ ☐ Acme SA (210) …    │   [Load more]                              │                         │
│ TAGS · AUTHOR · STATUS│                                           │                         │
└──────────────────────┴───────────────────────────────────────────┴─────────────────────────┘
```
- Query input: free text plus field chips (`field:value`, `>`, `<`, ranges), with autocomplete for field names (from templates) and values (`/search/suggest`). An "Advanced" form builds the same query for users who don't type syntax. The whole state lives in the URL.
- Facets come from the search response (counts for selected and unselected values). A facet is a checkbox group inside a `fieldset` with `legend`. Facets with long value lists get a filter box and a "Show more" button. When template-specific facets appear after a type is selected, they are announced politely.
- Results show snippets with highlights (`<mark>`), page number of the hit, path, type and key fields. Opening a result lands on the hit page with find-in-document prefilled.
- The result count is announced through an `aria-live="polite"` status. Changing a facet keeps focus where it was (SC 3.2.2).
- Saved searches: name, optional share with groups, and a reserved "notify on new matches" option for later.
- Results are ACL-filtered on the server. The UI never shows counts that include documents the user can't read (backend requirement).

### 3.4 Review queue and workbench (S14, S15)

```
┌────────────────────────────────────────────────────────────────────────────────────────────┐
│ Review › scan_0012.tif   Reason: low confidence (2 fields) · Classified Invoice 71% [Change]│
│ Item 3 of 27 in queue   [◀ Prev] [Skip] [Next ▶]          Claimed by you · 14:02           │
├───────────────────────────────────────────────┬────────────────────────────────────────────┤
│ [page 1 ▾] [−][+][Fit]   Pages: 1 2 3 [Split…]│ TEMPLATE  Invoice ▾                        │
│ ┌───────────────────────────────────────────┐ │ INVOICE NO  [INV-4473    ] ● 98%           │
│ │ ACME SA                 ┏━━━━━━━━━━━┓    │ │ VENDOR      [Acme S.A.  ▾] ▲ 62% ← focused │
│ │                         ┃ Acme S.A. ┃◀───┼─┼─ box of focused field                      │
│ │                         ┗━━━━━━━━━━━┛    │ │      lookup: did you mean "Acme SA" (ERP)? │
│ │ Total: 1 240,00   ┌──────────┐           │ │ DATE        [2026-11-04  ] ● 95%           │
│ │                   │1 240,00  │           │ │ AMOUNT      [1240.00     ] ▲ 55%  ⚠ format │
│ │                   └──────────┘           │ │ DESTINATION [Finance/Invoices/2026 …]      │
│ └───────────────────────────────────────────┘ │ [Reject / not a document…]  [Save & next ⏎]│
└───────────────────────────────────────────────┴────────────────────────────────────────────┘
```
- **Side by side.** Focusing a field scrolls and zooms the page to its bbox and outlines it with a 3px ink border. Clicking a region of the image, or drawing a box, fills the focused field from the OCR words inside it ("click-to-capture"). Keyboard users get a "Pick from text" list of OCR lines near the candidate bbox.
- **Confidence.** Shown as icon + text + percentage. Low (`▲`, warning orange text variant) sorts first, and focus starts on the first low-confidence field. The thresholds come from the backend.
- **Lookups.** Fields bound to line-of-business data use a ComboBox backed by `/lookups/{source}`, and a mismatch shows an inline suggestion.
- **Throughput.** `Ctrl+Enter` saves and moves to the next item, and `Alt+↑/↓` moves between fields. The queue auto-claims the next item. Items release on leave or after an idle timeout (backend lock TTL). Optimistic navigation prefetches the next item's page image.
- **Page ops.** Split the batch at page N, delete blank pages, rotate. All of these are sent as one submission. The server creates the documents.
- **Reject.** Reason (wrong document, illegible, duplicate), which sends the item to an exception state visible in S13 and A5.

### 3.5 Task inbox (S16, S17)

```
┌────────────────────────────────────────────────────────────────────────────────────────────┐
│ Tasks  [Mine 7] [My groups 12] [Sent by me] [Completed]    Filter: type ▾ due ▾  [search] │
├──────────────────────────────────────┬─────────────────────────────────────────────────────┤
│ ● Approve invoice INV-4471           │ Approve invoice INV-4471    Step 2/3 · Invoice appr.│
│   Due today 17:00 · ⚠ SLA at risk   │ From: AP clerk (L. Martin) · Due today 17:00        │
│ ○ Review contract C-88               │ ┌ embedded viewer (pages | metadata) ──────────────┐│
│   Due in 2 days                      │ │                                                   ││
│ ○ Sign NDA – Beta Ltd                │ └───────────────────────────────────────────────────┘│
│   Overdue 1 day · ⛔ escalated       │ Comment [                                         ] │
│                                      │ [Approve] [Reject] [Request changes] [Delegate…]   │
│                                      │ History: created 09:12 · L. Martin submitted …      │
└──────────────────────────────────────┴─────────────────────────────────────────────────────┘
```
- The split view on wide screens becomes list → detail navigation under 1024px. The list is an ARIA listbox or grid. Unread state shows as bold plus a dot plus visually hidden text ("unread").
- SLA status uses an icon and text (`On track`, `At risk`, `Overdue`, `Escalated`), never color alone.
- Outcome buttons come from the task definition (`outcomes[]`), with an optional per-outcome form (for example "Reject" requires a comment). Completing a task shows an undo toast for about 5s when the backend supports a grace period (Q10). Otherwise it asks for confirmation on destructive outcomes.
- Group tasks need **Claim** before acting. Delegate uses a PrincipalPicker.
- New tasks arrive over SSE. The badge updates and an `aria-live` announcement is made at most once per minute.

---

## 4. Design system plan (`packages/ui`)

### 4.1 Direction
The handoff gives the visual DNA: IBM Plex, ink-on-paper, mono uppercase labels, zone colors, and hard offset shadows. A dense daily-use app needs calmer surfaces, so we keep the identity in typography, labels, borders and color semantics. The "whiteboard" flourishes (dashed zones, thick borders, big hard shadows, Kalam) are limited to a few signature spots.

### 4.2 Tokens (CSS custom properties, Tailwind v4 `@theme`)

All ratios below were computed against white (`#ffffff`) and the board background (`#f8f7f3`).

| Token | Value | Use | Contrast |
|---|---|---|---|
| `--ink` | `#1d2430` | primary text, icons, focus ring, signature borders | 15.6 / 14.5 |
| `--text` | `#3a4352` | body text | 10.0 / 9.3 |
| `--muted` | `#596274` | secondary text, placeholders | 6.1 / 5.7 |
| `--border-control` | `#7d8696` (new) | input, checkbox and select borders (SC 1.4.11 ≥3:1) | 3.7 / 3.4 |
| `--border-subtle` | `#d6d3cb` (dot grid) | decorative dividers only, never the sole boundary of a control | 1.5 |
| `--surface` | `#ffffff` | panels, tables, viewer chrome | — |
| `--canvas` | `#f8f7f3` (board) | app background, viewer backdrop | — |
| `--surface-selected` | `#f3f5fb` (core tint) | selected rows, plus a 3px left ink bar so selection isn't color-only | — |
| `--primary` | `#2b59c3` (capture) | links, primary buttons (white text 6.3:1), active nav | 6.3 / 5.9 |
| `--accent-pipeline` | `#6b4fbb` (processing) | processing/OCR/review status | 6.1 |
| `--accent-records` | `#8a6a2f` (storage) | retention, holds, records area | 5.0 / 4.7 |
| `--success` | `#1f6b45` (access green darkened; `#2f8a5b` is only 4.3:1) | success text/icons. `#2f8a5b` is kept for fills and borders | 6.5 / 6.0 |
| `--warning` | `#a35f17` text, `#d9822b` fill (ink text on fill 5.3:1) | SLA at risk, low confidence | 5.0 / 4.7 |
| `--danger` | `#b3261e` (new, not in handoff) | errors, destructive actions, overdue | 6.5 / 6.1 |
| `--highlight` | `#ffe98a` (sticky) | search hits, sticky notes, highlight annotations (ink on it 12.8) | — |
| `--workflow-tint` | `#fff8ec` | task / workflow context surfaces | — |

Each zone color gets a 6% tint for background badges (for example `color-mix(in srgb, var(--primary) 6%, white)`), with text in the full color. Every pair is verified ≥4.5:1 in CI (§5.7). Dark mode: the tokens are semantic, so a dark theme can be added later, but it is not in phases 1–5 (Q5).

### 4.3 Type, density, shape
- **IBM Plex Sans**, self-hosted woff2 with `font-display: swap`. Weights 400, 500, 600, 700. Scale: 12 / 13 / **14 (base)** / 16 / 20 / 24 / 30. Line heights 16/18/20/24/28/32/38. App body is 14/20. Dense table cells are 13/18. Text resizes to 200% without loss (rem units, reflow at 320 CSS px for non-viewer screens, SC 1.4.10).
- **IBM Plex Mono 500, uppercase, letter-spacing .08em, 11–12px** for section labels, metadata keys, status pills, document IDs and hashes. This is the most recognizable carry-over from the handoff.
- **Kalam** is not used for app UI or user data, because handwriting fonts hurt legibility. It is allowed only in empty-state illustrations, and even there optional.
- **Density.** Two modes, `compact` (row 32px, controls 28px) and `comfortable` (row 40px, controls 36px), set per user. Minimum pointer target is 24×24 (SC 2.5.8). Icon buttons are 28px with a tooltip and `aria-label`.
- **Spacing.** 4px base scale. Panels are separated by 1px `--border-subtle` lines plus spacing, not boxes inside boxes.
- **Shape.** Controls get radius 6. Cards, dialogs and popovers get radius 10 (the handoff card radius).
- **Signature elements** (used sparingly): dialogs, popovers, menus and the drag ghost get a **2px ink border + `3px 3px 0 var(--ink)` hard shadow**. Zone label pills (mono, solid zone color, white text) mark area headers (Review = processing purple, Records = storage brown, Admin = ink). A dashed 2px zone-color border marks drop zones, which is exactly the handoff's dashed zone motif.
- **Focus.** A `:focus-visible` 2px `--ink` outline with 2px offset and a white halo, so it stays visible on colored fills and on the viewer canvas (SC 2.4.7, 2.4.11, 2.4.13 target). Sticky headers set `scroll-padding-top` so focused items are never hidden (2.4.11).
- **Motion.** 120–180ms ease-out, and all of it is disabled under `prefers-reduced-motion`.

### 4.4 Components (build order)
Phase 1 core: Button, IconButton, Link, TextField, TextArea, Select, ComboBox, Checkbox, Radio, Switch, DatePicker, Tag/Chip, Badge/StatusPill, Tooltip, Menu, Dialog, AlertDialog, Drawer, Popover, Toast (live region), Tabs, Breadcrumbs, Tree, DataTable (grid, sort, select, virtualized), Pagination/LoadMore, Splitter, Skeleton, EmptyState, ErrorState, Banner, AppShell, SideNav, TopBar, Avatar, PrincipalPicker, FolderPicker, KeyValueList, Timeline, FileIcon.
Later: FacetGroup, QueryInput (chips), Dropzone, ProgressList, ConfidenceIndicator, DynamicForm (template-driven), RightsMatrix, Meter, StepIndicator (pipeline stages), CommandPalette (Ctrl+K, optional).
The viewer components (PageCanvas, OverlayLayer, ThumbRail, TextPane, AnnotationToolbar) live in `apps/web/features/viewer`, with their geometry in `packages/viewer-core`.

### 4.5 WCAG 2.2 AA checklist we design to
Landmarks and skip link. One `h1` per route. Route change moves focus to `h1` and updates `document.title`. Every icon-only control has a name. Status is never conveyed by color alone. Errors are announced and linked with `aria-describedby`, and an error summary appears on submit. Dragging always has an alternative (2.5.7). Target size ≥24px (2.5.8). Help (the shortcut sheet) is in a consistent location (3.2.6). Redundant entry is avoided: the review workbench and check-in prefill known values (3.3.7). Authentication follows 3.3.8 (IdP-hosted, password managers allowed, no cognitive tests on our side). Timeouts warn users and let them extend the session (2.2.1). Scanned content is available as text (OCR pane).

---

## 5. Delivery plan

Sizes: **S** ≤2 days, **M** 3–5 days, **L** 6–10 days (one dev). The ordering inside a phase is the build order. "DoD" for every task: tests per §5.7, Storybook story for any new `ui` component, axe clean, i18n keys, no hard-coded colors.

### Phase 0 — UI foundation (runs during backend foundation)
| # | Task | Size | Acceptance criteria |
|---|---|---|---|
| 0.1 | Scaffold `apps/web` (Vite, React Router, TS strict), `packages/ui`, `packages/config`, Turborepo pipelines | S | `pnpm dev` serves the app. `pnpm build/test/lint/typecheck` are green in CI. |
| 0.2 | Tokens + Tailwind preset + Plex fonts + base styles. Contrast test script. | M | Every token in §4.2 exists as a CSS var. A CI script fails if any declared text/bg pair is <4.5:1 (UI <3:1). |
| 0.3 | Orval pipeline: `openapi.json` → `packages/api-client` (hooks, Zod, MSW). Drift check in CI. | M | Changing the spec without regenerating fails CI. The app runs fully on MSW with `VITE_MOCK=1`. |
| 0.4 | Auth: BFF session flow (or oidc-client-ts fallback), `/me`, route guards, session-expiry warning, logout | M | Login via dev Keycloak works end to end. An expired session shows a warning at T-2min with "stay signed in". A 401 triggers re-auth and returns to the same URL. |
| 0.5 | App shell: TopBar, SideNav, skip link, routing focus management, error boundaries, 403/404 pages, toasts, i18n setup | M | Keyboard-only navigation reaches every nav item. axe has 0 violations on the shell. Route change focuses `h1`. |
| 0.6 | Core `ui` components batch 1 (form controls, Button, Dialog, Menu, Tabs, Tooltip, Toast, Breadcrumbs) | L | Each has stories, interaction tests and axe checks. Both densities are supported. |

### Phase 1 — Browse + viewer (+ users/roles admin)
| # | Task | Size | Acceptance criteria |
|---|---|---|---|
| 1.1 | Tree + DataTable components (virtualized, multi-select, sort, column chooser) | L | 10k rows scroll at 60fps on a mid laptop. The APG tree and grid keyboard patterns pass Playwright keyboard specs. |
| 1.2 | Folder browser S2 (tree, breadcrumbs, grid/thumbnail views, details panel, URL state) | L | Deep link `/browse/:id?sort=` restores the exact view. Back/forward work. Status icons have text alternatives. |
| 1.3 | Folder/document ops: new folder, rename, move (dialog + DnD), delete (confirm) | M | Every op works by keyboard without drag. A 409 or 403 shows a specific message. The list updates optimistically and rolls back on failure. |
| 1.4 | Viewer shell S5: header, toolbar, tabs panel, resizable layout | M | Layout works at 1280 and 1920 widths and at 200% zoom. Panels collapse below 1024px. |
| 1.5 | Page rendering: image tiles + pdf.js, virtualization, zoom/fit/rotate, page nav, thumbnails | L | First page visible in <1.5s on a 200-page doc (p75, local stack). Memory stays stable while scrolling 200 pages. |
| 1.6 | OCR Text view + word-box overlay + find-in-document | M | The Text view is readable by NVDA/VoiceOver. Find highlights hits on image and text and announces "3 of 7". |
| 1.7 | Versions tab + view old version + download original/version | M | The old-version banner shows. Download uses the authorized URL. Restore-as-new is gated by right. |
| 1.8 | Check-out / check-in / cancel flows with lock display | M | A second user sees the lock owner and edit actions disabled with a reason. Check-in with a file creates v+1. |
| 1.9 | Basic metadata (name, tags) + Activity tab | S | ETag conflict shows a reload dialog. Activity lists audit events, paged. |
| 1.10 | Permissions dialog S4 (view inheritance, edit ACL, principal picker) | M | Inherited entries are read-only with "break inheritance" (if the API supports it). Changes are audited (verified via Activity). |
| 1.11 | Admin Users A1 + Roles A2 | M | Search users, assign roles, deactivate. Non-admins get 403 on `/admin/*` and the nav item is hidden. |
| 1.12 | Home S1 (recent, checked out by me) + Preferences U1 (density, language) | S | Density switch applies app-wide without reload and persists. |

### Phase 2 — Metadata, search, annotations
| # | Task | Size | Acceptance criteria |
|---|---|---|---|
| 2.1 | DynamicForm from template fields (string, number, date, enum, lookup, multi, required, regex) | L | All field types render, validate client-side from the definition and show server errors per field. Stories cover each type. |
| 2.2 | Metadata tab with templates (edit mode, template change mapping) | M | Changing the template shows the fields that will be dropped and requires confirmation. |
| 2.3 | Admin Templates A3 (fields CRUD, keyboard reorder, preview) | L | Reorder works with keyboard (move up/down). The preview renders the DynamicForm. |
| 2.4 | Search page S10: QueryInput, results with snippets, URL state, preview pane | L | A query round-trips through the URL. Snippets highlight. Opening a result goes to the hit page. Count is announced. |
| 2.5 | Facets (type, date, template fields, tags, author, status) | M | Facet counts update. Focus is preserved. Fieldset/legend semantics are present. "Clear all" works. |
| 2.6 | Global search in TopBar with suggestions | S | `/` focuses it. Combobox semantics are correct. Enter goes to S10. |
| 2.7 | Saved searches (create, list S11, share) | S | A saved search reproduces the same results URL. Shared ones are visible to group members. |
| 2.8 | Annotations: highlight, note, stamp, rectangle + Annotations tab list | L | Create, edit and delete work by pointer and by keyboard (Text view selection). Annotations persist per version. Show/hide works per type. |
| 2.9 | Version compare S6 | M | Synced scroll. The metadata diff lists changed fields. |
| 2.10 | Redaction marks + apply → redacted rendition + rendition switcher | L | Pending marks are visually distinct. Apply creates a rendition job with visible progress. A user without `viewOriginal` can only load the redacted rendition (verified at the network level in e2e). |

### Phase 3 — Upload + review queue
| # | Task | Size | Acceptance criteria |
|---|---|---|---|
| 3.1 | Upload drawer S12: dropzone + file picker, destination, template, resumable upload, CSV manifest | L | A 1 GB file resumes after a network drop. Folder upload keeps structure (if supported). Everything works by keyboard. |
| 3.2 | SSE client + Query invalidation | S | Job progress updates without refresh. Falls back to 10s polling when SSE is unavailable. |
| 3.3 | My imports S13 with stage pipeline indicator, errors, retry | M | Each stage shows its status in text. Retry is offered only for failed stages. |
| 3.4 | Review queue S14 (filters, claim/release, counts badge) | M | Claimed items show the claimant. The badge count matches the API. |
| 3.5 | Review workbench S15: field↔bbox linking, click-to-capture, confidence, lookups | L | Focusing a field zooms to its bbox. Click-to-capture fills from OCR words. Ctrl+Enter submits and loads the next item in <500ms (prefetched). |
| 3.6 | Workbench page ops: split, delete blank, rotate, reclassify; Reject flow | M | A split produces N documents server-side and the UI lands on the next item. |
| 3.7 | Admin Volumes A4 + Pipeline monitor A5 (incl. capture sources) | M | Capacity meters have text values. Failed jobs filter and bulk retry work. |

### Phase 4 — Tasks / approvals
| # | Task | Size | Acceptance criteria |
|---|---|---|---|
| 4.1 | Task inbox S16 (views, filters, SLA status, unread, live updates) | M | SLA states have text and icon. A new task appears via SSE with a throttled live announcement. |
| 4.2 | Task detail S17 (embedded viewer, outcome forms, comments, history) | L | Outcomes are rendered from the definition. A required comment is enforced. Completing a task moves to the next one. |
| 4.3 | Claim / delegate / bulk approve | M | Bulk approve appears only where the definition allows it. A partial failure lists per-item errors. |
| 4.4 | Start workflow dialog S18 + Workflow tab S19 | S | Starting a workflow from the browser selection works for N documents. The tab shows the current step and assignee. |
| 4.5 | Admin Workflows A6 (list, enable/disable, read-only step view) | S | Disabling a definition hides it from S18. |
| 4.6 | Notifications menu (bell) | S | Unread count. Mark all read. Every notification links to its task or document. |

### Phase 5 — Records admin
| # | Task | Size | Acceptance criteria |
|---|---|---|---|
| 5.1 | Admin Retention schedules A7 (CRUD, assign to templates/folders) | M | Validation on period and trigger. Impact preview ("affects ~N documents") if the API provides it. |
| 5.2 | Records tab S23 + hold badges across lists | S | A held document shows a "Legal hold" pill in every list. Delete and dispose actions are disabled with the reason. |
| 5.3 | Legal holds S22 (create with scope builder, held items, release) | M | A scope from a saved search or a folder previews its count. Release requires a reason and is audited. |
| 5.4 | Retention due S20 + disposition request | M | Held items are excluded and the exclusion is explained. The request creates a batch. |
| 5.5 | Disposition approvals S21 | M | Approval requires typing the batch ID (destructive). The log shows who, when and what. |
| 5.6 | Audit explorer A8 (filters, virtualized results, detail drawer, CSV export) | M | 1M-row log is browsable through the cursor. The export respects the active filters. |

### 5.7 Testing strategy
- **Unit/component (Vitest + Testing Library + MSW).** Hooks, permission helpers, URL-state parsers, DynamicForm, viewer geometry (`viewer-core`: rotation, zoom, bbox transforms are property-tested). Target: ≥80% lines in `packages/ui` and `viewer-core`, plus behavior-focused tests in features. No snapshot-only tests.
- **Storybook.** Every `ui` component has stories for states and both densities, with `@storybook/addon-a11y` and interaction tests run in CI (`test-runner`). Visual regression uses Playwright screenshots of stories on Chromium only, to keep it stable.
- **E2E (Playwright).** Runs against the docker-compose stack (API, Postgres, MinIO, search, Keycloak with seeded users per role and fixture documents, including a 200-page PDF and a TIFF scan batch). Uses the `storageState` auth per role. Critical journeys per phase: P1 login → browse → open → check-out → check-in v2 → see version. P2 search with facet → open hit page → annotate. P3 upload batch → watch pipeline → review and submit → document appears filed. P4 start workflow → approver completes → initiator sees outcome. P5 hold blocks disposition → release → dispose with approval. Chromium on every PR. Firefox + WebKit nightly.
- **Accessibility.** `@axe-core/playwright` scan on every route and major dialog state in e2e (0 serious or critical violations gates merges). Scripted keyboard-only journeys for tree, grid, viewer, review and tasks. A manual screen-reader pass (NVDA+Firefox, VoiceOver+Safari) at the end of each phase, using a short checklist kept in `docs/a11y/`. A reflow and zoom check at 320px / 200%.
- **Contract.** The Orval drift check plus MSW handlers generated from the same spec. A small set of e2e tests runs against the real API to catch spec/implementation mismatch.
- **Performance.** Lighthouse CI budgets on `/browse` and `/documents/:id` (LCP <2.5s, JS budget). A viewer scroll memory test on the 200-page fixture.

---

## 6. API needs, risks, open questions

### 6.1 Requests to conception / backend agents
1. **OpenAPI 3.1 spec** emitted by NestJS (`@nestjs/swagger`), with stable `operationId`s and named schemas, published as a build artifact (`apps/api/openapi.json`) so Orval can consume it.
2. **Auth BFF endpoints** (`/auth/login`, `/auth/callback`, `/auth/session`, `/auth/logout`), a cookie session, a CSRF token header, and `GET /me` returning profile, roles, global capabilities and preferences. If they reject a BFF: support bearer tokens plus **short-lived signed URLs** for page images, thumbnails and downloads.
3. **Effective rights on every resource** (`_rights[]`), plus `lock {by, since}`, `legalHold`, `status` and `processingStage` on document list items, so the browser doesn't make N+1 calls.
4. **Conventions.** Cursor pagination (`?cursor=&limit=` → `{items, nextCursor, totalEstimate}`), `problem+json` errors with field paths, ETag/If-Match on documents, metadata and ACLs, ISO-8601 UTC timestamps.
5. **Folders.** `GET /folders/{id}` with `ancestors[]`, a children response mixing folders and documents with sort/filter, plus `PATCH` (rename/move), `DELETE`, and bulk move/delete.
6. **Pages.** Rendered images at sizes (`?w=` or tiles), **OCR text with word boxes** (normalized 0–1, per version, with confidence), thumbnails, page count, a PDF original passthrough for pdf.js (Range requests), and an Office→PDF rendition.
7. **Versions.** Per-version metadata snapshot, restore-as-new, cancel checkout, download by version.
8. **ACL API.** Read/write with inheritance info, and `GET /principals?q=` (users + groups).
9. **Search.** Facets with counts for the selected template's fields, highlights with page numbers and bboxes, suggest endpoint, ACL-filtered counts, a documented query syntax (or a structured JSON query the UI builds).
10. **Annotations and redactions.** CRUD per version, stamp catalog, redaction marks separate from annotations, an apply job producing a rendition, renditions list, and a `viewOriginal` right.
11. **Ingest/upload.** Resumable/multipart upload (tus or S3 presigned multipart), `POST /ingest` referencing uploaded blobs plus destination, template and manifest, job list per user and global, per-stage status/errors, retry.
12. **Review queue resource** (from backend #2): items with reason, class candidates + confidence, fields with value/confidence/bbox, claim/release with lock TTL, submit (fields, class, page ops), reject, and `GET /lookups/{source}?q=`.
13. **Tasks.** Task detail with `outcomes[]` and an optional form schema per outcome, comments, claim, delegate, counts per view, bulk complete, SLA state as an enum.
14. **SSE `GET /events`** (per-user stream: `ingest.updated`, `task.assigned`, `review.count`, `document.updated`, `notification`).
15. **Records.** Disposition batches + approve/reject, hold items list/release, retention impact preview, audit query with actor/action/time filters + export.
16. **Preferences** (`/me/preferences`) and notifications (`/notifications`, mark read).

### 6.2 Risks
| Risk | Impact | Mitigation |
|---|---|---|
| Viewer complexity (PDF vs images, rotation, coordinate systems, large docs) | Schedule (phase 1 L tasks slip) | One normalized geometry contract agreed in week 1. `viewer-core` tested in isolation. Images-only viewer first, pdf.js second. |
| Redaction leaks (original sent to client, UI masking only) | Security / legal | Server-side burn only. Rights checked on the blob endpoints. An e2e test asserts the original is never fetched without `viewOriginal`. |
| Authenticated binary URLs with bearer tokens | Blocks viewer | BFF cookie session or signed URLs (decide Q1 early). |
| Contract churn between parallel agents | Rework | Generated client + MSW mocks + CI drift check. The UI starts on mocks from the spec drafts. |
| ACL-aware UI inconsistency (UI shows actions the API denies) | UX, trust | `_rights` on resources. Hide vs disable rules in one helper. |
| Review workbench ergonomics decide pipeline ROI | Low adoption | Early usability test with 2–3 real indexers on mocked data in phase 3. Measure seconds per item. |
| Accessibility of canvas-based viewer and drag interactions | Non-compliance with AA | OCR text view, annotation list, keyboard alternatives for every drag. Manual SR passes per phase. |
| Large folders and search result sets | Performance | Virtualization, cursor paging, server-side sort. Perf budgets in CI. |
| i18n/RTL retrofitting | Cost | Externalize strings and use logical CSS from day one. |

### 6.3 Open questions for the user
- **Q1** Auth: may the NestJS API act as a BFF (cookie session), or must the SPA hold OIDC tokens? Which IdP (Entra ID, Keycloak, other)?
- **Q2** Browser support: evergreen only (last 2 Chrome/Edge/Firefox/Safari)? Any locked-down IE-mode or old Edge environments?
- **Q3** UI languages at launch, and any RTL language (for example Arabic)? Which date and number locales?
- **Q4** Branding: keep the handoff look (Plex, ink, zone colors) as the product brand, or is there a corporate brand to apply?
- **Q5** Is dark mode or a high-contrast theme required in the first release?
- **Q6** Which file types must render in the viewer (PDF, TIFF, JPEG/PNG, Office, email .msg/.eml, CAD)? Is a server-side Office→PDF rendition acceptable?
- **Q7** Redaction: does applying redactions need an approval step (workflow), and must redacted renditions be released to the public portal?
- **Q8** Mobile: native app (Expo) or a PWA of the web client's task inbox? Is mobile capture in scope for the first mobile release?
- **Q9** Workflow definitions: authored as code/config by developers, or does the admin console need a visual workflow designer (large extra scope)?
- **Q10** Task completion: is an undo grace period acceptable, or must outcomes be final immediately?
- **Q11** Desktop client: can we formally drop it in favor of the web client (the README allows this)?
- **Q12** Expected scale: users, documents per folder, peak upload batch size. This drives the virtualization and upload limits.
