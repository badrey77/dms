"""Rendering engine (T1.27): pypdfium2 for PDF pages, pyvips for raster images and WebP encoding.

Caps (PIPE §1.2): source bytes, document pages, decoded image pixels (decompression bombs are rejected from
the header, before decoding) and output pixels (large pages are rendered at a reduced scale instead).
"""

from __future__ import annotations

import hashlib
import io
import math
import re
from dataclasses import dataclass
from typing import Iterator, Literal

import pypdfium2 as pdfium
import pyvips

from .settings import Settings

Format = Literal["pdf", "tiff", "jpeg", "png"]
Preset = Literal["thumb", "view", "zoom"]

#: Same values as `PAGE_PRESETS` in @dms/contracts.
THUMB_MAX_EDGE_PX = 256
PRESET_DPI = {"view": 150, "zoom": 300}
WEBP_QUALITY = 82


class UnsupportedType(Exception):
    pass


class CorruptFile(Exception):
    pass


class LimitExceeded(Exception):
    pass


def engine_version() -> str:
    return f"pdfium-{pdfium.PDFIUM_INFO.version};pypdfium2-{pdfium.PYPDFIUM_INFO.version};vips-{pyvips.version(0)}.{pyvips.version(1)}"


def sniff(head: bytes) -> Format:
    if head.startswith(b"%PDF-"):
        return "pdf"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if head.startswith(b"\xff\xd8\xff"):
        return "jpeg"
    if head.startswith(b"II*\x00") or head.startswith(b"MM\x00*"):
        return "tiff"
    raise UnsupportedType("not a PDF, TIFF, JPEG or PNG")


@dataclass(frozen=True)
class PageSize:
    width_pt: float
    height_pt: float


@dataclass(frozen=True)
class Rendered:
    data: bytes
    width: int
    height: int


