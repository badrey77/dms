# imaging

Python 3.12 FastAPI sidecar (D-26): render, text layer, later cleanup/OCR/barcodes/redaction.
Stateless HTTP; no database or queue access; tenant-agnostic (it only receives S3 object keys,
which must sit under `tenants/<uuid>/`).

| Endpoint | Status |
|---|---|
| `GET /healthz` | `{"status":"ok","service":"imaging","version":...}` |
| `POST /render` | validated `RenderRequest`, then `501 NOT_IMPLEMENTED` until T1.27 |

- **Tracing:** W3C `traceparent` is continued with a new span id and echoed on the response;
  `tracestate` is passed through. Access logs are JSON lines with `traceId`/`spanId`.
- **Caps** (env): `IMAGING_MAX_BODY_BYTES` (64 KiB, 413), `IMAGING_MAX_PAGES_PER_REQUEST` (50),
  `IMAGING_MAX_DOCUMENT_PAGES`, `IMAGING_MAX_IMAGE_PIXELS`, `IMAGING_REQUEST_TIMEOUT_SECONDS`.
- **Errors:** `application/problem+json` with a stable `code`, like the API.
- **Container:** non-root (uid 10001), read-only root FS friendly (`/tmp` tmpfs), port 8090,
  `WEB_CONCURRENCY` uvicorn workers.
- **Schema drift:** `src/dms_imaging/schemas/*.schema.json` is the committed contract.
  `python -m dms_imaging.schema_drift` fails when it differs from the Pydantic models
  (`--write` refreshes it). In Phase 1 the schemas come from `@dms/contracts` and the models are
  generated with `datamodel-code-generator`; the check then guards generated vs committed.

## Develop

```sh
cd services/imaging
python -m venv .venv
.venv/Scripts/python -m pip install -e ".[dev]"     # Linux/macOS: .venv/bin/python
.venv/Scripts/python -m pytest
.venv/Scripts/python -m dms_imaging.schema_drift
.venv/Scripts/uvicorn dms_imaging.app:app --port 8090
```
