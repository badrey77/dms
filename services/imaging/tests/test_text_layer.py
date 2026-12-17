"""Text layer (T3.20): golden words for the corpus, geometry against the rendered page, caps, the HTTP endpoint.

text-golden.json is written by tests/corpus/make_corpus.py. Text must match exactly; boxes within a small
tolerance (pdfium builds may differ in the last digits of glyph metrics).
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sys
import time
from pathlib import Path

import pytest
import pyvips
from fastapi.testclient import TestClient

from dms_imaging import engine as eng
from dms_imaging.app import create_app
from dms_imaging.settings import Settings
from dms_imaging.store import MemoryStore

CORPUS = Path(__file__).parent / "corpus"
GOLDEN = json.loads((CORPUS / "text-golden.json").read_text(encoding="utf-8"))
# rotated.pdf uses a non-embedded Helvetica: pdfium substitutes a system font, whose metrics differ slightly between the
# Windows host the goldens were made on and the Debian image (0.0021 of the page width for "Page", same pypdfium2 5.15.2;
# fails on main too). 0.003 is still well under a character width.
BOX_TOLERANCE = 0.003

TENANT = "0190a8e2-7c4b-7def-8abc-00000000000a"
PREFIX = f"tenants/{TENANT}"

sys.path.insert(0, str(CORPUS))
from make_corpus import TEXT_LINES, text_pdf_bytes  # noqa: E402


def src_key(name: str) -> str:
    return f"{PREFIX}/sha256/ab/cd/{hashlib.sha256(name.encode()).hexdigest()}"


@pytest.fixture()
def copy_fixture(tmp_path: Path):  # type: ignore[no-untyped-def]
    def copy(name: str) -> str:
        dest = tmp_path / name
        shutil.copyfile(CORPUS / name, dest)
        return str(dest)

    return copy


# ---------------------------------------------------------------------------------------------- engine


@pytest.mark.parametrize("name", sorted(GOLDEN))
def test_matches_text_golden(name: str, copy_fixture) -> None:  # type: ignore[no-untyped-def]
    with eng.Document(copy_fixture(name), Settings()) as doc:
        expected = GOLDEN[name]["pages"]
        assert doc.page_count == len(expected)
        for page_no, want in enumerate(expected, start=1):
            got = doc.text_layer(page_no, 10_000, 100_000)
            assert got.has_text_layer == want["hasTextLayer"], (name, page_no)
            assert got.text == want["text"], (name, page_no)
            assert [w.t for w in got.words] == [w["t"] for w in want["words"]]
            for g, w in zip(got.words, want["words"]):
                for k in ("x", "y", "w", "h"):
                    assert abs(getattr(g, k) - w[k]) <= BOX_TOLERANCE, (name, page_no, g.t, k)
            assert not got.truncated


def test_text_and_words_map_one_to_one(copy_fixture) -> None:  # type: ignore[no-untyped-def]
    with eng.Document(copy_fixture("text-2p.pdf"), Settings()) as doc:
        t = doc.text_layer(1, 10_000, 100_000)
    assert t.text.split("\n") == [line for _, _, _, line in TEXT_LINES]
    assert t.text.replace("\n", " ").split(" ") == [w.t for w in t.words]
    assert sum(w.t.lower().startswith("revenue") for w in t.words) == 3


def test_page_without_text_and_raster_pages_are_empty(copy_fixture) -> None:  # type: ignore[no-untyped-def]
    with eng.Document(copy_fixture("text-2p.pdf"), Settings()) as doc:
        blank = doc.text_layer(2, 10_000, 100_000)
    assert (blank.has_text_layer, blank.text, blank.words) == (False, "", ())
    with eng.Document(copy_fixture("scan.png"), Settings()) as doc:
        assert doc.text_layer(1, 10_000, 100_000).has_text_layer is False


@pytest.mark.parametrize(("name", "page_no"), [("text-2p.pdf", 1), ("rotated.pdf", 1), ("invoice-3p.pdf", 2)])
def test_word_boxes_cover_the_rendered_glyphs(name: str, page_no: int, copy_fixture) -> None:  # type: ignore[no-untyped-def]
    """Geometry check independent of the golden file: each box, scaled to the rendered `view` image, contains
    dark (text) pixels, and the same box shifted off the word does not. Catches rotation and origin mistakes."""
    with eng.Document(copy_fixture(name), Settings()) as doc:
        words = doc.text_layer(page_no, 10_000, 100_000).words
        rendered = doc.render(page_no, "view")
    img = pyvips.Image.new_from_buffer(rendered.data, "").colourspace("b-w")
    W, H = img.width, img.height

    def darkest(x: float, y: float, w: float, h: float) -> float:
        left, top = int(x * W), int(y * H)
        width, height = max(1, int(w * W)), max(1, int(h * H))
        left, top = min(max(0, left), W - 1), min(max(0, top), H - 1)
        return img.crop(left, top, min(width, W - left), min(height, H - top)).min()

    assert words
    for word in words:
        assert darkest(word.x, word.y, word.w, word.h) < 60, word
    # A box of the same size far from any text (bottom-left corner area of the page) stays light.
    lone = words[0]
    assert darkest(0.01, 0.98 - lone.h, lone.w, lone.h * 0.5) > 60


def test_caps_truncate_words_and_text(copy_fixture) -> None:  # type: ignore[no-untyped-def]
    with eng.Document(copy_fixture("text-2p.pdf"), Settings()) as doc:
        by_words = doc.text_layer(1, 3, 100_000)
        by_chars = doc.text_layer(1, 10_000, 20)
    assert [w.t for w in by_words.words] == ["Annual", "report", "2026"]
    assert by_words.truncated and by_words.text == "Annual report 2026"
    assert by_chars.truncated and len(by_chars.text) <= 20
    assert by_chars.text.replace("\n", " ").split(" ") == [w.t for w in by_chars.words]


def test_text_layer_is_deterministic(copy_fixture) -> None:  # type: ignore[no-untyped-def]
    path = copy_fixture("text-2p.pdf")
    with eng.Document(path, Settings()) as a, eng.Document(path, Settings()) as b:
        assert a.text_layer(1, 10_000, 100_000) == b.text_layer(1, 10_000, 100_000)


@pytest.mark.skipif(os.environ.get("IMAGING_SKIP_PERF") == "1", reason="IMAGING_SKIP_PERF=1")
def test_120_pages_extract_quickly(tmp_path: Path) -> None:
    """Phase 3 demo: normalize extracts the text of a 120-page report in one request, well inside the budget."""
    lines = [(72, 800 - 14 * i, 10, f"Line {i} of the annual report: revenue, costs and margin.") for i in range(50)]
    path = tmp_path / "report.pdf"
    path.write_bytes(text_pdf_bytes([lines] * 120))
    started = time.perf_counter()
    with eng.Document(str(path), Settings()) as doc:
        total = sum(len(doc.text_layer(p, 10_000, 100_000).words) for p in range(1, 121))
    elapsed = time.perf_counter() - started
    assert total == 120 * 50 * 10
    assert elapsed < 5, f"{elapsed:.2f} s"


# ---------------------------------------------------------------------------------------------- HTTP


@pytest.fixture()
def store() -> MemoryStore:
    s = MemoryStore()
    for f in CORPUS.iterdir():
        if f.is_file() and f.suffix not in (".py", ".json"):
            s.add("dms-primary", src_key(f.name), f.read_bytes())
    return s


@pytest.fixture()
def client(store: MemoryStore) -> TestClient:
    return TestClient(create_app(Settings(max_text_pages_per_request=3), store=store))


def body(name: str, **extra):  # type: ignore[no-untyped-def]
    return {"source": {"bucket": "dms-primary", "key": src_key(name)}, **extra}


def test_endpoint_returns_pages_with_normalised_words(client: TestClient, store: MemoryStore) -> None:
    puts = store.puts
    res = client.post("/text-layer", json=body("text-2p.pdf"))
    assert res.status_code == 200, res.text
    out = res.json()
    assert (out["format"], out["pageCount"]) == ("pdf", 2)
    assert [p["pageNo"] for p in out["pages"]] == [1, 2]
    p1, p2 = out["pages"]
    assert p1["hasTextLayer"] and not p1["truncated"]
    assert p1["text"] == GOLDEN["text-2p.pdf"]["pages"][0]["text"]
    for w in p1["words"]:
        assert set(w) == {"t", "x", "y", "w", "h"}
        assert 0 <= w["x"] <= 1 and 0 <= w["y"] <= 1 and 0 < w["w"] <= 1 and 0 < w["h"] <= 1
    assert p2 == {"pageNo": 2, "hasTextLayer": False, "text": "", "words": [], "truncated": False}
    assert out["engine"]["name"] == "dms-imaging"
    assert store.puts == puts, "the text layer is returned, not stored"
    # Deterministic: the same request gives the same bytes.
    assert client.post("/text-layer", json=body("text-2p.pdf")).content == res.content


def test_endpoint_selected_pages_and_images(client: TestClient) -> None:
    res = client.post("/text-layer", json=body("invoice-3p.pdf", pages=[3]))
    assert [p["text"] for p in res.json()["pages"]] == ["Page 3 of 3"]
    img = client.post("/text-layer", json=body("multipage.tif")).json()
    assert img["format"] == "tiff"
    assert [p["hasTextLayer"] for p in img["pages"]] == [False, False, False]


@pytest.mark.parametrize(
    ("name", "extra", "status", "code"),
    [
        ("invoice-3p.pdf", {"pages": [1, 2, 3, 1]}, 422, "LIMIT_EXCEEDED"),
        ("invoice-3p.pdf", {"pages": [4]}, 422, "LIMIT_EXCEEDED"),
        ("invoice-3p.pdf", {"pages": [0]}, 422, "VALIDATION_FAILED"),
        ("truncated.pdf", {}, 422, "CORRUPT_FILE"),
        ("zip-bomb.zip", {}, 415, "UNSUPPORTED_TYPE"),
        ("pixel-bomb.png", {}, 422, "LIMIT_EXCEEDED"),
        ("missing.pdf", {}, 404, "SOURCE_NOT_FOUND"),
    ],
)
def test_endpoint_errors(client: TestClient, name: str, extra, status: int, code: str) -> None:  # type: ignore[no-untyped-def]
    res = client.post("/text-layer", json=body(name, **extra))
    assert res.status_code == status, res.text
    assert res.headers["content-type"] == "application/problem+json"
    assert res.json()["code"] == code


def test_endpoint_page_cap_applies_to_whole_documents(store: MemoryStore) -> None:
    client = TestClient(create_app(Settings(max_text_pages_per_request=2), store=store))
    res = client.post("/text-layer", json=body("invoice-3p.pdf"))
    assert res.status_code == 422 and res.json()["code"] == "LIMIT_EXCEEDED"


def test_endpoint_word_cap_truncates(store: MemoryStore) -> None:
    client = TestClient(create_app(Settings(max_words_per_page=2), store=store))
    page = client.post("/text-layer", json=body("text-2p.pdf", pages=[1])).json()["pages"][0]
    assert page["truncated"] and [w["t"] for w in page["words"]] == ["Annual", "report"]


def test_endpoint_timeout_is_504(store: MemoryStore, monkeypatch: pytest.MonkeyPatch) -> None:
    real = eng.Document.text_layer

    def slow(self, *args, **kwargs):  # type: ignore[no-untyped-def]
        time.sleep(0.6)
        return real(self, *args, **kwargs)

    monkeypatch.setattr(eng.Document, "text_layer", slow)
    client = TestClient(create_app(Settings(request_timeout_seconds=1), store=store))
    res = client.post("/text-layer", json=body("invoice-3p.pdf"))
    assert res.status_code == 504
    assert res.json()["code"] == "TIMEOUT"
