"""Builds the golden test corpus (committed). Re-run only when the corpus must change:

    .venv/Scripts/python tests/corpus/make_corpus.py          # write fixtures + golden.json

The fixtures are generated (no third-party files): hand-written PDFs, pyvips-made raster images, and
hostile inputs (pixel bomb header, zip, truncated PDF). golden.json records what the engine must produce;
test_golden.py compares (dimensions exactly, colours within a tolerance, never encoder bytes).
"""

from __future__ import annotations

import io
import json
import struct
import sys
import zipfile
import zlib
from pathlib import Path

import pyvips

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE.parent.parent / "src"))

COLORS = [(220, 40, 40), (40, 160, 60), (40, 70, 200)]


def pdf_bytes(pages: list[tuple[float, float, tuple[int, int, int], int]]) -> bytes:
    """Minimal PDF: each page is (width_pt, height_pt, rgb, rotate) with a full-page colour box, a white
    margin band and a black text line."""
    objs: list[bytes] = []
    n_pages = len(pages)
    # 1: catalog, 2: pages, 3: font, then per page: page object + content stream
    kids = " ".join(f"{4 + 2 * i} 0 R" for i in range(n_pages))
    objs.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objs.append(f"<< /Type /Pages /Kids [{kids}] /Count {n_pages} >>".encode())
    objs.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    for i, (w, h, (r, g, b), rot) in enumerate(pages):
        content = (
            f"{r / 255:.3f} {g / 255:.3f} {b / 255:.3f} rg 0 0 {w} {h} re f\n"
            f"1 1 1 rg 0 {h - 60} {w} 60 re f\n"
            f"0 0 0 rg BT /F1 24 Tf 36 {h - 44} Td (Page {i + 1} of {n_pages}) Tj ET\n"
        ).encode()
        objs.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {w} {h}] /Rotate {rot} "
            f"/Resources << /Font << /F1 3 0 R >> >> /Contents {5 + 2 * i} 0 R >>".encode()
        )
        objs.append(b"<< /Length %d >>\nstream\n" % len(content) + content + b"endstream")
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for n, body in enumerate(objs, start=1):
        offsets.append(out.tell())
        out.write(f"{n} 0 obj\n".encode() + body + b"\nendobj\n")
    xref = out.tell()
    out.write(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode())
    for off in offsets:
        out.write(f"{off:010d} 00000 n \n".encode())
    out.write(f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    return out.getvalue()


#: Lines of `text-2p.pdf` page 1: (x_pt, baseline_y_pt, font size, text). Page 2 has no text at all.
TEXT_LINES = [
    (72, 770, 20, "Annual report 2026"),
    (72, 730, 11, "Revenue grew by 12% compared with 2025."),
    (72, 714, 11, "Total revenue: 4,200,000 EUR (net)."),
    (300, 400, 9, "Footnote: revenue excludes grants."),
]


def text_pdf_bytes(pages: list[list[tuple[float, float, int, str]]]) -> bytes:
    """A born-digital A4 PDF whose pages carry the given text lines (Helvetica, WinAnsi)."""
    objs: list[bytes] = [b"<< /Type /Catalog /Pages 2 0 R >>"]
    kids = " ".join(f"{4 + 2 * i} 0 R" for i in range(len(pages)))
    objs.append(f"<< /Type /Pages /Kids [{kids}] /Count {len(pages)} >>".encode())
    objs.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    for i, lines in enumerate(pages):
        ops = ["1 1 1 rg 0 0 595 842 re f", "0 0 0 rg"]
        for x, y, size, text in lines:
            escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
            ops.append(f"BT /F1 {size} Tf {x} {y} Td ({escaped}) Tj ET")
        content = ("\n".join(ops) + "\n").encode("latin-1")
        objs.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
            f"/Resources << /Font << /F1 3 0 R >> >> /Contents {5 + 2 * i} 0 R >>".encode()
        )
        objs.append(b"<< /Length %d >>\nstream\n" % len(content) + content + b"endstream")
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for n, body in enumerate(objs, start=1):
        offsets.append(out.tell())
        out.write(f"{n} 0 obj\n".encode() + body + b"\nendobj\n")
    xref = out.tell()
    out.write(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode())
    for off in offsets:
        out.write(f"{off:010d} 00000 n \n".encode())
    out.write(f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    return out.getvalue()


def solid(width: int, height: int, rgb: tuple[int, int, int]) -> pyvips.Image:
    img = (pyvips.Image.black(width, height, bands=3) + list(rgb)).cast("uchar")
    return img.copy(interpretation="srgb")


def png_chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def pixel_bomb_png(width: int, height: int) -> bytes:
    """A tiny PNG whose header claims a huge 1-bit image (decompression bomb shape)."""
    ihdr = struct.pack(">IIBBBBB", width, height, 1, 0, 0, 0, 0)
    idat = zlib.compress(b"\x00" * 1024)
    return b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", ihdr) + png_chunk(b"IDAT", idat) + png_chunk(b"IEND", b"")


def build() -> dict[str, bytes]:
    files: dict[str, bytes] = {}
    files["invoice-3p.pdf"] = pdf_bytes([(595, 842, c, 0) for c in COLORS])
    files["rotated.pdf"] = pdf_bytes([(842, 595, (200, 200, 40), 90)])
    files["poster.pdf"] = pdf_bytes([(14400, 14400, (90, 90, 90), 0)])
    files["scan.png"] = solid(850, 1100, (30, 120, 180)).pngsave_buffer(compression=9)
    # 200 dpi: xres is pixels per millimetre.
    files["photo.jpg"] = solid(1200, 900, (180, 120, 60)).copy(xres=200 / 25.4, yres=200 / 25.4).jpegsave_buffer(Q=90)
    pages = [solid(600, 800, c) for c in COLORS]
    stacked = pyvips.Image.arrayjoin(pages, across=1).copy(xres=200 / 25.4, yres=200 / 25.4)
    stacked = stacked.copy()
    stacked.set_type(pyvips.GValue.gint_type, "page-height", 800)
    files["multipage.tif"] = stacked.tiffsave_buffer(compression="deflate")
    files["pixel-bomb.png"] = pixel_bomb_png(60_000, 60_000)
    zbuf = io.BytesIO()
    with zipfile.ZipFile(zbuf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("zeros.bin", b"\x00" * (5 * 1024 * 1024))
    files["zip-bomb.zip"] = zbuf.getvalue()
    files["truncated.pdf"] = files["invoice-3p.pdf"][:300]
    files["text-2p.pdf"] = text_pdf_bytes([TEXT_LINES, []])
    return files


#: Fixtures whose text layer is recorded in text-golden.json (T3.20).
TEXT_GOLDEN = ["text-2p.pdf", "invoice-3p.pdf", "rotated.pdf", "scan.png", "multipage.tif"]


def text_golden(files: dict[str, bytes]) -> dict[str, object]:
    import tempfile

    from dms_imaging import engine as eng
    from dms_imaging.settings import Settings

    out: dict[str, object] = {}
    for name in TEXT_GOLDEN:
        with tempfile.NamedTemporaryFile(delete=False, suffix=Path(name).suffix) as f:
            f.write(files[name])
            path = f.name
        try:
            with eng.Document(path, Settings()) as doc:
                pages = []
                for p in range(1, doc.page_count + 1):
                    t = doc.text_layer(p, 10_000, 100_000)
                    pages.append(
                        {
                            "hasTextLayer": t.has_text_layer,
                            "text": t.text,
                            "words": [{"t": w.t, "x": w.x, "y": w.y, "w": w.w, "h": w.h} for w in t.words],
                        }
                    )
                out[name] = {"pages": pages}
        finally:
            Path(path).unlink()
    return out


def golden(files: dict[str, bytes]) -> dict[str, object]:
    import tempfile

    from dms_imaging import engine as eng
    from dms_imaging.settings import Settings

    out: dict[str, object] = {}
    for name in ["invoice-3p.pdf", "rotated.pdf", "poster.pdf", "scan.png", "photo.jpg", "multipage.tif"]:
        with tempfile.NamedTemporaryFile(delete=False, suffix=Path(name).suffix) as f:
            f.write(files[name])
            path = f.name
        try:
            with eng.Document(path, Settings()) as doc:
                entry: dict[str, object] = {"format": doc.format, "pageCount": doc.page_count, "pages": []}
                for p in range(1, doc.page_count + 1):
                    size = doc.page_size(p)
                    renders = {}
                    for preset in ("thumb", "view", "zoom"):
                        r = doc.render(p, preset)
                        img = pyvips.Image.new_from_buffer(r.data, "")
                        mid = img.crop(img.width // 4, img.height // 2, img.width // 2, max(1, img.height // 4))
                        renders[preset] = {"width": r.width, "height": r.height, "centerRgb": [round(mid[i].avg()) for i in range(3)]}
                    entry["pages"].append({"widthPt": round(size.width_pt, 3), "heightPt": round(size.height_pt, 3), "renders": renders})
                out[name] = entry
        finally:
            Path(path).unlink()
    return out


def main() -> None:
    files = build()
    for name, data in files.items():
        (HERE / name).write_bytes(data)
    (HERE / "golden.json").write_text(json.dumps(golden(files), indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n")
    (HERE / "text-golden.json").write_text(
        json.dumps(text_golden(files), indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n"
    )
    print(f"wrote {len(files)} fixtures and golden.json to {HERE}")


if __name__ == "__main__":
    main()
