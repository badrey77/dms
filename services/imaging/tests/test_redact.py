"""Redaction burn-in (T11.20). Needs tesseract (the Docker image has it)."""

from __future__ import annotations

import io
import re
import shutil
from pathlib import Path

import pypdfium2 as pdfium
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from dms_imaging.app import create_app
from dms_imaging.settings import Settings
from dms_imaging.store import MemoryStore, cas_key

pytestmark = pytest.mark.skipif(shutil.which("tesseract") is None, reason="tesseract not installed")

CORPUS = Path(__file__).parent / "corpus"
TENANT = "0190a8e2-7c4b-7def-8abc-00000000000a"
PREFIX = f"tenants/{TENANT}"
OUT = {"bucket": "dms-derived", "keyPrefix": PREFIX}
SECRET = "thirty"


def key(name: str) -> str:
    return f"{PREFIX}/sha256/ab/cd/{name.replace('.', ''):0<64}"


def source(name: str) -> dict:
    return {"bucket": "dms-primary", "key": key(name)}


def pdf_with_secret() -> bytes:
    """A PDF whose Info dictionary, XMP-like stream and text layer all carry the secret."""
    img = Image.open(CORPUS / "ocr-contract.tif").convert("L")
    buf = io.BytesIO()
    img.save(buf, "PDF", resolution=150, author="SECRET-AUTHOR-4711", title="SECRET-TITLE-4711")
    return buf.getvalue()


@pytest.fixture(scope="module")
def store() -> MemoryStore:
    s = MemoryStore()
    s.add("dms-primary", key("ocr-contract.tif"), (CORPUS / "ocr-contract.tif").read_bytes())
    s.add("dms-primary", key("meta.pdf"), pdf_with_secret())
    s.add("dms-primary", key("text-2p.pdf"), (CORPUS / "text-2p.pdf").read_bytes())
    return s


@pytest.fixture(scope="module")
def client(store: MemoryStore) -> TestClient:
    return TestClient(create_app(Settings(), store=store))


def ocr(client: TestClient, name: str) -> dict:
    res = client.post("/ocr", json={"source": source(name), "languages": "eng"})
    assert res.status_code == 200, res.text
    return res.json()["pages"][0]


def test_burned_words_vanish_from_text_and_pdf(client: TestClient, store: MemoryStore) -> None:
    before = ocr(client, "ocr-contract.tif")
    word = next(w for w in before["words"] if w["t"] == SECRET)
    assert SECRET in before["text"]
    box = {"page": 1, "x": word["x"], "y": word["y"], "w": word["w"], "h": word["h"]}
    res = client.post("/redact", json={"source": source("ocr-contract.tif"), "boxes": [box], "languages": "eng", "output": OUT})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["pageCount"] == 1 and body["burned"] == [1]
    assert body["key"] == cas_key(PREFIX, body["sha256"])
    page = body["pages"][0]
    assert SECRET not in page["text"].lower() and SECRET not in [w["t"].lower() for w in page["words"]]
    # The rest of the page is still read (a re-OCR of the burned raster, not an empty page).
    assert "undisputed invoices" in page["text"] and page["text"].split() == [w["t"] for w in page["words"]]
    pdf = store.get("dms-derived", body["key"])
    doc = pdfium.PdfDocument(pdf)
    try:
        assert len(doc) == 1
        assert doc[0].get_textpage().get_text_range().strip() == ""  # no text layer
        bitmap = doc[0].render(scale=300 / 72).to_pil().convert("L")
    finally:
        doc.close()
    # The box is solid black in the rendered page.
    cx, cy = int((box["x"] + box["w"] / 2) * bitmap.width), int((box["y"] + box["h"] / 2) * bitmap.height)
    assert bitmap.getpixel((cx, cy)) < 10


