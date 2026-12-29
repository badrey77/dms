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

from .bidi import Direction, Glyph, base_forms, is_rtl, logical_order, ltr_count, rtl_count, word_direction, word_text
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

    def render_raster(self, page_no: int, dpi: int = 300) -> "pyvips.Image":
        """A page as a grayscale 8-bit raster for OCR/cleanup: PDFs at `dpi` (capped by max_render_pixels), images at
        their native pixels (never upscaled), EXIF-upright."""
        if not 1 <= page_no <= self.page_count:
            raise LimitExceeded(f"page {page_no} out of range 1..{self.page_count}")
        if self.format == "pdf":
            assert self._pdf is not None
            size = self.page_size(page_no)
            scale = dpi / 72.0
            pixels = size.width_pt * scale * size.height_pt * scale
            if pixels > self.settings.max_render_pixels:
                scale *= math.sqrt(self.settings.max_render_pixels / pixels)
            page = self._pdf[page_no - 1]
            try:
                bitmap = page.render(scale=scale, rev_byteorder=True, may_draw_forms=True)
                try:
                    img = _vips_from_bitmap(bitmap)
                finally:
                    bitmap.close()
            finally:
                page.close()
        else:
            img = self._decode_upright(page_no)
            if img.width * img.height > self.settings.max_render_pixels:
                img = img.resize(math.sqrt(self.settings.max_render_pixels / (img.width * img.height)))
        img = _to_srgb_uchar(img)
        return img.colourspace("b-w") if img.bands > 1 else img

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

    # ---- text layer ----

    def text_layer(self, page_no: int, max_words: int, max_chars: int) -> "PageTextLayer":
        """The embedded text of a page as words with boxes normalised to the displayed page (0..1, origin
        top-left, after /Rotate), in pdfium's reading order. Raster sources have no text layer (OCR is a later
        stage) and return an empty result."""
        if not 1 <= page_no <= self.page_count:
            raise LimitExceeded(f"page {page_no} out of range 1..{self.page_count}")
        if self.format != "pdf":
            return PageTextLayer(has_text_layer=False, words=(), text="", truncated=False)
        assert self._pdf is not None
        page = self._pdf[page_no - 1]
        try:
            textpage = page.get_textpage()
            try:
                return _extract_words(page, textpage, max_words, max_chars)
            finally:
                textpage.close()
        except (LimitExceeded, CorruptFile):
            raise
        except pdfium.PdfiumError as e:
            raise CorruptFile(f"page {page_no}: unreadable text layer: {e}") from e
        finally:
            page.close()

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
                    pil = pil_from_vips(_to_srgb_uchar(self._decode_upright(page_no)))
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


_INFO_REF = re.compile(rb"/Info\s+(\d+)\s+0\s+R")


def _blank_info(pdf: bytes) -> bytes:
    """Empty the document Info dictionary pdfium writes (`/CreationDate`, `/Creator(PDFium)`) in place: its keys become
    spaces, so the byte length and the xref offsets stay valid and the trailer's /Info points to an empty dictionary.
    Used by `/redact`, whose output carries no metadata at all."""
    m = _INFO_REF.search(pdf)
    if not m:
        return pdf
    obj = re.search(rb"(?<![0-9])" + m.group(1) + rb"\s+0\s+obj\s*<<(.*?)>>\s*endobj", pdf, re.S)
    if not obj or b"<<" in obj.group(1):
        return pdf
    return pdf[: obj.start(1)] + b" " * (obj.end(1) - obj.start(1)) + pdf[obj.end(1) :]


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


@dataclass(frozen=True)
class Word:
    #: The word's text (never empty, no whitespace).
    t: str
    #: Box on the displayed page, normalised: 0..1, origin top-left.
    x: float
    y: float
    w: float
    h: float
    #: Direction by the first strong character; only set on pages with right-to-left text.
    d: Direction | None = None


@dataclass(frozen=True)
class PageTextLayer:
    has_text_layer: bool
    words: tuple[Word, ...]
    #: The words joined: " " between words of a line, "\n" where a new line starts (so `text` and `words` map
    #: one to one, in order).
    text: str
    #: True when the page hit the word or character cap and the rest was dropped.
    truncated: bool
    #: Dominant direction; only set on pages with right-to-left text.
    dir: Direction | None = None


#: Device size for FPDF_PageToDevice: page coordinates -> displayed page (rotation, crop box), 1e-6 precision.
_DEVICE = 1_000_000
#: Decimals kept in normalised boxes (1e-5 of an A4 page is under 0.01 pt): stable output, small JSON.
_BOX_DECIMALS = 5


