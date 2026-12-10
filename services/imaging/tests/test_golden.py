"""Golden corpus (T1.27): the engine must reproduce tests/corpus/golden.json (built by make_corpus.py).

Dimensions must match exactly; colours within a small tolerance (encoders differ slightly across libvips
builds, so encoded bytes are never compared). Also: determinism, caps and the p95 latency budget.
"""

from __future__ import annotations

import json
import os
import shutil
import statistics
import time
from pathlib import Path

import pytest
import pyvips

from dms_imaging import engine as eng
from dms_imaging.settings import Settings

CORPUS = Path(__file__).parent / "corpus"
GOLDEN = json.loads((CORPUS / "golden.json").read_text(encoding="utf-8"))
COLOR_TOLERANCE = 6


@pytest.fixture()
def copy_fixture(tmp_path: Path):  # type: ignore[no-untyped-def]
    def copy(name: str) -> str:
        dest = tmp_path / name
        shutil.copyfile(CORPUS / name, dest)
        return str(dest)

    return copy


@pytest.mark.parametrize("name", sorted(GOLDEN))
def test_matches_golden(name: str, copy_fixture) -> None:  # type: ignore[no-untyped-def]
    expected = GOLDEN[name]
    with eng.Document(copy_fixture(name), Settings()) as doc:
        assert doc.format == expected["format"]
        assert doc.page_count == expected["pageCount"]
        for page_no, page in enumerate(expected["pages"], start=1):
            size = doc.page_size(page_no)
            assert round(size.width_pt, 3) == page["widthPt"]
            assert round(size.height_pt, 3) == page["heightPt"]
            for preset, want in page["renders"].items():
                r = doc.render(page_no, preset)
                assert (r.width, r.height) == (want["width"], want["height"]), (name, page_no, preset)
                img = pyvips.Image.new_from_buffer(r.data, "")
                assert img.get("vips-loader") == "webpload_buffer"
                mid = img.crop(img.width // 4, img.height // 2, img.width // 2, max(1, img.height // 4))
                got = [round(mid[i].avg()) for i in range(3)]
                assert all(abs(a - b) <= COLOR_TOLERANCE for a, b in zip(got, want["centerRgb"])), (name, preset, got)


def test_presets_follow_the_contract(copy_fixture) -> None:  # type: ignore[no-untyped-def]
    with eng.Document(copy_fixture("invoice-3p.pdf"), Settings()) as doc:
        assert max(doc.render(1, "thumb").width, doc.render(1, "thumb").height) == eng.THUMB_MAX_EDGE_PX
        assert abs(doc.render(1, "view").width - 595 / 72 * 150) <= 1
        assert abs(doc.render(1, "zoom").width - 595 / 72 * 300) <= 1


def test_rendering_is_deterministic(copy_fixture) -> None:  # type: ignore[no-untyped-def]
    path = copy_fixture("invoice-3p.pdf")
    with eng.Document(path, Settings()) as a, eng.Document(path, Settings()) as b:
        assert a.render(2, "view").data == b.render(2, "view").data


@pytest.mark.parametrize("name", ["scan.png", "photo.jpg", "multipage.tif"])
def test_images_to_pdf(name: str, copy_fixture, tmp_path: Path) -> None:  # type: ignore[no-untyped-def]
    src = copy_fixture(name)
    with eng.Document(src, Settings()) as doc:
        pdf = doc.to_pdf()
        again = doc.to_pdf()
        expected_pages = doc.page_count
        sizes = [doc.page_size(i) for i in range(1, expected_pages + 1)]
    assert pdf == again, "image -> PDF must be deterministic (same CAS key on re-runs)"
    out = tmp_path / "out.pdf"
    out.write_bytes(pdf)
    with eng.Document(str(out), Settings()) as converted:
        assert converted.format == "pdf"
        assert converted.page_count == expected_pages
        for i, size in enumerate(sizes, start=1):
            got = converted.page_size(i)
            assert abs(got.width_pt - size.width_pt) < 0.01 and abs(got.height_pt - size.height_pt) < 0.01


def test_jpeg_is_embedded_without_reencoding(copy_fixture) -> None:  # type: ignore[no-untyped-def]
    with eng.Document(copy_fixture("photo.jpg"), Settings()) as doc:
        pdf = doc.to_pdf()
    assert (CORPUS / "photo.jpg").read_bytes() in pdf


def test_pixel_bomb_is_rejected_from_the_header(copy_fixture) -> None:  # type: ignore[no-untyped-def]
    with pytest.raises(eng.LimitExceeded):
        eng.Document(copy_fixture("pixel-bomb.png"), Settings())


def test_zip_is_unsupported(copy_fixture) -> None:  # type: ignore[no-untyped-def]
    with pytest.raises(eng.UnsupportedType):
        eng.Document(copy_fixture("zip-bomb.zip"), Settings())


def test_truncated_pdf_is_corrupt(copy_fixture) -> None:  # type: ignore[no-untyped-def]
    with pytest.raises(eng.CorruptFile):
        eng.Document(copy_fixture("truncated.pdf"), Settings())


def test_page_cap(copy_fixture) -> None:  # type: ignore[no-untyped-def]
    with pytest.raises(eng.LimitExceeded):
        eng.Document(copy_fixture("invoice-3p.pdf"), Settings(max_document_pages=2))


def test_big_pages_are_rendered_smaller_not_refused(copy_fixture) -> None:  # type: ignore[no-untyped-def]
    with eng.Document(copy_fixture("poster.pdf"), Settings(max_render_pixels=4_000_000)) as doc:
        r = doc.render(1, "zoom")
    assert r.width * r.height <= 4_000_000


@pytest.mark.skipif(os.environ.get("IMAGING_SKIP_PERF") == "1", reason="IMAGING_SKIP_PERF=1")
def test_view_render_p95_under_400ms(copy_fixture) -> None:  # type: ignore[no-untyped-def]
    """T1.27 budget: p95 < 400 ms per page at the view preset (A4 page, warm process)."""
    with eng.Document(copy_fixture("invoice-3p.pdf"), Settings()) as doc:
        doc.render(1, "view")  # warm-up
        timings = []
        for i in range(20):
            started = time.perf_counter()
            doc.render(1 + i % 3, "view")
            timings.append(time.perf_counter() - started)
    p95 = statistics.quantiles(timings, n=20)[18]
    assert p95 < 0.4, f"p95 {p95 * 1000:.0f} ms"
