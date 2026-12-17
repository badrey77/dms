# syntax=docker/dockerfile:1
# DMS imaging sidecar (D-26). Runs as non-root on a read-only root filesystem: the only writable
# path it needs is $TMPDIR (/tmp), mounted as tmpfs by compose.

ARG PYTHON_IMAGE=python:3.12-slim-bookworm

FROM ${PYTHON_IMAGE} AS build
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /src
COPY pyproject.toml ./
COPY src ./src
# Non-editable install; pip byte-compiles into the venv so nothing is written at runtime.
RUN python -m venv /opt/venv && /opt/venv/bin/pip install . && /opt/venv/bin/dms-imaging-schema-check

FROM ${PYTHON_IMAGE}
ENV PATH=/opt/venv/bin:$PATH \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TMPDIR=/tmp \
    OMP_THREAD_LIMIT=1 \
    HOME=/tmp \
    XDG_CACHE_HOME=/tmp \
    WEB_CONCURRENCY=2
# OCR toolchain (T8.20/T8.24). Debian's tesseract-ocr-<lang> packages ship the tessdata_fast LSTM models:
# eng ~4 MB, osd ~10 MB, ara ~1.4 MB, fas ~1.2 MB, urd ~1.1 MB, fra ~1 MB (about 20 MB with the engine's shared libraries
# on top). tessdata_best (ara ~1.4 MB, eng ~15 MB) is a drop-in: mount it and set TESSDATA_PREFIX, see README.
# ghostscript/qpdf/unpaper are ocrmypdf's helpers (searchable PDF output, cleaning).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tesseract-ocr tesseract-ocr-osd tesseract-ocr-eng tesseract-ocr-ara tesseract-ocr-fas tesseract-ocr-urd tesseract-ocr-fra \
      ghostscript qpdf unpaper libraqm0 \
 && rm -rf /var/lib/apt/lists/* \
 && tesseract --list-langs
RUN groupadd --system --gid 10001 imaging \
 && useradd --system --uid 10001 --gid imaging --no-create-home --shell /usr/sbin/nologin imaging
COPY --from=build /opt/venv /opt/venv
USER 10001:10001
EXPOSE 8090
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["python", "-c", "import sys, urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8090/healthz', timeout=2).status == 200 else 1)"]
# WEB_CONCURRENCY sets the uvicorn worker count (CPU-bound work: one per core).
CMD ["uvicorn", "dms_imaging.app:app", "--host", "0.0.0.0", "--port", "8090", "--no-server-header", "--timeout-graceful-shutdown", "20"]
