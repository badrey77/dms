from __future__ import annotations

import re

import pytest
from fastapi.testclient import TestClient

from dms_imaging.app import create_app
from dms_imaging.settings import Settings

TENANT = "0190a8e2-7c4b-7def-8abc-00000000000a"
TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
TRACEPARENT = f"00-{TRACE_ID}-00f067aa0ba902b7-01"


@pytest.fixture()
def client() -> TestClient:
    return TestClient(create_app(Settings(max_body_bytes=2048, max_pages_per_request=3)))


def render_body(**overrides):
    body = {
        "source": {"bucket": "dms-primary", "key": f"tenants/{TENANT}/sha256/ab/cd/{'ab' * 32}"},
        "preset": "view",
        "output": {"bucket": "dms-derived", "keyPrefix": f"tenants/{TENANT}/renditions/v1"},
    }
    body.update(overrides)
    return body


def test_healthz(client: TestClient) -> None:
    res = client.get("/healthz")
    assert res.status_code == 200
    assert res.json() == {"status": "ok", "service": "imaging", "version": "0.1.0"}


def test_render_is_a_validated_501_stub(client: TestClient) -> None:
    res = client.post("/render", json=render_body(pages=[1, 2]))
    assert res.status_code == 501
    assert res.headers["content-type"] == "application/problem+json"
    assert res.json()["code"] == "NOT_IMPLEMENTED"


@pytest.mark.parametrize(
    "overrides",
    [
        {"preset": "huge"},
        {"pages": [0]},
        {"source": {"bucket": "dms-primary", "key": "sha256/ab/cd/x"}},  # not tenant-scoped
        {"output": {"bucket": "Bad_Bucket", "keyPrefix": f"tenants/{TENANT}/x"}},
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
