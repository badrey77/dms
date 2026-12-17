"""OCR and cleanup (T8.20, T8.24). Needs tesseract with eng, ara and osd data (the Docker image has them)."""

from __future__ import annotations

import io
import shutil
from pathlib import Path

import pypdfium2 as pdfium
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from dms_imaging import ocr
from dms_imaging.app import create_app
from dms_imaging.settings import Settings
from dms_imaging.store import MemoryStore, cas_key

pytestmark = pytest.mark.skipif(shutil.which("tesseract") is None, reason="tesseract not installed")

CORPUS = Path(__file__).parent / "corpus"
TENANT = "0190a8e2-7c4b-7def-8abc-00000000000a"
PREFIX = f"tenants/{TENANT}"
OUT = {"bucket": "dms-derived", "keyPrefix": PREFIX}


def key(name: str) -> str:
    return f"{PREFIX}/sha256/ab/cd/{name:0<64}"


def source(name: str) -> dict:
    return {"bucket": "dms-primary", "key": key(name.replace(".", ""))}


@pytest.fixture(scope="module")
def store() -> MemoryStore:
    s = MemoryStore()
    for name in ("ocr-contract.tif", "ocr-arabic.tif"):
        s.add("dms-primary", source(name)["key"], (CORPUS / name).read_bytes())
    # The contract rotated a quarter turn clockwise: a sideways scan.
    buf = io.BytesIO()
    Image.open(CORPUS / "ocr-contract.tif").convert("L").rotate(-90, expand=True, fillcolor=255).save(buf, "PNG")
    s.add("dms-primary", source("sideways.png")["key"], buf.getvalue())
    return s


@pytest.fixture(scope="module")
def client(store: MemoryStore) -> TestClient:
    return TestClient(create_app(Settings(), store=store))


def run_ocr(client: TestClient, name: str, **body):  # type: ignore[no-untyped-def]
    res = client.post("/ocr", json={"source": source(name), **body})
    assert res.status_code == 200, res.text
    return res.json()


def test_english_scan_words_and_confidence(client: TestClient) -> None:
    page = run_ocr(client, "ocr-contract.tif", languages="eng")["pages"][0]
    assert page["language"] == "eng" and page["dir"] == "ltr" and page["rotation"] == 0
    assert "pay all undisputed invoices within thirty days of receipt" in page["text"]
    assert "SERVICE AGREEMENT" in page["text"].splitlines()[0]
    assert page["confidence"] > 0.85
    words = {w["t"]: w for w in page["words"]}
    assert 0.8 < words["thirty"]["c"] <= 1 and words["thirty"]["d"] == "ltr"
    assert all(0 <= w["x"] <= 1 and 0 <= w["y"] <= 1 and w["w"] > 0 and w["h"] > 0 for w in page["words"])
    # "the i-th word starts after the i-th separator": text split on whitespace equals the words.
    assert page["text"].split() == [w["t"] for w in page["words"]]


def test_auto_picks_english_for_latin_script(client: TestClient) -> None:
    page = run_ocr(client, "ocr-contract.tif")["pages"][0]
    assert page["language"] == "eng" and page["script"] == "Latin"


def test_arabic_auto_detects_script_and_keeps_logical_order(client: TestClient) -> None:
    page = run_ocr(client, "ocr-arabic.tif", languages="auto")["pages"][0]
    assert page["script"] == "Arabic" and page["language"] == "ara+eng"
    assert page["dir"] == "rtl"
    lines = page["text"].splitlines()
    # Logical order: the first word of the sentence is first (not the visually leftmost one).
    assert "إلى السيد مدير شركة" in lines[1]
    assert "الموضوع: طلب عرض أسعار" in page["text"]
    assert page["text"].split() == [w["t"] for w in page["words"]]
    arabic = [w for w in page["words"] if w["d"] == "rtl"]
    assert len(arabic) > 30 and all(0 <= w["c"] <= 1 for w in arabic)
    assert page["confidence"] > 0.8
    # Word boxes of one RTL line go right to left in the list (logical order).
    line_y = page["words"][1]["y"]
    first_line = [w for w in page["words"] if abs(w["y"] - line_y) < 0.01][:3]
    assert first_line[0]["x"] > first_line[-1]["x"]
    # No invisible bidi marks in words (they break search).
    assert not any(ch in ocr.BIDI_CONTROLS for w in page["words"] for ch in w["t"])
    # The short signature line that layout analysis (psm 3) drops is read by the one-block pass (psm 6).
    assert lines[-1].strip() == "المدير العام"


def test_explicit_arabic_without_english_still_reads(client: TestClient) -> None:
    page = run_ocr(client, "ocr-arabic.tif", languages="ara")["pages"][0]
    assert page["language"] == "ara" and "أسعار" in page["text"]


def test_unsupported_language_is_a_problem(client: TestClient) -> None:
    res = client.post("/ocr", json={"source": source("ocr-arabic.tif"), "languages": "deu"})
    assert res.status_code == 422 and res.json()["code"] == "UNSUPPORTED_LANGUAGE"
    res = client.post("/ocr", json={"source": source("ocr-arabic.tif"), "languages": "../etc"})
    assert res.status_code == 422


def test_sideways_scan_is_rotated_and_boxes_are_mapped_back(client: TestClient) -> None:
    upright = run_ocr(client, "ocr-contract.tif", languages="eng")["pages"][0]
    sideways = run_ocr(client, "sideways.png", languages="eng")["pages"][0]
    assert sideways["rotation"] in (90, 270)
    assert "within thirty days of receipt" in sideways["text"]
    # The sideways source is the upright page rotated clockwise: a point (x, y) moves to (1 - y, x).
    up = next(w for w in upright["words"] if w["t"] == "SERVICE")
    sw = next(w for w in sideways["words"] if w["t"] == "SERVICE")
    cx, cy = up["x"] + up["w"] / 2, up["y"] + up["h"] / 2
    assert abs((sw["x"] + sw["w"] / 2) - (1 - cy)) < 0.02
    assert abs((sw["y"] + sw["h"] / 2) - cx) < 0.02


