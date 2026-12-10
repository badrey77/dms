"""FastAPI application: /healthz, /render (stub until T1.27)."""

from __future__ import annotations

import json
import logging
import time
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from . import __version__
from .models import RenderRequest
from .settings import Settings
from .tracing import continue_or_start, current_trace

logger = logging.getLogger("dms_imaging")

PROBLEM_JSON = "application/problem+json"


def problem(status: int, code: str, title: str, detail: str | None = None, **extra: Any) -> JSONResponse:
    """RFC 9457 problem details, same shape as the API (CONC §4)."""
    body: dict[str, Any] = {"type": "about:blank", "title": title, "status": status, "code": code}
    if detail:
        body["detail"] = detail
    body.update(extra)
    return JSONResponse(body, status_code=status, media_type=PROBLEM_JSON)


class BodyLimitMiddleware:
    """Rejects bodies above `max_bytes` (413) before they are buffered: sidecar requests only carry keys."""

    def __init__(self, app: ASGIApp, max_bytes: int) -> None:
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = dict(scope.get("headers") or [])
        declared = headers.get(b"content-length")
        if declared is not None and declared.isdigit() and int(declared) > self.max_bytes:
            await self._reject(scope, receive, send)
            return
        # Requests are small JSON documents: buffer up to the limit, then replay to the app.
        chunks: list[bytes] = []
        received = 0
        more = True
        while more:
            message = await receive()
            if message["type"] != "http.request":
                return
            body = message.get("body", b"")
            received += len(body)
            if received > self.max_bytes:
                await self._reject(scope, receive, send)
                return
            chunks.append(body)
            more = message.get("more_body", False)
        replayed = False

        async def replay() -> Message:
            nonlocal replayed
            if not replayed:
                replayed = True
                return {"type": "http.request", "body": b"".join(chunks), "more_body": False}
            return await receive()

        await self.app(scope, replay, send)

    async def _reject(self, scope: Scope, receive: Receive, send: Send) -> None:
        response = problem(413, "PAYLOAD_TOO_LARGE", "Request body too large", f"limit is {self.max_bytes} bytes")
        await response(scope, receive, send)


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    app = FastAPI(
        title="DMS imaging sidecar",
        version=__version__,
        docs_url=None,
        redoc_url=None,
        openapi_url="/openapi.json",
    )
    app.state.settings = settings

    @app.middleware("http")
    async def trace_and_log(request: Request, call_next):  # type: ignore[no-untyped-def]
        ctx = continue_or_start(request.headers.get("traceparent"))
        token = current_trace.set(ctx)
        started = time.perf_counter()
        status = 500
        try:
            response = await call_next(request)
            status = response.status_code
            response.headers["traceparent"] = ctx.traceparent
            if "tracestate" in request.headers:
                response.headers["tracestate"] = request.headers["tracestate"]
            return response
        finally:
            if request.url.path != "/healthz":
                logger.info(
                    json.dumps(
                        {
                            "msg": "request",
                            "method": request.method,
                            "path": request.url.path,
                            "status": status,
                            "durationMs": round((time.perf_counter() - started) * 1000, 1),
                            "traceId": ctx.trace_id,
                            "spanId": ctx.span_id,
                        }
                    )
                )
            current_trace.reset(token)

    app.add_middleware(BodyLimitMiddleware, max_bytes=settings.max_body_bytes)

    @app.exception_handler(RequestValidationError)
    async def validation_error(_: Request, exc: RequestValidationError) -> JSONResponse:
        errors = [
            {"path": "/".join(str(p) for p in e.get("loc", ())[1:]), "message": e.get("msg", "")} for e in exc.errors()
        ]
        return problem(422, "VALIDATION_FAILED", "Invalid request", errors=errors)

    @app.get("/healthz")
    async def healthz() -> dict[str, Any]:
        return {"status": "ok", "service": "imaging", "version": __version__}

    @app.post("/render", status_code=200)
    async def render(req: RenderRequest) -> JSONResponse:
        if req.pages is not None and len(req.pages) > settings.max_pages_per_request:
            return problem(
                422,
                "LIMIT_EXCEEDED",
                "Too many pages requested",
                f"at most {settings.max_pages_per_request} pages per request",
            )
        return problem(501, "NOT_IMPLEMENTED", "Rendering is not implemented yet", "arrives with T1.27 (pypdfium2/pyvips)")

    return app


app = create_app()