def test_metadata_annotations_and_attachments_are_stripped(client: TestClient, store: MemoryStore) -> None:
    src = store.get("dms-primary", key("meta.pdf"))
    # Pillow writes Info strings as UTF-16BE literals.
    utf16 = "SECRET-AUTHOR-4711".encode("utf-16-be")
    assert utf16 in src and "SECRET-TITLE-4711".encode("utf-16-be") in src
    res = client.post("/redact", json={"source": source("meta.pdf"), "boxes": [], "languages": "eng", "output": OUT})
    assert res.status_code == 200, res.text
    out = store.get("dms-derived", res.json()["key"])
    for marker in (b"SECRET-AUTHOR-4711", b"SECRET-TITLE-4711", utf16, "SECRET-TITLE-4711".encode("utf-16-be"), b"/Author", b"/Title", b"/Creator", b"/Producer", b"/CreationDate", b"/ModDate", b"<x:xmpmeta", b"/Metadata", b"/Annots", b"/EmbeddedFile", b"/Names", b"/OpenAction", b"/JavaScript"):
        assert marker not in out, marker
    assert not re.search(rb"/Font\b", out)


def test_text_pdf_loses_its_text_layer(client: TestClient, store: MemoryStore) -> None:
    src = pdfium.PdfDocument(store.get("dms-primary", key("text-2p.pdf")))
    words = [w for w in src[0].get_textpage().get_text_range().split() if len(w) > 4]
    src.close()
    assert words
    res = client.post("/redact", json={"source": source("text-2p.pdf"), "boxes": [{"page": 2, "x": 0, "y": 0, "w": 1, "h": 1}], "languages": "eng", "output": OUT})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["pageCount"] == 2 and body["burned"] == [0, 1]
    assert body["pages"][1]["words"] == [] and body["pages"][1]["text"].strip() == ""
    doc = pdfium.PdfDocument(store.get("dms-derived", body["key"]))
    try:
        assert all(doc[i].get_textpage().get_text_range().strip() == "" for i in range(len(doc)))
    finally:
        doc.close()


def test_same_input_same_bytes(client: TestClient) -> None:
    body = {"source": source("ocr-contract.tif"), "boxes": [{"page": 1, "x": 0.1, "y": 0.1, "w": 0.2, "h": 0.05}], "languages": "eng", "output": OUT}
    a = client.post("/redact", json=body).json()
    b = client.post("/redact", json=body).json()
    assert a["sha256"] == b["sha256"]


def test_problems(client: TestClient) -> None:
    res = client.post("/redact", json={"source": source("ocr-contract.tif"), "boxes": [{"page": 3, "x": 0, "y": 0, "w": 0.1, "h": 0.1}], "output": OUT})
    assert res.status_code == 422 and res.json()["code"] == "LIMIT_EXCEEDED"
    res = client.post("/redact", json={"source": source("ocr-contract.tif"), "boxes": [{"page": 1, "x": 0.9, "y": 0, "w": 0.5, "h": 2}], "output": OUT})
    assert res.status_code == 422 and res.json()["code"] == "VALIDATION_FAILED"
    res = client.post("/redact", json={"source": {"bucket": "dms-primary", "key": key("nothere")}, "boxes": [], "output": OUT})
    assert res.status_code == 404
    res = client.post("/redact", json={"source": source("ocr-contract.tif"), "boxes": [], "languages": "deu", "output": OUT})
    assert res.status_code == 422 and res.json()["code"] == "UNSUPPORTED_LANGUAGE"


def test_many_boxes_fit_the_body_limit(client: TestClient) -> None:
    import json

    boxes = [{"page": 1, "x": 0.001 * (i % 900), "y": 0.0, "w": 0.0005, "h": 0.0005} for i in range(3000)]
    body = {"source": source("ocr-contract.tif"), "boxes": boxes, "languages": "eng", "output": OUT}
    assert len(json.dumps(body)) > Settings().max_body_bytes  # every other path would answer 413
    res = client.post("/redact", json=body)
    assert res.status_code == 200, res.text[:200]
