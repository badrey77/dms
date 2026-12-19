from __future__ import annotations

import hashlib
from typing import Any
import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from dms_imaging.app import create_app
from dms_imaging.settings import Settings
from dms_imaging.store import MemoryStore, cas_key

CORPUS = Path(__file__).parent / "corpus"

TENANT = "0190a8e2-7c4b-7def-8abc-00000000000a"
TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
TRACEPARENT = f"00-{TRACE_ID}-00f067aa0ba902b7-01"


PREFIX = f"tenants/{TENANT}"


def src_key(name: str) -> str:
    return f"{PREFIX}/sha256/ab/cd/{hashlib.sha256(name.encode()).hexdigest()}"


@pytest.fixture()
def store() -> MemoryStore:
    s = MemoryStore()
    for f in CORPUS.iterdir():
        if f.is_file() and f.suffix not in (".py", ".json"):
            s.add("dms-primary", src_key(f.name), f.read_bytes())
    return s


@pytest.fixture()
def client(store: MemoryStore) -> TestClient:
    return TestClient(create_app(Settings(max_body_bytes=2048, max_pages_per_request=3), store=store))


def render_body(**overrides):
    body = {
        "source": {"bucket": "dms-primary", "key": f"tenants/{TENANT}/sha256/ab/cd/{'ab' * 32}"},
        "preset": "view",
        "output": {"bucket": "dms-derived", "keyPrefix": PREFIX},
    }
    body.update(overrides)
    return body


def test_healthz(client: TestClient) -> None:
    res = client.get("/healthz")
    assert res.status_code == 200
    assert res.json() == {"status": "ok", "service": "imaging", "version": "0.1.0"}


def test_inspect(client: TestClient) -> None:
    res = client.post("/inspect", json={"source": {"bucket": "dms-primary", "key": src_key("invoice-3p.pdf")}})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["format"] == "pdf"
    assert body["pageCount"] == 3
    assert body["pages"][0] == {"pageNo": 1, "widthPt": 595.0, "heightPt": 842.0}
    assert body["engine"]["name"] == "dms-imaging"


def test_barcodes_lists_every_requested_page_even_without_codes(client: TestClient) -> None:
    # The corpus has no barcode: the endpoint answers one (empty) entry per page. Decoding itself is zxing-cpp's job.
    res = client.post("/barcodes", json={"source": {"bucket": "dms-primary", "key": src_key("invoice-3p.pdf")}, "pages": [1, 3]})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["pageCount"] == 3
    assert [p["pageNo"] for p in body["pages"]] == [1, 3]
    assert all(p["barcodes"] == [] for p in body["pages"])


def test_barcodes_refuses_too_many_pages(client: TestClient) -> None:
    res = client.post("/barcodes", json={"source": {"bucket": "dms-primary", "key": src_key("invoice-3p.pdf")}, "pages": [1, 2, 3, 4]})
    assert res.status_code == 422
    assert res.json()["code"] == "LIMIT_EXCEEDED"


def test_render_writes_content_addressed_webp(client: TestClient, store: MemoryStore) -> None:
    body = render_body(source={"bucket": "dms-primary", "key": src_key("invoice-3p.pdf")}, pages=[1, 3])
    res = client.post("/render", json=body)
    assert res.status_code == 200, res.text
    out = res.json()
    assert out["pageCount"] == 3
    assert [p["pageNo"] for p in out["pages"]] == [1, 3]
    for p in out["pages"]:
        data = store.get("dms-derived", p["key"])
        assert hashlib.sha256(data).hexdigest() == p["sha256"]
        assert p["key"] == cas_key(PREFIX, p["sha256"])
        assert data[:4] == b"RIFF" and data[8:12] == b"WEBP"
        assert (p["widthPx"], p["heightPx"]) == (1240, 1755)
    # Replays are idempotent: same keys, nothing rewritten.
    puts = store.puts
    assert client.post("/render", json=body).json()["pages"] == out["pages"]
    assert store.puts == puts


def test_render_all_pages_of_a_multipage_tiff(client: TestClient) -> None:
    res = client.post("/render", json=render_body(source={"bucket": "dms-primary", "key": src_key("multipage.tif")}, preset="thumb"))
    assert res.status_code == 200, res.text
    assert [p["pageNo"] for p in res.json()["pages"]] == [1, 2, 3]


def test_to_pdf(client: TestClient, store: MemoryStore) -> None:
    res = client.post("/to-pdf", json={"source": {"bucket": "dms-primary", "key": src_key("scan.png")}, "output": {"bucket": "dms-derived", "keyPrefix": PREFIX}})
    assert res.status_code == 200, res.text
    out = res.json()
    assert out["pageCount"] == 1
    assert store.get("dms-derived", out["key"]).startswith(b"%PDF-")


