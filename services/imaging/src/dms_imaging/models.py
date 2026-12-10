"""Sidecar request/response models.

D-26: these will be GENERATED from JSON Schema exported by `@dms/contracts` (Phase 1, T1.27).
Until then they are hand-written, and `schemas/*.schema.json` is the committed contract that
`schema_drift.py` checks them against (CI fails on drift in either direction).
"""

from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

# Keys are opaque to the sidecar (tenant-agnostic, D-34), but must look like S3 keys under a
# tenant prefix so a buggy caller cannot point it at arbitrary objects.
ObjectKey = Annotated[str, Field(min_length=1, max_length=1024, pattern=r"^([a-z0-9][a-z0-9._/-]*/)?tenants/[0-9a-f-]{36}/[^\s]+$")]
BucketName = Annotated[str, Field(min_length=3, max_length=63, pattern=r"^[a-z0-9][a-z0-9.-]+[a-z0-9]$")]


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class ObjectRef(_Model):
    bucket: BucketName
    key: ObjectKey


class OutputPrefix(_Model):
    bucket: BucketName
    keyPrefix: ObjectKey


class RenderRequest(_Model):
    """Render pages of a PDF/TIFF/JPEG/PNG to WebP at a fixed preset (T1.27)."""

    source: ObjectRef
    #: 1-based page numbers; omitted = all pages (bounded by settings).
    pages: list[Annotated[int, Field(ge=1)]] | None = Field(default=None, max_length=5000)
    preset: Literal["thumb", "view", "zoom"]
    format: Literal["webp"] = "webp"
    output: OutputPrefix


class RenderedPage(_Model):
    pageNo: Annotated[int, Field(ge=1)]
    key: ObjectKey
    widthPx: Annotated[int, Field(ge=1)]
    heightPx: Annotated[int, Field(ge=1)]
    bytes: Annotated[int, Field(ge=0)]
    sha256: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


class EngineInfo(_Model):
    name: str
    version: str


class RenderResponse(_Model):
    pageCount: Annotated[int, Field(ge=0)]
    pages: list[RenderedPage]
    engine: EngineInfo


#: Models with a committed JSON Schema in `schemas/` (file stem -> model).
CONTRACT_MODELS: dict[str, type[BaseModel]] = {
    "render-request": RenderRequest,
    "render-response": RenderResponse,
}
