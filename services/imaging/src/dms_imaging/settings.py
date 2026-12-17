"""Runtime limits (PIPE §1.2: caps on size, pages, pixels and time). Read from the environment."""

from __future__ import annotations

import os
from dataclasses import dataclass


def _int(env: dict[str, str], name: str, default: int) -> int:
    raw = env.get(name)
    if raw is None or raw == "":
        return default
    value = int(raw)
    if value <= 0:
        raise ValueError(f"{name} must be positive, got {value}")
    return value


@dataclass(frozen=True)
class Settings:
    #: Max HTTP request body; requests carry object keys, never file bytes.
    max_body_bytes: int = 64 * 1024
    #: Max pages a single /render call may ask for.
    max_pages_per_request: int = 50
    #: Max pages of a source document.
    max_document_pages: int = 5000
    #: Decompression-bomb guard (also applied to PIL.Image.MAX_IMAGE_PIXELS once Pillow is used).
    max_image_pixels: int = 178_956_970
    #: Output cap: pages whose render would exceed it are rendered at a reduced scale.
    max_render_pixels: int = 40_000_000
    #: Max size of a source object read from S3.
    max_source_bytes: int = 1024 * 1024 * 1024
    #: Per-request processing budget.
    request_timeout_seconds: int = 60
    #: Max pages a single /text-layer call may ask for (text is cheap; the caller batches larger documents).
    max_text_pages_per_request: int = 200
    #: Text layer caps per page: words and characters beyond them are dropped (`truncated: true`).
    max_words_per_page: int = 10_000
    max_text_chars_per_page: int = 100_000
    #: OCR / cleanup (T8.20): pages per call, budget per call, raster DPI and per-tesseract-run timeout.
    max_ocr_pages_per_request: int = 20
    ocr_timeout_seconds: int = 300
    #: Pages /cleanup takes in one call (one cleaned PDF out); larger documents skip cleanup in the pipeline.
    max_cleanup_pages: int = 100
    ocr_dpi: int = 300
    tesseract_timeout_seconds: int = 120

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> "Settings":
        e = dict(os.environ if env is None else env)
        return cls(
            max_body_bytes=_int(e, "IMAGING_MAX_BODY_BYTES", cls.max_body_bytes),
            max_pages_per_request=_int(e, "IMAGING_MAX_PAGES_PER_REQUEST", cls.max_pages_per_request),
            max_document_pages=_int(e, "IMAGING_MAX_DOCUMENT_PAGES", cls.max_document_pages),
            max_image_pixels=_int(e, "IMAGING_MAX_IMAGE_PIXELS", cls.max_image_pixels),
            max_render_pixels=_int(e, "IMAGING_MAX_RENDER_PIXELS", cls.max_render_pixels),
            max_source_bytes=_int(e, "IMAGING_MAX_SOURCE_BYTES", cls.max_source_bytes),
            request_timeout_seconds=_int(e, "IMAGING_REQUEST_TIMEOUT_SECONDS", cls.request_timeout_seconds),
            max_text_pages_per_request=_int(e, "IMAGING_MAX_TEXT_PAGES_PER_REQUEST", cls.max_text_pages_per_request),
            max_words_per_page=_int(e, "IMAGING_MAX_WORDS_PER_PAGE", cls.max_words_per_page),
            max_text_chars_per_page=_int(e, "IMAGING_MAX_TEXT_CHARS_PER_PAGE", cls.max_text_chars_per_page),
            max_ocr_pages_per_request=_int(e, "IMAGING_MAX_OCR_PAGES_PER_REQUEST", cls.max_ocr_pages_per_request),
            max_cleanup_pages=_int(e, "IMAGING_MAX_CLEANUP_PAGES", cls.max_cleanup_pages),
            ocr_timeout_seconds=_int(e, "IMAGING_OCR_TIMEOUT_SECONDS", cls.ocr_timeout_seconds),
            ocr_dpi=_int(e, "IMAGING_OCR_DPI", cls.ocr_dpi),
            tesseract_timeout_seconds=_int(e, "IMAGING_TESSERACT_TIMEOUT_SECONDS", cls.tesseract_timeout_seconds),
        )
