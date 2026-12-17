"""Cleanup and OCR (T8.20, T8.24): Tesseract through its CLI, hOCR as the source of truth for words and text.

Why hOCR and not the text layer of ocrmypdf's PDF: for right-to-left scripts the PDF text layer of an OCR'd page is
written in visual order by several PDF consumers (the characters of an Arabic word come out reversed), while
hOCR carries every word as a logical-order Unicode string with its box and confidence. `ocr_page` therefore parses
hOCR; ocrmypdf is only used to produce the optional searchable PDF (`searchablePdf`).

Frames: all boxes are fractions of the *displayed* page of the source, exactly like the text layer. When a page is
rotated for OCR (OSD says the scan is sideways), the boxes are mapped back to the source frame.
"""

from __future__ import annotations

import html
import math
import os
import re
import subprocess
import tempfile
import unicodedata
from dataclasses import dataclass, field
from functools import lru_cache
from typing import Literal

import numpy as np
from PIL import Image, ImageFilter

#: Script reported by OSD -> tesseract languages used for `languages=auto`.
SCRIPT_LANGUAGES = {"Arabic": "ara+eng"}
#: An RTL page is read again as one block (psm 6); that reading wins with more words and at most this much lower confidence.
RTL_BLOCK_CONF_SLACK = 0.05
#: OSD orientation confidence below this is ignored (OSD is unreliable on short pages).
MIN_ORIENTATION_CONFIDENCE = 2.0
#: Invisible bidi marks tesseract may emit (LRM, RLM, embeddings, isolates): dropped, they break search and equality.
BIDI_CONTROLS = frozenset("\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u061c")
LANG_SPEC = re.compile(r"^[a-z]{3}(_[a-z]+)?(\+[a-z]{3}(_[a-z]+)?)*$")


class OcrUnavailable(Exception):
    """Tesseract is missing or failed to start."""


class UnsupportedLanguage(Exception):
    pass


class OcrFailed(Exception):
    pass


@lru_cache(maxsize=1)
def installed_languages() -> frozenset[str]:
    try:
        out = subprocess.run(["tesseract", "--list-langs"], capture_output=True, text=True, timeout=20, check=True)
    except (OSError, subprocess.SubprocessError) as e:
        raise OcrUnavailable(str(e)) from e
    langs = [line.strip() for line in out.stdout.splitlines()[1:] if line.strip()]
    return frozenset(langs)


@lru_cache(maxsize=1)
def tesseract_version() -> str:
    try:
        out = subprocess.run(["tesseract", "--version"], capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.SubprocessError):
        return "tesseract-unavailable"
    first = (out.stdout or out.stderr).splitlines()[0] if (out.stdout or out.stderr) else "tesseract"
    return first.replace(" ", "-")


def check_languages(spec: str) -> str:
    """Validates a tesseract language spec (`eng`, `ara+eng`) against the installed data; `auto` is not accepted here."""
    if not LANG_SPEC.match(spec):
        raise UnsupportedLanguage(f"invalid language spec '{spec}'")
    have = installed_languages()
    missing = [p for p in spec.split("+") if p not in have]
    if missing:
        raise UnsupportedLanguage(f"language data not installed: {', '.join(missing)} (installed: {', '.join(sorted(have - {'osd'}))})")
    return spec


def _run(args: list[str], timeout: int, env_extra: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "OMP_THREAD_LIMIT": "1", **(env_extra or {})}
    try:
        return subprocess.run(args, capture_output=True, text=True, encoding="utf-8", timeout=timeout, env=env)
    except subprocess.TimeoutExpired as e:
        raise OcrFailed(f"{args[0]} timed out after {timeout}s") from e
    except OSError as e:
        raise OcrUnavailable(str(e)) from e


# ---------------------------------------------------------------- orientation and script (OSD)


@dataclass(frozen=True)
class Osd:
    #: Degrees clockwise the image must be rotated to be upright (0, 90, 180, 270).
    rotate: int
    orientation_confidence: float
    script: str | None


def detect_osd(png_path: str, timeout: int = 60) -> Osd | None:
    """Orientation and script of a page image; None when tesseract cannot tell (too little text)."""
    if "osd" not in installed_languages():
        return None
    res = _run(["tesseract", png_path, "stdout", "--psm", "0", "-l", "osd"], timeout)
    if res.returncode != 0:
        return None
    fields = {k.strip(): v.strip() for k, _, v in (line.partition(":") for line in res.stdout.splitlines()) if v}
    try:
        return Osd(
            rotate=int(fields["Rotate"]),
            orientation_confidence=float(fields.get("Orientation confidence", "0")),
            script=fields.get("Script"),
        )
    except (KeyError, ValueError):
        return None


def rotate_clockwise(img: Image.Image, degrees: int) -> Image.Image:
    return img.rotate(-degrees, expand=True, fillcolor=255) if degrees else img