def _extract_words(page: "pdfium.PdfPage", textpage: "pdfium.PdfTextPage", max_words: int, max_chars: int) -> PageTextLayer:
    import ctypes

    import pypdfium2.raw as raw

    dx, dy = ctypes.c_int(), ctypes.c_int()

    def to_unit(px: float, py: float) -> tuple[float, float]:
        raw.FPDF_PageToDevice(page, 0, 0, _DEVICE, _DEVICE, 0, px, py, ctypes.byref(dx), ctypes.byref(dy))
        return dx.value / _DEVICE, dy.value / _DEVICE

    n = textpage.count_chars()
    # Lines of words, as pdfium splits them; a word is its characters and their union box (l, b, r, t in page space).
    lines: list[list[tuple[list[tuple[str, tuple[float, float, float, float] | None]], list[float]]]] = [[]]
    cur: list[tuple[str, tuple[float, float, float, float] | None]] = []
    box: list[float] | None = None
    seen_words = 0
    seen_chars = 0

    def flush() -> None:
        nonlocal cur, box, seen_words, seen_chars
        if not cur:
            return
        assert box is not None
        lines[-1].append((cur, box))
        seen_words += 1
        seen_chars += len(cur) + 1
        cur, box = [], None

    for i in range(n):
        code = raw.FPDFText_GetUnicode(textpage, i)
        ch = chr(code) if 0 < code < 0x110000 else ""
        if ch in ("\r", "\n"):
            flush()
            if lines[-1]:
                lines.append([])
            continue
        # Whitespace and pdfium's markers (0xFFFE soft hyphen at line ends, 0xFFFF / NUL) end a word.
        if not ch or ch.isspace() or code in (0xFFFE, 0xFFFF) or not ch.isprintable():
            flush()
            # Past a cap: enough is read to fill the page and to know that it was cut.
            if seen_words > max_words or seen_chars > max_chars:
                break
            continue
        left, bottom, right, top = textpage.get_charbox(i, loose=True)
        glyph_box = (left, bottom, right, top) if right > left and top > bottom else None
        if glyph_box:
            box = list(glyph_box) if box is None else [min(box[0], left), min(box[1], bottom), max(box[2], right), max(box[3], top)]
        elif box is None:
            continue  # a printable glyph without a box (rare, generated): nothing to show or highlight
        cur.append((ch, glyph_box))
    flush()

    def displayed(b: tuple[float, float, float, float] | list[float]) -> tuple[float, float, float, float]:
        """left, top, right, bottom on the displayed page."""
        x0, y0 = to_unit(b[0], b[1])
        x1, y1 = to_unit(b[2], b[3])
        return min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)

    def glyph(ch: str, b: tuple[float, float, float, float] | None) -> Glyph:
        if b is None:
            return Glyph(ch, None, None)
        left, _, right, _ = displayed(b)
        return Glyph(ch, left, right)

    plain = "".join(ch for line in lines for chars, _ in line for ch, _ in chars)
    rtl_page = is_rtl(plain) and rtl_count(plain) > ltr_count(plain)
    has_rtl = is_rtl(plain)

    words: list[Word] = []
    parts: list[str] = []
    chars_used = 0
    truncated = False
    for line in lines:
        texts = ["".join(ch for ch, _ in chars) for chars, _ in line]
        boxes = [displayed(b) for _, b in line]
        joined = "".join(texts)
        if is_rtl(joined):
            # A line of a right-to-left page reads right to left even when most of its letters are a Latin name.
            base: Direction = "rtl" if rtl_page or rtl_count(joined) > ltr_count(joined) else "ltr"
            texts = [word_text([glyph(ch, b) for ch, b in chars], base) for chars, _ in line]
            order = logical_order(range(len(line)), base, lambda i: (boxes[i][0] + boxes[i][2]) / 2, lambda i: texts[i])
        else:
            texts = [base_forms(t) for t in texts]
            order = list(range(len(line)))
        for position, i in enumerate(order):
            word = texts[i]
            if len(words) >= max_words or chars_used + len(word) + 1 > max_chars:
                truncated = True
                break
            left, top, right, bottom = (_clamp(v) for v in boxes[i])
            if words:
                parts.append("\n" if position == 0 else " ")
            parts.append(word)
            chars_used += len(word) + 1
            words.append(
                Word(
                    t=word,
                    x=round(left, _BOX_DECIMALS),
                    y=round(top, _BOX_DECIMALS),
                    w=round(right - left, _BOX_DECIMALS),
                    h=round(bottom - top, _BOX_DECIMALS),
                    d=word_direction(word) if has_rtl else None,
                )
            )
        if truncated:
            break

    page_dir: Direction | None = None
    if has_rtl:
        rtl = sum(len(w.t) for w in words if w.d == "rtl")
        page_dir = "rtl" if rtl * 2 > sum(len(w.t) for w in words) else "ltr"
    return PageTextLayer(has_text_layer=n > 0, words=tuple(words), text="".join(parts), truncated=truncated, dir=page_dir)


def _clamp(v: float) -> float:
    return 0.0 if v < 0 else 1.0 if v > 1 else v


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


def pil_from_vips(img: pyvips.Image):  # type: ignore[no-untyped-def]
    from PIL import Image

    mode = {1: "L", 3: "RGB"}[img.bands]
    return Image.frombytes(mode, (img.width, img.height), img.write_to_memory())