def test_max_pages_and_missing_source(client: TestClient) -> None:
    res = client.post("/ocr", json={"source": source("ocr-arabic.tif"), "pages": [2]})
    assert res.status_code == 422 and res.json()["code"] == "LIMIT_EXCEEDED"
    res = client.post("/ocr", json={"source": {"bucket": "dms-primary", "key": key("nothere")}})
    assert res.status_code == 404


def test_searchable_pdf_for_arabic_and_text_extraction(client: TestClient, store: MemoryStore) -> None:
    body = run_ocr(client, "ocr-arabic.tif", languages="ara+eng", searchablePdf=True, output=OUT)
    pdf = store.get("dms-derived", body["searchablePdf"]["key"])
    assert pdf.startswith(b"%PDF-") and body["searchablePdf"]["key"] == cas_key(PREFIX, body["searchablePdf"]["sha256"])
    doc = pdfium.PdfDocument(pdf)
    extracted = doc[0].get_textpage().get_text_range()
    doc.close()
    # The PDF text layer proves ocrmypdf ran, but its word order for RTL lines is visual (the words of a line come
    # out reversed), which is why words and text come from hOCR, never from this layer.
    assert "أسعار" in extracted and "2026" in extracted
    logical = run_ocr(client, "ocr-arabic.tif", languages="ara+eng")["pages"][0]["text"]
    assert "نود أن نطلب منكم عرض أسعار" in logical
    assert "نود أن نطلب منكم عرض أسعار" not in extracted


def test_searchable_pdf_needs_output(client: TestClient) -> None:
    res = client.post("/ocr", json={"source": source("ocr-arabic.tif"), "searchablePdf": True})
    assert res.status_code == 422


def test_cleanup_straightens_and_the_cleaned_pdf_reads_back(client: TestClient, store: MemoryStore) -> None:
    res = client.post("/cleanup", json={"source": source("ocr-contract.tif"), "output": OUT})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["pageCount"] == 1 and abs(body["pages"][0]["deskewDeg"] + 1.4) <= 0.3 and body["pages"][0]["despeckled"]
    pdf = store.get("dms-derived", body["key"])
    doc = pdfium.PdfDocument(pdf)
    assert round(doc[0].get_size()[0]) == round(2480 * 72 / 300)
    doc.close()
    store.add("dms-primary", source("cleaned.pdf")["key"], pdf)
    page = run_ocr(client, "cleaned.pdf", languages="eng")["pages"][0]
    assert "within thirty days of receipt" in page["text"] and page["confidence"] > 0.85


def test_cleanup_rotates_sideways_scans_on_request(client: TestClient, store: MemoryStore) -> None:
    res = client.post("/cleanup", json={"source": source("sideways.png"), "rotate": True, "output": OUT})
    assert res.status_code == 200, res.text
    assert res.json()["pages"][0]["rotatedDeg"] in (90, 270)
    doc = pdfium.PdfDocument(store.get("dms-derived", res.json()["key"]))
    w, h = doc[0].get_size()
    doc.close()
    assert h > w  # upright portrait again


def test_fault_flag_makes_ocr_unavailable(store: MemoryStore, monkeypatch: pytest.MonkeyPatch) -> None:
    flag = Path("/tmp/dms-imaging-ocr-disabled")
    monkeypatch.setenv("IMAGING_ALLOW_FAULT_FLAG", "1")
    c = TestClient(create_app(Settings(), store=store))
    flag.write_text("x")
    try:
        res = c.post("/ocr", json={"source": source("ocr-arabic.tif")})
        assert res.status_code == 503 and res.json()["code"] == "OCR_UNAVAILABLE"
    finally:
        flag.unlink(missing_ok=True)
    assert c.post("/ocr", json={"source": source("ocr-arabic.tif"), "languages": "ara"}).status_code == 200


def test_parse_hocr_orders_rtl_lines_logically_and_strips_marks() -> None:
    hocr = """<span class='ocr_line' title="bbox 0 0 300 20">
      <span class='ocrx_word' title='bbox 10 0 60 20; x_wconf 90'>ثالث</span>
      <span class='ocrx_word' title='bbox 110 0 160 20; x_wconf 80'>ثان&#8207;</span>
      <span class='ocrx_word' title='bbox 210 0 260 20; x_wconf 70'>أول</span></span></p>"""
    page = ocr.parse_hocr(hocr, 300, 20, 100, 1000)
    assert page.text == "أول ثان ثالث"  # the rightmost box first
    assert [round(w.c, 2) for w in page.words] == [0.7, 0.8, 0.9] and page.dir == "rtl"
    assert page.confidence == 0.8


def test_parse_hocr_caps_words() -> None:
    word = "<span class='ocrx_word' title='bbox 0 0 10 10; x_wconf 99'>w{}</span>"
    hocr = "<span class='ocr_line' title='bbox 0 0 99 10'>" + "".join(word.format(i) for i in range(10)) + "</span></p>"
    page = ocr.parse_hocr(hocr, 100, 10, 4, 1000)
    assert len(page.words) == 4 and page.truncated


@pytest.mark.parametrize("deg", [0, 90, 180, 270])
def test_box_mapping_keeps_area(deg: int) -> None:
    x0, y0, x1, y1 = ocr.map_box_to_source((0.1, 0.2, 0.3, 0.25), deg)
    assert round((x1 - x0) * (y1 - y0), 6) == round(0.2 * 0.05, 6)
