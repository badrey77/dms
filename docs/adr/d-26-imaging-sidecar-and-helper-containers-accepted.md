# D-26 Imaging sidecar (Python) and helper containers: accepted

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-26](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - `services/imaging` (FastAPI, stateless HTTP, no DB or queue access) arrives in **B1**, initially with `/render` and `/text-layer` only (pypdfium2, pyvips).
  - `/cleanup`, `/ocr`, `/barcodes` and `/redact` come in B3.
  - ClamAV runs from B1, because `scan` needs it. Gotenberg arrives in B3.
  - Sidecar request and response schemas are JSON Schema exported from `@dms/contracts`, with Pydantic generated from it.
