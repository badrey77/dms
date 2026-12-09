# Handoff: Document Management System (DMS) Architecture

Target repo: `https://github.com/badrey77/dms`. The repo was not connected during design, so nothing below is mapped to existing code yet. Check the repo first and adjust module names to fit it.

## Overview
This package describes the reference architecture for a new Document Management System. The system captures paper and electronic documents, indexes them with metadata and full-text search, routes them through workflows, and enforces security and retention policies from creation to disposal.

The whiteboard and deck are the **source of truth for scope**. This README turns them into an implementation spec: modules, data model, API surface, and a suggested build order.

## About the Design Files
The files in this bundle are **design references created in HTML**. They are architecture diagrams and a presentation, not production code. Use them to understand what the system must contain. Implement it in the repo's existing stack. If the repo has no stack yet, a reasonable default is TypeScript (Node/NestJS or similar) for the API, PostgreSQL for metadata, S3-compatible object storage for files, OpenSearch/Elasticsearch (or Postgres full-text to start) for search, and React for the web client.

## Fidelity
**Low-fidelity for UI.** The files define system structure and scope, not screens. No application UI has been designed yet. If the whiteboard is reproduced in docs (for example in the README or a wiki), it can be recreated at high fidelity using the tokens at the end of this file.

## System Modules
The numbers match the zones on the whiteboard.

### 01 · Capture
Entry points that bring documents into the system. Every entry point produces an **ingest job** and hands it to Processing.
- **Scanners & MFPs**: batch paper scanning. Accept multi-page TIFF/PDF uploads from a scan station or a watched folder.
- **Email import**: a mailbox poller (IMAP/Graph) that stores the message body and its attachments as linked documents.
- **Electronic forms**: web form submissions saved as documents (rendered PDF + field data as metadata).
- **Office / desktop add-ins**: "Save to DMS" from Word and Outlook. Can be deferred; covered by the API.
- **Mobile capture**: photo to document, with edge crop on the client.
- **Bulk import / API**: migrations and file drops (`POST /ingest`, CSV manifest for metadata).

### 02 · Processing (async pipeline, queue-driven)
Stages run in this order. Each stage is idempotent and records its status on the ingest job.
1. **Image cleanup**: deskew, despeckle, blank-page removal.
2. **OCR**: images become searchable text (e.g. Tesseract or a cloud OCR). Store text per page.
3. **Classification**: detect the document type and pick a metadata template (rules first, ML later).
4. **Data extraction**: zones, barcodes, regex patterns → template fields.
5. **Validation & QC**: lookups against line-of-business data. Low-confidence results go to a **human review queue**.

Goal: every document arrives filed and indexed, with no manual typing.

### 03 · Core platform (repository server, the single source of truth)
- **Folders & documents**: hierarchical folder tree, pages, electronic files, version history, check-in / check-out (locking).
- **Metadata & templates**: typed fields per document type (for example invoice no., vendor, date), tags, links between documents.
- **Search**: full-text, field and fuzzy search, saved searches.
- **Annotations**: highlights, stamps, sticky notes, redaction. Redaction must be burned into a derived copy; never alter the original.
- **Workflow engine**: routing, approvals, tasks, rules, SLAs and escalations.
- **Records management**: retention schedules, legal holds, disposition.
- **Security & audit**: role-based access, entry-level rights (per folder/document), audit trail, encryption at rest and in transit.

### 04 · Storage
- **SQL database**: metadata, structure, permissions, audit log.
- **Volumes**: page images, OCR text, original files, on disk or in cloud object storage. Content is addressed by hash.
- **Search index**: full-text index, updated whenever a document changes (via an outbox/event).

### 05 · Access
- Web client (browse, search, review). Build this first.
- Desktop client (power users, admins). Optional; the web client may cover it.
- Mobile app (approve tasks on the go).
- Public portal (read-only records for citizens or customers).
- Admin console (users, templates, volumes, retention).
- REST API / SDK (custom apps, automation). All clients use this same API.

### 06 · Integrations (two-way, through the API and workflow connectors)
Identity / SSO (Active Directory, SAML, OIDC) · ERP (invoices, POs, vendor data) · CRM (customer files, contracts) · Office suite (email, chat, co-authoring) · E-signature (signing inside workflows) · Line-of-business databases (lookups to fill metadata).

## Document Lifecycle (state machine)
`Captured → Indexed → Stored → In workflow → Active → Retention period → Disposed`