def map_box_to_source(box: tuple[float, float, float, float], rotated_by: int) -> tuple[float, float, float, float]:
    """A box (x0,y0,x1,y1, fractions) in the frame of the image rotated clockwise by `rotated_by` back to the source frame."""
    x0, y0, x1, y1 = box
    corners = [(x0, y0), (x1, y0), (x0, y1), (x1, y1)]
    if rotated_by == 90:
        pts = [(v, 1 - u) for u, v in corners]
    elif rotated_by == 180:
        pts = [(1 - u, 1 - v) for u, v in corners]
    elif rotated_by == 270:
        pts = [(1 - v, u) for u, v in corners]
    else:
        pts = corners
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    return (min(xs), min(ys), max(xs), max(ys))


# ---------------------------------------------------------------- cleanup: deskew, despeckle


def estimate_skew(gray: Image.Image, max_angle: float = 8.0) -> float:
    """Degrees to rotate the image counter-clockwise (PIL convention) to make text lines horizontal.

    Projection profile: the angle whose row sums have the largest variance (text lines give sharp peaks)."""
    small = gray.copy()
    small.thumbnail((1000, 1000))
    arr = 255 - np.asarray(small.convert("L"), dtype=np.uint8)
    # Ink = dark pixels; ignore the page background and gray noise.
    ink = Image.fromarray((arr > 100).astype(np.uint8) * 255)
    if np.count_nonzero(np.asarray(ink)) < 200:
        return 0.0

    def score(angle: float) -> float:
        rotated = np.asarray(ink.rotate(angle, resample=Image.Resampling.BILINEAR, fillcolor=0), dtype=np.float32)
        rows = rotated.sum(axis=1)
        return float(np.var(rows))

    coarse = max(np.arange(-max_angle, max_angle + 0.001, 0.5), key=score)
    fine = max(np.arange(coarse - 0.5, coarse + 0.501, 0.1), key=score)
    return round(float(fine), 2)


def deskew(gray: Image.Image, min_angle: float = 0.15) -> tuple[Image.Image, float]:
    angle = estimate_skew(gray)
    if abs(angle) < min_angle:
        return gray, 0.0
    return gray.rotate(angle, resample=Image.Resampling.BICUBIC, fillcolor=255), angle


def despeckle(gray: Image.Image) -> Image.Image:
    """Removes isolated specks: a 3x3 median cannot remove ink of 3+ px (text strokes at 300 dpi), only salt and pepper."""
    return gray.filter(ImageFilter.MedianFilter(3))


# ---------------------------------------------------------------- OCR


@dataclass
class OcrWordResult:
    t: str
    x: float
    y: float
    w: float
    h: float
    c: float
    d: Literal["rtl", "ltr"]


@dataclass
class OcrPageResult:
    text: str = ""
    words: list[OcrWordResult] = field(default_factory=list)
    confidence: float | None = None
    dir: Literal["rtl", "ltr"] = "ltr"
    language: str = ""
    script: str | None = None
    rotation: int = 0
    lines: int = 0
    truncated: bool = False


def word_direction(text: str) -> Literal["rtl", "ltr"]:
    """The direction of a word by its first strong character (Unicode bidi class R/AL = rtl)."""
    for ch in text:
        bidi = unicodedata.bidirectional(ch)
        if bidi in ("R", "AL"):
            return "rtl"
        if bidi == "L":
            return "ltr"
    return "ltr"


def _count_rtl(text: str) -> int:
    return sum(1 for ch in text if unicodedata.bidirectional(ch) in ("R", "AL"))


_LINE = re.compile(r"<span class=['\"]ocr_line['\"][^>]*?title=['\"]([^'\"]*)['\"][^>]*>(.*?)</span>\s*(?=<span class=['\"]ocr_line|</p>|</div>)", re.S)
_WORD = re.compile(r"<span class=['\"]ocrx_word['\"][^>]*?title=['\"]([^'\"]*)['\"][^>]*>(.*?)</span>", re.S)
_TAGS = re.compile(r"<[^>]+>")
_BBOX = re.compile(r"bbox (\d+) (\d+) (\d+) (\d+)")
_WCONF = re.compile(r"x_wconf (-?\d+(?:\.\d+)?)")