class Document:
    """An opened source. Use as a context manager (closes pdfium handles before the temp file is removed)."""

    def __init__(self, path: str, settings: Settings) -> None:
        self.path = path
        self.settings = settings
        with open(path, "rb") as f:
            self.format: Format = sniff(f.read(16))
        self._pdf: pdfium.PdfDocument | None = None
        self._pages: list[PageSize] = []
        try:
            if self.format == "pdf":
                self._open_pdf()
            else:
                self._open_image()
        except (UnsupportedType, LimitExceeded, CorruptFile):
            self.close()
            raise
        except Exception as e:  # noqa: BLE001 - parser errors of untrusted input
            self.close()
            raise CorruptFile(str(e)) from e
        if len(self._pages) > settings.max_document_pages:
            self.close()
            raise LimitExceeded(f"{len(self._pages)} pages, at most {settings.max_document_pages}")

    def __enter__(self) -> "Document":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def close(self) -> None:
        if self._pdf is not None:
            self._pdf.close()
            self._pdf = None

    # ---- opening ----

    def _open_pdf(self) -> None:
        try:
            self._pdf = pdfium.PdfDocument(self.path)
        except pdfium.PdfiumError as e:
            raise CorruptFile(f"unreadable PDF: {e}") from e
        n = len(self._pdf)
        if n > self.settings.max_document_pages:
            raise LimitExceeded(f"{n} pages, at most {self.settings.max_document_pages}")
        for i in range(n):
            page = self._pdf[i]
            try:
                # Already the displayed size: pdfium applies /Rotate (render() does too).
                w, h = page.get_size()
            finally:
                page.close()
            if w <= 0 or h <= 0:
                raise CorruptFile(f"page {i + 1} has no size")
            self._pages.append(PageSize(float(w), float(h)))

    def _image_page(self, index: int, access: str = "sequential") -> pyvips.Image:
        opts = {"access": access, "fail_on": "error"}
        if self.format == "tiff":
            opts["page"] = index
        return pyvips.Image.new_from_file(self.path, **opts)

    def _open_image(self) -> None:
        first = self._image_page(0)
        n = 1
        if self.format == "tiff" and "n-pages" in first.get_fields():
            n = int(first.get("n-pages"))
        if n > self.settings.max_document_pages:
            raise LimitExceeded(f"{n} pages, at most {self.settings.max_document_pages}")
        for i in range(n):
            img = first if i == 0 else self._image_page(i)
            # Header only: nothing is decoded yet, so a decompression bomb stops here.
            if img.width * img.height > self.settings.max_image_pixels:
                raise LimitExceeded(f"page {i + 1} is {img.width}x{img.height} px, above the pixel cap")
            dpi = _image_dpi(img)
            w, h = img.width, img.height
            if self.format == "jpeg" and _orientation(img) in (5, 6, 7, 8):
                w, h = h, w
            self._pages.append(PageSize(w * 72.0 / dpi, h * 72.0 / dpi))

    # ---- queries ----

    @property
    def page_count(self) -> int:
        return len(self._pages)

    def page_size(self, page_no: int) -> PageSize:
        return self._pages[page_no - 1]

    # ---- rendering ----

    def render(self, page_no: int, preset: Preset) -> Rendered:
        if not 1 <= page_no <= self.page_count:
            raise LimitExceeded(f"page {page_no} out of range 1..{self.page_count}")
        img = self._render_pdf(page_no, preset) if self.format == "pdf" else self._render_image(page_no, preset)
        img = _to_srgb_uchar(img)
        data = img.webpsave_buffer(Q=WEBP_QUALITY, strip=True, effort=4)
        return Rendered(data=data, width=img.width, height=img.height)

    def _target_scale(self, size: PageSize, preset: Preset) -> float:
        if preset == "thumb":
            scale = THUMB_MAX_EDGE_PX / max(size.width_pt, size.height_pt)
        else:
            scale = PRESET_DPI[preset] / 72.0
        # Output cap: big pages are rendered smaller rather than refused.
        pixels = size.width_pt * scale * size.height_pt * scale
        if pixels > self.settings.max_render_pixels:
            scale *= math.sqrt(self.settings.max_render_pixels / pixels)
        return scale

    def _render_pdf(self, page_no: int, preset: Preset) -> pyvips.Image:
        assert self._pdf is not None
        scale = self._target_scale(self.page_size(page_no), preset)
        page = self._pdf[page_no - 1]
        try:
            bitmap = page.render(scale=scale, rev_byteorder=True, may_draw_forms=True)
            try:
                return _vips_from_bitmap(bitmap)
            finally:
                bitmap.close()
        finally:
            page.close()

    def _render_image(self, page_no: int, preset: Preset) -> pyvips.Image:
        size = self.page_size(page_no)
        scale = self._target_scale(size, preset)
        target_w = max(1, round(size.width_pt * scale))
        target_h = max(1, round(size.height_pt * scale))
        option = f"[page={page_no - 1}]" if self.format == "tiff" else ""
        # thumbnail(): shrink-on-load, EXIF auto-rotation, never upscales with size=down.
        return pyvips.Image.thumbnail(self.path + option, target_w, height=target_h, size="down")

    # ---- images to PDF ----

    def to_pdf(self) -> bytes:
        if self.format == "pdf":
            raise UnsupportedType("source is already a PDF")
        pdf = pdfium.PdfDocument.new()
        try:
            for page_no in range(1, self.page_count + 1):
                size = self.page_size(page_no)
                page = pdf.new_page(size.width_pt, size.height_pt)
                image = pdfium.PdfImage.new(pdf)
                if self.format == "jpeg" and _orientation(self._image_page(0)) in (None, 1):
                    with open(self.path, "rb") as f:
                        image.load_jpeg(io.BytesIO(f.read()), inline=False)
                else:
                    pil = _pil_from_vips(_to_srgb_uchar(self._decode_upright(page_no)))
                    bitmap = pdfium.PdfBitmap.from_pil(pil)
                    image.set_bitmap(bitmap)
                    bitmap.close()
                image.set_matrix(pdfium.PdfMatrix().scale(size.width_pt, size.height_pt))
                page.insert_obj(image)
                page.gen_content()
                page.close()
            out = io.BytesIO()
            pdf.save(out)
            return _fixed_creation_date(out.getvalue())
        finally:
            pdf.close()

    def _decode_upright(self, page_no: int) -> pyvips.Image:
        img = self._image_page(page_no - 1, access="sequential")
        return img.autorot() if self.format == "jpeg" else img