@pytest.mark.parametrize(
    ("name", "status", "code"),
    [
        ("zip-bomb.zip", 415, "UNSUPPORTED_TYPE"),
        ("pixel-bomb.png", 422, "LIMIT_EXCEEDED"),
        ("truncated.pdf", 422, "CORRUPT_FILE"),
        ("missing.pdf", 404, "SOURCE_NOT_FOUND"),
    ],
)
def test_render_errors_are_problems(client: TestClient, name: str, status: int, code: str) -> None:
    res = client.post("/render", json=render_body(source={"bucket": "dms-primary", "key": src_key(name)}))
    assert res.status_code == status, res.text
    assert res.headers["content-type"] == "application/problem+json"
    assert res.json()["code"] == code


def test_render_page_out_of_range(client: TestClient) -> None:
    res = client.post("/render", json=render_body(source={"bucket": "dms-primary", "key": src_key("scan.png")}, pages=[2]))
    assert res.status_code == 422
    assert res.json()["code"] == "LIMIT_EXCEEDED"


def test_pdf_to_pdf_is_unsupported(client: TestClient) -> None:
    res = client.post("/to-pdf", json={"source": {"bucket": "dms-primary", "key": src_key("invoice-3p.pdf")}, "output": {"bucket": "dms-derived", "keyPrefix": PREFIX}})
    assert res.status_code == 415


@pytest.mark.parametrize(
    "overrides",
    [
        {"preset": "huge"},
        {"pages": [0]},
        {"source": {"bucket": "dms-primary", "key": "sha256/ab/cd/x"}},  # not tenant-scoped
        {"output": {"bucket": "Bad_Bucket", "keyPrefix": PREFIX}},
        {"output": {"bucket": "dms-derived", "keyPrefix": f"{PREFIX}/renditions"}},  # not a tenant root
        {"unexpected": True},
    ],
)
def test_render_rejects_invalid_requests(client: TestClient, overrides) -> None:
    res = client.post("/render", json=render_body(**overrides))
    assert res.status_code == 422
    assert res.json()["code"] == "VALIDATION_FAILED"
    assert res.json()["errors"]


def test_page_cap(client: TestClient) -> None:
    res = client.post("/render", json=render_body(pages=[1, 2, 3, 4]))
    assert res.status_code == 422
    assert res.json()["code"] == "LIMIT_EXCEEDED"


def test_body_cap(client: TestClient) -> None:
    res = client.post("/render", content=b"{" + b" " * 4096 + b"}", headers={"content-type": "application/json"})
    assert res.status_code == 413
    assert res.json()["code"] == "PAYLOAD_TOO_LARGE"


def test_body_cap_without_content_length(client: TestClient) -> None:
    def chunks():
        for _ in range(10):
            yield b" " * 512

    res = client.post("/render", content=chunks(), headers={"content-type": "application/json"})
    assert res.status_code == 413


def test_traceparent_is_continued(client: TestClient) -> None:
    res = client.get("/healthz", headers={"traceparent": TRACEPARENT, "tracestate": "dms=1"})
    out = res.headers["traceparent"]
    assert re.fullmatch(rf"00-{TRACE_ID}-[0-9a-f]{{16}}-01", out)
    assert out != TRACEPARENT  # new span id
    assert res.headers["tracestate"] == "dms=1"


def test_trace_started_when_missing_or_invalid(client: TestClient) -> None:
    for header in (None, "garbage", f"00-{'0' * 32}-00f067aa0ba902b7-01"):
        headers = {"traceparent": header} if header else {}
        out = client.get("/healthz", headers=headers).headers["traceparent"]
        assert re.fullmatch(r"00-[0-9a-f]{32}-[0-9a-f]{16}-01", out)
        assert "0" * 32 not in out


def test_concurrent_renders_and_text_layers_are_safe(client: TestClient) -> None:
    """pdfium is not thread-safe: parallel requests (a thumbnail rail rendering lazily, Phase 3) crashed the worker
    process before the engine lock. Many renders and text layers at once must all succeed with stable results."""
    from concurrent.futures import ThreadPoolExecutor

    def one(i: int) -> tuple[int, Any]:
        name = ("invoice-3p.pdf", "text-2p.pdf", "rotated.pdf")[i % 3]
        src = {"bucket": "dms-primary", "key": src_key(name)}
        if i % 2:
            r = client.post("/text-layer", json={"source": src})
            return r.status_code, [p["text"] for p in r.json()["pages"]]
        r = client.post("/render", json=render_body(source=src, preset="thumb", pages=[1]))
        return r.status_code, r.json()["pages"][0]["sha256"]

    with ThreadPoolExecutor(max_workers=12) as pool:
        results = list(pool.map(one, range(48)))
    assert all(status == 200 for status, _ in results)
    # Same input, same output, whatever ran next to it.
    for i in range(6):
        assert len({repr(results[j][1]) for j in range(i, 48, 6)}) == 1