def parse_hocr(
    hocr: str, width: int, height: int, max_words: int, max_chars: int, rotated_by: int = 0
) -> OcrPageResult:
    """hOCR -> words in logical (reading) order, with boxes as fractions of the source page and confidence 0..1.

    Lines come top to bottom as tesseract emits them. Inside a line that holds only RTL words, the words are put
    in right-to-left order by their boxes when tesseract listed them left to right, so the joined text always
    reads in logical order (first word of the sentence first)."""
    result = OcrPageResult()
    lines: list[list[OcrWordResult]] = []
    chars = 0
    for line_match in _LINE.finditer(hocr):
        line_words: list[OcrWordResult] = []
        boxes: list[tuple[float, float, float, float]] = []
        for title, inner in _WORD.findall(line_match.group(2)):
            text = html.unescape(_TAGS.sub("", inner)).strip()
            text = "".join(ch for ch in text if ch not in BIDI_CONTROLS)
            text = "".join(text.split())  # a word never contains whitespace
            bbox = _BBOX.search(title)
            if not text or not bbox:
                continue
            x0, y0, x1, y1 = (int(v) for v in bbox.groups())
            conf = _WCONF.search(title)
            u = (x0 / width, y0 / height, x1 / width, y1 / height)
            b = map_box_to_source(u, rotated_by)
            b = tuple(min(1.0, max(0.0, v)) for v in b)  # type: ignore[assignment]
            line_words.append(
                OcrWordResult(
                    t=text,
                    x=round(b[0], 5),
                    y=round(b[1], 5),
                    w=round(b[2] - b[0], 5),
                    h=round(b[3] - b[1], 5),
                    c=round(max(0.0, min(100.0, float(conf.group(1)))) / 100.0, 4) if conf else 0.0,
                    d=word_direction(text),
                )
            )
            boxes.append(u)
        if not line_words:
            continue
        if all(w.d == "rtl" for w in line_words) and len(line_words) > 1:
            # Logical order of an RTL line: the rightmost word (in the OCR frame) first.
            order = sorted(range(len(line_words)), key=lambda i: -boxes[i][2])
            if order != list(range(len(line_words))):
                line_words = [line_words[i] for i in order]
        lines.append(line_words)
    out: list[str] = []
    for line_words in lines:
        kept: list[OcrWordResult] = []
        for w in line_words:
            if len(result.words) >= max_words or chars + len(w.t) > max_chars:
                result.truncated = True
                break
            result.words.append(w)
            kept.append(w)
            chars += len(w.t) + 1
        if kept:
            out.append(" ".join(w.t for w in kept))
        if result.truncated:
            break
    result.text = "\n".join(s for s in out if s)
    result.lines = len([s for s in out if s])
    if result.words:
        result.confidence = round(sum(w.c for w in result.words) / len(result.words), 4)
        rtl = sum(len(w.t) for w in result.words if w.d == "rtl")
        total = sum(len(w.t) for w in result.words)
        result.dir = "rtl" if rtl * 2 > total else "ltr"
    return result


def ocr_image(
    png_path: str,
    width: int,
    height: int,
    languages: str,
    max_words: int,
    max_chars: int,
    timeout: int,
    rotated_by: int = 0,
) -> OcrPageResult:
    def run(psm: str) -> OcrPageResult:
        res = _run(["tesseract", png_path, "stdout", "-l", languages, "--psm", psm, "-c", "hocr_char_boxes=0", "hocr"], timeout)
        if res.returncode != 0:
            raise OcrFailed(f"tesseract failed: {(res.stderr or '').strip()[:300]}")
        return parse_hocr(res.stdout, width, height, max_words, max_chars, rotated_by)

    page = run("3")
    if page.dir == "rtl" and not page.truncated:
        # Automatic layout analysis (psm 3) tends to drop a short isolated RTL line (a signature, a closing). One
        # uniform block (psm 6) finds it; keep that reading only when it has more words at a similar confidence.
        block = run("6")
        if len(block.words) > len(page.words) and (block.confidence or 0) >= (page.confidence or 0) - RTL_BLOCK_CONF_SLACK:
            page = block
    page.language = languages
    page.rotation = rotated_by
    return page


def pick_languages(requested: str, default: str, osd: Osd | None) -> str:
    """`auto`: Arabic script -> `ara+eng` (when installed), else `default`. An explicit spec wins."""
    if requested != "auto":
        return requested
    if osd and osd.script in SCRIPT_LANGUAGES:
        wanted = SCRIPT_LANGUAGES[osd.script]
        if all(p in installed_languages() for p in wanted.split("+")):
            return wanted
    return default


def ocr_gray_page(
    gray: Image.Image,
    requested: str,
    default: str,
    auto_rotate: bool,
    max_words: int,
    max_chars: int,
    timeout: int,
) -> OcrPageResult:
    """OCR of one page raster: OSD (rotation + script) when needed, then tesseract hOCR."""
    with tempfile.TemporaryDirectory(prefix="dms-ocr-") as tmp:
        probe = os.path.join(tmp, "page.png")
        gray.save(probe, format="PNG", compress_level=1)
        osd = detect_osd(probe, timeout) if (requested == "auto" or auto_rotate) else None
        rotation = 0
        if osd and auto_rotate and osd.rotate in (90, 180, 270) and osd.orientation_confidence >= MIN_ORIENTATION_CONFIDENCE:
            rotation = osd.rotate
            gray = rotate_clockwise(gray, rotation)
            gray.save(probe, format="PNG", compress_level=1)
        languages = pick_languages(requested, default, osd)
        page = ocr_image(probe, gray.width, gray.height, languages, max_words, max_chars, timeout, rotation)
        page.script = osd.script if osd else None
        return page
