"""Sidecar request/response models (D-26, T1.27).

The TypeScript side is `packages/contracts/src/content/imaging.ts` (Zod). The committed JSON Schemas in
`schemas/` are the shared contract: `schema_drift.py` fails when these models drift from them, and the
contracts test (`imaging.test.ts`) fails when the Zod shapes drift from them.
"""

from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

# Keys are opaque to the sidecar (tenant-agnostic, D-34), but must look like S3 keys under a
# tenant prefix so a buggy caller cannot point it at arbitrary objects.
ObjectKey = Annotated[str, Field(min_length=1, max_length=1024, pattern=r"^([a-z0-9][a-z0-9._/-]*/)?tenants/[0-9a-f-]{36}/[^\s]+$")]
#: A tenant root, `[<volume prefix>/]tenants/<uuid>`: outputs are written content-addressed below it.
TenantPrefix = Annotated[str, Field(min_length=1, max_length=1024, pattern=r"^([a-z0-9][a-z0-9._/-]*/)?tenants/[0-9a-f-]{36}$")]
BucketName = Annotated[str, Field(min_length=3, max_length=63, pattern=r"^[a-z0-9][a-z0-9.-]+[a-z0-9]$")]
Sha256 = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class ObjectRef(_Model):
    bucket: BucketName
    key: ObjectKey


class OutputPrefix(_Model):
    bucket: BucketName
    #: Outputs go to `<keyPrefix>/sha256/ab/cd/<sha256>` (same layout as @dms/storage TenantKeys.blob).
    keyPrefix: TenantPrefix


class EngineInfo(_Model):
    name: str
    version: str


class InspectRequest(_Model):
    source: ObjectRef


class InspectedPage(_Model):
    pageNo: Annotated[int, Field(ge=1)]
    widthPt: Annotated[float, Field(gt=0)]
    heightPt: Annotated[float, Field(gt=0)]


class InspectResponse(_Model):
    format: Literal["pdf", "tiff", "jpeg", "png"]
    pageCount: Annotated[int, Field(ge=0)]
    pages: list[InspectedPage]
    engine: EngineInfo


class RenderRequest(_Model):
    """Render pages of a PDF/TIFF/JPEG/PNG to WebP at a fixed preset."""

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
    sha256: Sha256


class RenderResponse(_Model):
    pageCount: Annotated[int, Field(ge=0)]
    pages: list[RenderedPage]
    engine: EngineInfo


class ToPdfRequest(_Model):
    """Images (JPEG, PNG, multi-page TIFF) to one PDF. JPEG is embedded as-is (no re-encoding)."""

    source: ObjectRef
    output: OutputPrefix


class ToPdfResponse(_Model):
    key: ObjectKey
    sha256: Sha256
    bytes: Annotated[int, Field(ge=0)]
    pageCount: Annotated[int, Field(ge=1)]
    engine: EngineInfo


class TextLayerRequest(_Model):
    """The embedded text layer of pages (PDF): words with boxes normalised to the displayed page."""

    source: ObjectRef
    #: 1-based page numbers; omitted = all pages (bounded by settings).
    pages: list[Annotated[int, Field(ge=1)]] | None = Field(default=None, max_length=5000)


Unit = Annotated[float, Field(ge=0, le=1)]


class TextWord(_Model):
    """A word; `x`/`y` is its top-left corner and `w`/`h` its size, as fractions of the displayed page
    (origin top-left, page rotation applied)."""

    t: Annotated[str, Field(min_length=1)]
    x: Unit
    y: Unit
    w: Unit
    h: Unit


class TextLayerPage(_Model):
    pageNo: Annotated[int, Field(ge=1)]
    #: False for raster pages and PDF pages without embedded text (candidates for OCR).
    hasTextLayer: bool
    #: `words[].t` joined in order: " " within a line, "\n" where a new line starts.
    text: str
    words: list[TextWord]
    #: True when the page hit the word or character cap.
    truncated: bool


class TextLayerResponse(_Model):
    format: Literal["pdf", "tiff", "jpeg", "png"]
    pageCount: Annotated[int, Field(ge=0)]
    pages: list[TextLayerPage]
    engine: EngineInfo


#: Models with a committed JSON Schema in `schemas/` (file stem -> model).
CONTRACT_MODELS: dict[str, type[BaseModel]] = {
    "inspect-request": InspectRequest,
    "inspect-response": InspectResponse,
    "render-request": RenderRequest,
    "render-response": RenderResponse,
    "to-pdf-request": ToPdfRequest,
    "to-pdf-response": ToPdfResponse,
    "text-layer-request": TextLayerRequest,
    "text-layer-response": TextLayerResponse,
}
