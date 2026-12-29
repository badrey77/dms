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
Direction = Literal["rtl", "ltr"]


class TextWord(_Model):
    """A word; `x`/`y` is its top-left corner and `w`/`h` its size, as fractions of the displayed page
    (origin top-left, page rotation applied)."""

    t: Annotated[str, Field(min_length=1)]
    x: Unit
    y: Unit
    w: Unit
    h: Unit
    #: Direction of its script; only sent for pages with right-to-left text.
    d: Direction | None = None


class TextLayerPage(_Model):
    pageNo: Annotated[int, Field(ge=1)]
    #: False for raster pages and PDF pages without embedded text (candidates for OCR).
    hasTextLayer: bool
    #: `words[].t` joined in order: " " within a line, "\n" where a new line starts.
    text: str
    words: list[TextWord]
    #: True when the page hit the word or character cap.
    truncated: bool
    #: Dominant direction; only sent for pages with right-to-left text.
    dir: Direction | None = None


class TextLayerResponse(_Model):
    format: Literal["pdf", "tiff", "jpeg", "png"]
    pageCount: Annotated[int, Field(ge=0)]
    pages: list[TextLayerPage]
    engine: EngineInfo


class StoredPdf(_Model):
    key: ObjectKey
    sha256: Sha256
    bytes: Annotated[int, Field(ge=0)]


#: `auto`, or a tesseract language spec (`eng`, `ara`, `ara+eng`, `fas+eng`): 3-letter codes joined with `+`.
LanguageSpec = Annotated[str, Field(min_length=3, max_length=40, pattern=r"^(auto|[a-z]{3}(_[a-z]+)?(\+[a-z]{3}(_[a-z]+)?)*)$")]


class CleanupRequest(_Model):
    """Deskew + despeckle (+ optional OSD rotation) of a raster source or an image-only PDF; one cleaned PDF out.

    Page geometry is preserved (same page sizes). Deskew rotates the content inside the page canvas; OSD
    rotation is applied to the page content only when `rotate` is true (the page then changes orientation)."""

    source: ObjectRef
    deskew: bool = True
    despeckle: bool = True
    rotate: bool = False
    output: OutputPrefix


class CleanedPage(_Model):
    pageNo: Annotated[int, Field(ge=1)]
    #: Degrees the content was rotated counter-clockwise to straighten it (0 = untouched).
    deskewDeg: float
    #: Degrees clockwise the page content was rotated for orientation (0, 90, 180, 270); 0 unless `rotate`.
    rotatedDeg: Annotated[int, Field(ge=0, le=270)]
    despeckled: bool


class CleanupResponse(_Model):
    key: ObjectKey
    sha256: Sha256
    bytes: Annotated[int, Field(ge=0)]
    pageCount: Annotated[int, Field(ge=1)]
    pages: list[CleanedPage]
    engine: EngineInfo


class OcrRequest(_Model):
    """OCR of pages of a PDF/TIFF/JPEG/PNG: words with boxes, per-word confidence and direction, in logical order.

    `languages`: a tesseract spec (`eng`, `ara`, `ara+eng`) or `auto` (OSD script detection per page: Arabic
    script -> `ara+eng`, anything else -> `defaultLanguage`). `searchablePdf` also returns the source as a
    searchable PDF (ocrmypdf), stored under `output`."""

    source: ObjectRef
    pages: list[Annotated[int, Field(ge=1)]] | None = Field(default=None, max_length=5000)
    languages: LanguageSpec = "auto"
    defaultLanguage: LanguageSpec = "eng"
    autoRotate: bool = True
    searchablePdf: bool = False
    output: OutputPrefix | None = None


class OcrWord(_Model):
    """A word in logical order. `c` is the OCR confidence (0..1), `d` the direction of its script."""

    t: Annotated[str, Field(min_length=1)]
    x: Unit
    y: Unit
    w: Unit
    h: Unit
    c: Unit
    d: Direction


class OcrPage(_Model):
    pageNo: Annotated[int, Field(ge=1)]
    #: Words joined in logical order: " " inside a line, "\n" between lines (top to bottom).
    text: str
    words: list[OcrWord]
    #: Mean word confidence (0..1); null when the page has no words.
    confidence: Annotated[float, Field(ge=0, le=1)] | None
    #: The dominant direction of the page text.
    dir: Direction
    #: Tesseract language spec actually used for the page.
    language: str
    #: Script reported by OSD (`Latin`, `Arabic`, ...), null when it could not be detected.
    script: str | None
    #: Degrees clockwise the scan was rotated for recognition (boxes are mapped back to the source frame).
    rotation: Annotated[int, Field(ge=0, le=270)]
    lines: Annotated[int, Field(ge=0)]
    truncated: bool


class OcrResponse(_Model):
    format: Literal["pdf", "tiff", "jpeg", "png"]
    pageCount: Annotated[int, Field(ge=0)]
    pages: list[OcrPage]
    searchablePdf: StoredPdf | None
    engine: EngineInfo


class RedactBox(_Model):
    """A rectangle to burn: fractions (0..1) of the displayed page, origin top-left, like the text layer and the page images."""

    page: Annotated[int, Field(ge=1)]
    x: Unit
    y: Unit
    w: Unit
    h: Unit


class RedactRequest(_Model):
    """Redaction burn-in (T11.20): every page of `source` is rasterized (grayscale, OCR dpi), the `boxes` are painted
    solid black, the text layer is dropped (the output is an image-only PDF without Info, XMP, annotations or attachments)
    and the burned raster is OCR'd again, so the text projection of the redacted copy never contains the redacted words.
    `languages` / `defaultLanguage` follow the `/ocr` rules."""

    source: ObjectRef
    boxes: list[RedactBox] = Field(max_length=5000)
    languages: LanguageSpec = "auto"
    defaultLanguage: LanguageSpec = "eng"
    autoRotate: bool = True
    output: OutputPrefix


class RedactResponse(_Model):
    key: ObjectKey
    sha256: Sha256
    bytes: Annotated[int, Field(ge=0)]
    pageCount: Annotated[int, Field(ge=1)]
    #: Boxes burned per page (every page is listed, also those without a box).
    burned: list[Annotated[int, Field(ge=0)]]
    #: OCR of the burned pages (the text of the redacted copy), same shape as `/ocr`.
    pages: list[OcrPage]
    engine: EngineInfo


class BarcodesRequest(_Model):
    """Decode every 1D/2D barcode of the requested pages (T10.21: separator sheets, classification and extraction hints)."""

    source: ObjectRef
    #: 1-based page numbers; omitted = all pages (bounded by settings).
    pages: list[Annotated[int, Field(ge=1)]] | None = Field(default=None, max_length=5000)


class DecodedBarcode(_Model):
    text: str
    #: Symbology as zxing names it (`Code128`, `QRCode`, `EAN13`, ...).
    format: str


class BarcodePage(_Model):
    pageNo: Annotated[int, Field(ge=1)]
    barcodes: list[DecodedBarcode]


class BarcodesResponse(_Model):
    format: Literal["pdf", "tiff", "jpeg", "png"]
    pageCount: Annotated[int, Field(ge=0)]
    pages: list[BarcodePage]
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
    "cleanup-request": CleanupRequest,
    "cleanup-response": CleanupResponse,
    "ocr-request": OcrRequest,
    "ocr-response": OcrResponse,
    "redact-request": RedactRequest,
    "redact-response": RedactResponse,
    "barcodes-request": BarcodesRequest,
    "barcodes-response": BarcodesResponse,
}
