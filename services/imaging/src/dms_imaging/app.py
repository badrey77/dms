"""FastAPI application: /healthz, /inspect, /render, /to-pdf (T1.27), /text-layer (T3.20)."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import time
from typing import Any, Callable, TypeVar

from fastapi import FastAPI, Request
from starlette.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from . import __version__
from . import engine as eng
from .models import (
    EngineInfo,
    InspectedPage,
    InspectRequest,
    InspectResponse,
    ObjectRef,
    RenderedPage,
    RenderRequest,
    RenderResponse,
    TextLayerPage,
    TextLayerRequest,
    TextLayerResponse,
    TextWord,
    ToPdfRequest,
    ToPdfResponse,
)
from .settings import Settings
from .store import ObjectStore, S3Store, SourceNotFound, StorageUnavailable, TempSource, put_cas
from .tracing import continue_or_start, current_trace

logger = logging.getLogger("dms_imaging")

PROBLEM_JSON = "application/problem+json"
T = TypeVar("T")

#: pdfium (pypdfium2) is not thread-safe: every call into the engine in this process is serialized.
ENGINE_LOCK = threading.Lock()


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


class ProblemError(Exception):
    def __init__(self, status: int, code: str, title: str, detail: str | None = None) -> None:
        super().__init__(detail or title)
        self.status, self.code, self.title, self.detail = status, code, title, detail


def _engine() -> EngineInfo:
    return EngineInfo(name="dms-imaging", version=f"{__version__};{eng.engine_version()}")


def create_app(settings: Settings | None = None, store: ObjectStore | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    _store: list[ObjectStore] = [store] if store is not None else []

    def get_store() -> ObjectStore:
        if not _store:
            _store.append(S3Store.from_env())
        return _store[0]

    def open_source(src: ObjectRef) -> tuple[TempSource, eng.Document]:
        tmp = TempSource(get_store(), src.bucket, src.key, settings.max_source_bytes).__enter__()
        try:
            return tmp, eng.Document(tmp.path, settings)
        except BaseException:
            tmp.__exit__(None, None, None)
            raise

    def serialized(fn: Callable[[], T]) -> Callable[[], T]:
        def call() -> T:
            with ENGINE_LOCK:
                return fn()

        return call

    async def run(fn: Callable[[], T]) -> T:
        """Runs blocking work in the threadpool under the request budget; maps engine errors to problems.

        The work runs under ENGINE_LOCK: pdfium is not thread-safe, and two requests rendering at once in the
        threadpool crashed the worker process (lazy thumbnails of a 120-page rail, Phase 3). Parallelism comes from
        the uvicorn worker processes (WEB_CONCURRENCY)."""
        try:
            return await asyncio.wait_for(run_in_threadpool(serialized(fn)), timeout=settings.request_timeout_seconds)
        except asyncio.TimeoutError as e:
            raise ProblemError(504, "TIMEOUT", "Processing took too long", f"budget {settings.request_timeout_seconds}s") from e
        except SourceNotFound as e:
            raise ProblemError(404, "SOURCE_NOT_FOUND", "Source object not found", str(e)) from e
        except StorageUnavailable as e:
            raise ProblemError(503, "STORAGE_UNAVAILABLE", "Object storage unavailable", str(e)) from e
        except eng.UnsupportedType as e:
            raise ProblemError(415, "UNSUPPORTED_TYPE", "Unsupported file type", str(e)) from e
        except eng.LimitExceeded as e:
            raise ProblemError(422, "LIMIT_EXCEEDED", "Limit exceeded", str(e)) from e
        except (eng.CorruptFile, ValueError) as e:
            raise ProblemError(422, "CORRUPT_FILE", "The file could not be read", str(e)) from e
    app = FastAPI(
        title="DMS imaging sidecar",
        version=__version__,
        docs_url=None,
        redoc_url=None,
        openapi_url="/openapi.json",
    )
    app.state.settings = settings

    @app.exception_handler(ProblemError)
    async def problem_error(_: Request, exc: ProblemError) -> JSONResponse:
        return problem(exc.status, exc.code, exc.title, exc.detail)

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

    @app.post("/inspect", response_model=InspectResponse)
    async def inspect(req: InspectRequest) -> InspectResponse:
        def work() -> InspectResponse:
            tmp, doc = open_source(req.source)
            with tmp, doc:
                pages = [
                    InspectedPage(pageNo=i, widthPt=round(s.width_pt, 3), heightPt=round(s.height_pt, 3))
                    for i, s in ((i, doc.page_size(i)) for i in range(1, doc.page_count + 1))
                ]
                return InspectResponse(format=doc.format, pageCount=doc.page_count, pages=pages, engine=_engine())

        return await run(work)

    @app.post("/render", response_model=RenderResponse)
    async def render(req: RenderRequest) -> RenderResponse:
        if req.pages is not None and len(req.pages) > settings.max_pages_per_request:
            raise ProblemError(
                422, "LIMIT_EXCEEDED", "Too many pages requested", f"at most {settings.max_pages_per_request} pages per request"
            )

        def work() -> RenderResponse:
            tmp, doc = open_source(req.source)
            with tmp, doc:
                out: list[RenderedPage] = []
                for page_no in eng.iter_pages(req.pages, doc.page_count, settings.max_pages_per_request):
                    r = doc.render(page_no, req.preset)
                    stored = put_cas(get_store(), req.output.bucket, req.output.keyPrefix, r.data, "image/webp")
                    out.append(
                        RenderedPage(pageNo=page_no, key=stored.key, widthPx=r.width, heightPx=r.height, bytes=stored.bytes, sha256=stored.sha256)
                    )
                return RenderResponse(pageCount=doc.page_count, pages=out, engine=_engine())

        return await run(work)

    @app.post("/to-pdf", response_model=ToPdfResponse)
    async def to_pdf(req: ToPdfRequest) -> ToPdfResponse:
        def work() -> ToPdfResponse:
            tmp, doc = open_source(req.source)
            with tmp, doc:
                data = doc.to_pdf()
                stored = put_cas(get_store(), req.output.bucket, req.output.keyPrefix, data, "application/pdf")
                return ToPdfResponse(key=stored.key, sha256=stored.sha256, bytes=stored.bytes, pageCount=doc.page_count, engine=_engine())

        return await run(work)

    @app.post("/text-layer", response_model=TextLayerResponse)
    async def text_layer(req: TextLayerRequest) -> TextLayerResponse:
        cap = settings.max_text_pages_per_request
        if req.pages is not None and len(req.pages) > cap:
            raise ProblemError(422, "LIMIT_EXCEEDED", "Too many pages requested", f"at most {cap} pages per request")
        # wait_for() stops waiting at the budget but cannot stop the worker thread: the loop checks the
        # same deadline between pages so an abandoned request stops working too.
        deadline = time.monotonic() + settings.request_timeout_seconds

        def work() -> TextLayerResponse:
            tmp, doc = open_source(req.source)
            with tmp, doc:
                out: list[TextLayerPage] = []
                for page_no in eng.iter_pages(req.pages, doc.page_count, cap):
                    if time.monotonic() > deadline:
                        raise TimeoutError("text layer budget exceeded")
                    t = doc.text_layer(page_no, settings.max_words_per_page, settings.max_text_chars_per_page)
                    out.append(
                        TextLayerPage(
                            pageNo=page_no,
                            hasTextLayer=t.has_text_layer,
                            text=t.text,
                            words=[TextWord(t=w.t, x=w.x, y=w.y, w=w.w, h=w.h) for w in t.words],
                            truncated=t.truncated,
                        )
                    )
                return TextLayerResponse(format=doc.format, pageCount=doc.page_count, pages=out, engine=_engine())

        return await run(work)

    return app


app = create_app()