_CREATION_DATE = re.compile(rb"/CreationDate\(D:\d{14}[^)]*\)")
_FILE_ID = re.compile(rb"/ID\s*\[\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\]")


def _fixed_creation_date(pdf: bytes) -> bytes:
    """pdfium stamps the current time and a random file /ID; pin both (same byte lengths, so xref offsets stay
    valid) so re-runs produce the same bytes and therefore the same content-addressed key. The /ID becomes a
    digest of the rest of the file."""

    def pin(m: re.Match[bytes]) -> bytes:
        fixed = b"/CreationDate(D:20000101000000Z"
        return fixed + b" " * (len(m.group(0)) - len(fixed) - 1) + b")"

    pdf = _CREATION_DATE.sub(pin, pdf)
    digest = hashlib.md5(_FILE_ID.sub(b"/ID[]", pdf), usedforsecurity=False).hexdigest().upper().encode()

    def pin_id(m: re.Match[bytes]) -> bytes:
        out = m.group(0)
        for g in (1, 2):
            out = out.replace(m.group(g), (digest * 4)[: len(m.group(g))])
        return out

    return _FILE_ID.sub(pin_id, pdf)


def iter_pages(requested: list[int] | None, page_count: int, cap: int) -> Iterator[int]:
    pages = requested if requested is not None else list(range(1, page_count + 1))
    if len(pages) > cap:
        raise LimitExceeded(f"at most {cap} pages per request")
    for p in pages:
        if p > page_count:
            raise LimitExceeded(f"page {p} out of range 1..{page_count}")
        yield p


def _image_dpi(img: pyvips.Image) -> float:
    # vips resolution is pixels per millimetre; unknown resolutions come back as 1.0 (or 2.835 = 72 dpi).
    try:
        dpi = float(img.get("xres")) * 25.4
    except Exception:  # noqa: BLE001
        return 72.0
    return dpi if 50 <= dpi <= 2400 else 72.0


def _orientation(img: pyvips.Image) -> int | None:
    if "orientation" in img.get_fields():
        try:
            return int(img.get("orientation"))
        except Exception:  # noqa: BLE001
            return None
    return None


def _vips_from_bitmap(bitmap: pdfium.PdfBitmap) -> pyvips.Image:
    w, h, n, stride = bitmap.width, bitmap.height, bitmap.n_channels, bitmap.stride
    raw = memoryview(bitmap.buffer).cast("B")
    row = w * n
    if stride == row:
        data = bytes(raw[: row * h])
    else:
        data = b"".join(bytes(raw[y * stride : y * stride + row]) for y in range(h))
    img = pyvips.Image.new_from_memory(data, w, h, n, "uchar")
    if n == 4:
        img = img[0:3]  # BGRx rendered as RGBx with rev_byteorder; drop the padding channel
    return img


def _to_srgb_uchar(img: pyvips.Image) -> pyvips.Image:
    if img.hasalpha():
        img = img.flatten(background=[255] * (img.bands - 1))
    if img.interpretation not in ("srgb", "b-w"):
        img = img.colourspace("srgb")
    if img.format != "uchar":
        img = img.cast("uchar")
    return img


def _pil_from_vips(img: pyvips.Image):  # type: ignore[no-untyped-def]
    from PIL import Image

    mode = {1: "L", 3: "RGB"}[img.bands]
    return Image.frombytes(mode, (img.width, img.height), img.write_to_memory())