Steps: 01 Capture (scan, import, submit) → 02 Index (OCR, classify, extract) → 03 Store (file, version, secure) → 04 Route (review, approve, sign) → 05 Retrieve (search, share, report) → 06 Retain → Dispose (per retention schedule).

- A **legal hold** blocks disposition, whatever the retention schedule says.
- Disposition is logged, and needs approval if the schedule requires it.

## Suggested Data Model (minimum)
- `folder` (id, parent_id, name, path, acl_id)
- `document` (id, folder_id, template_id, name, status, current_version_id, created_by, created_at, retention_schedule_id, legal_hold bool)
- `document_version` (id, document_id, version_no, checked_in_by, created_at, comment)
- `page` (id, version_id, page_no, image_blob_key, text_blob_key)
- `file_blob` (key, sha256, size, mime, volume_id)
- `template` (id, name, doc_type) / `template_field` (id, template_id, name, type, required, validation)
- `field_value` (document_id, field_id, value)
- `tag`, `document_tag`, `document_link` (from_id, to_id, type)
- `annotation` (id, page_id, type, geometry, payload, author)
- `workflow_def`, `workflow_instance`, `task` (assignee, due_at, status, outcome)
- `retention_schedule` (id, trigger_event, period, action), `legal_hold` (id, scope, reason)
- `role`, `user`, `acl_entry` (principal, resource, rights bitmask)
- `audit_event` (id, actor, action, resource, at, details). Append-only.
- `ingest_job` (id, source, status, stage, errors)

## API Surface (REST, sketch)
- `POST /ingest`, `GET /ingest/{id}`
- `GET/POST /folders`, `GET /folders/{id}/children`
- `GET/POST /documents`, `GET /documents/{id}`, `POST /documents/{id}/checkout`, `POST /documents/{id}/checkin`, `GET /documents/{id}/versions`
- `GET /documents/{id}/pages/{n}` (image), `/text`
- `PUT /documents/{id}/metadata`
- `GET /search?q=&fields=&folder=`, `POST /saved-searches`
- `POST /documents/{id}/annotations`
- `POST /workflows/{def}/start`, `GET /tasks?assignee=me`, `POST /tasks/{id}/complete`
- `POST /legal-holds`, `GET /retention/due`
- `GET /audit?resource=`
- Admin: `/templates`, `/users`, `/roles`, `/volumes`, `/retention-schedules`

## Suggested Build Order
1. **Foundation**: auth (OIDC), users/roles/ACLs, audit log, folders, documents, versions, blob storage, web client browse + viewer.
2. **Metadata & search**: templates, field values, full-text index, search UI.
3. **Capture & processing**: upload/bulk import, OCR pipeline, review queue. Email import next.
4. **Workflow**: definitions, tasks, approvals, notifications, SLAs.
5. **Records**: retention schedules, legal holds, disposition job.
6. **Access & integrations**: public portal, mobile, e-signature, ERP/CRM connectors, Office add-ins.

## Non-functional Requirements
- Every read and write of a document is checked against its ACL and written to the audit log.
- Encryption at rest (storage + DB) and TLS everywhere.
- Original files are immutable. Edits create new versions; derived renditions (redacted, thumbnails) are kept separately.
- The processing pipeline retries safely (idempotent stages) and can be observed (job status, errors).

## Design Tokens (for reproducing the whiteboard/deck visuals)
- Colors: ink `#1d2430`, body text `#3a4352`, muted `#596274`, board `#f8f7f3`, dot grid `#d6d3cb`, capture `#2b59c3`, processing `#6b4fbb`, storage `#8a6a2f`, access `#2f8a5b`, integrations `#d9822b` (text variant `#a35f17`), core tint `#f3f5fb`, workflow tint `#fff8ec`, sticky `#ffe98a`.
- Type: IBM Plex Sans (400–700) for UI and headings, IBM Plex Mono 500 for labels (uppercase, letter-spacing .08–.12em), Kalam for handwritten annotations.
- Cards: white, 2px ink border (3px in the deck), radius 10px (14px in the deck), hard shadow `3px 3px 0 #1d2430` (5px in the deck).
- Zones: 2px dashed border in the zone color, radius 16px, 4–6% zone-color tint, solid label pill at the top-left.

## Files
- `DMS Architecture Whiteboard.dc.html`: the full architecture whiteboard (2000px canvas).
- `DMS Architecture Deck.dc.html`: the same content as an 8-slide deck (1920×1080).
- `support.js`, `deck-stage.js`: runtime needed to open the HTML files in a browser.
