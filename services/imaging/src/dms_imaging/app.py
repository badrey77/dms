"""FastAPI application: /healthz, /inspect, /render, /to-pdf (T1.27), /text-layer (T3.20), /barcodes (T10.21), /redact (T11.20)."""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import tempfile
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
from . import ocr as ocrmod
from .models import (
    CleanedPage,
    CleanupRequest,
    CleanupResponse,
    EngineInfo,
    BarcodePage,
    BarcodesRequest,
    BarcodesResponse,
    DecodedBarcode,
    InspectedPage,
    InspectRequest,
    InspectResponse,
    ObjectRef,
    OcrPage,
    OcrRequest,
    OcrResponse,
    OcrWord,
    RedactRequest,
    RedactResponse,
    RenderedPage,
    RenderRequest,
    RenderResponse,
    TextLayerPage,
    TextLayerRequest,
    TextLayerResponse,
    StoredPdf,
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

    def __init__(self, app: ASGIApp, max_bytes: int, path_limits: dict[str, int] | None = None) -> None:
        self.app = app
        self.max_bytes = max_bytes
        #: Per-path limits: /redact carries up to 5000 boxes.
        self.path_limits = path_limits or {}

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        limit = self.path_limits.get(scope.get("path", ""), self.max_bytes)
        headers = dict(scope.get("headers") or [])
        declared = headers.get(b"content-length")
        if declared is not None and declared.isdigit() and int(declared) > limit:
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
            if received > limit:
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
        limit = self.path_limits.get(scope.get("path", ""), self.max_bytes)
        response = problem(413, "PAYLOAD_TOO_LARGE", "Request body too large", f"limit is {limit} bytes")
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

    async def run(fn: Callable[[], T], *, locked: bool = True, timeout: int | None = None) -> T:
        """Runs blocking work in the threadpool under the request budget; maps engine errors to problems.

        The work runs under ENGINE_LOCK: pdfium is not thread-safe, and two requests rendering at once in the
        threadpool crashed the worker process (lazy thumbnails of a 120-page rail, Phase 3). Parallelism comes from
        the uvicorn worker processes (WEB_CONCURRENCY)."""
        try:
            budget = timeout or settings.request_timeout_seconds
            return await asyncio.wait_for(run_in_threadpool(serialized(fn) if locked else fn), timeout=budget)
        except asyncio.TimeoutError as e:
            raise ProblemError(504, "TIMEOUT", "Processing took too long", f"budget {timeout or settings.request_timeout_seconds}s") from e
        except ocrmod.UnsupportedLanguage as e:
            raise ProblemError(422, "UNSUPPORTED_LANGUAGE", "OCR language not available", str(e)) from e
        except ocrmod.OcrUnavailable as e:
            raise ProblemError(503, "OCR_UNAVAILABLE", "OCR engine unavailable", str(e)) from e
        except ocrmod.OcrFailed as e:
            raise ProblemError(500, "OCR_FAILED", "OCR failed", str(e)) from e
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

    app.add_middleware(
        BodyLimitMiddleware,
        max_bytes=settings.max_body_bytes,
        path_limits={"/redact": max(settings.max_body_bytes, 1024 * 1024)},
    )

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

    @app.post("/barcodes", response_model=BarcodesResponse)
    async def barcodes(req: BarcodesRequest) -> BarcodesResponse:
        if req.pages is not None and len(req.pages) > settings.max_pages_per_request:
            raise ProblemError(
                422, "LIMIT_EXCEEDED", "Too many pages requested", f"at most {settings.max_pages_per_request} pages per request"
            )

        def work() -> BarcodesResponse:
            import zxingcpp  # imported lazily: the other endpoints do not need it

            tmp, doc = open_source(req.source)
            with tmp, doc:
                out: list[BarcodePage] = []
                for page_no in eng.iter_pages(req.pages, doc.page_count, settings.max_pages_per_request):
                    image = eng.pil_from_vips(doc.render_raster(page_no, 200))
                    found = [
                        DecodedBarcode(text=r.text, format=str(r.format.name))
                        for r in zxingcpp.read_barcodes(image)
                        if r.valid and r.text
                    ]
                    out.append(BarcodePage(pageNo=page_no, barcodes=found))
                return BarcodesResponse(format=doc.format, pageCount=doc.page_count, pages=out, engine=_engine())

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

    @app.post("/text-layer", response_model=TextLayerResponse, response_model_exclude_none=True)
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
                            words=[TextWord(t=w.t, x=w.x, y=w.y, w=w.w, h=w.h, d=w.d) for w in t.words],
                            truncated=t.truncated,
                            dir=t.dir,
                        )
                    )
                return TextLayerResponse(format=doc.format, pageCount=doc.page_count, pages=out, engine=_engine())

        return await run(work)

    # ---- cleanup and OCR (T8.20, T8.24): heavy work runs outside ENGINE_LOCK, which only guards pdfium calls ----

    fault_flag = "/tmp/dms-imaging-ocr-disabled"

    def check_fault_flag() -> None:
        """Demo hook (`pnpm demo:break-sidecar`): with IMAGING_ALLOW_FAULT_FLAG=1, the file `fault_flag` makes /ocr fail."""
        if os.environ.get("IMAGING_ALLOW_FAULT_FLAG") == "1" and os.path.exists(fault_flag):
            raise ocrmod.OcrUnavailable("OCR disabled by fault flag")

    @app.post("/cleanup", response_model=CleanupResponse)
    async def cleanup(req: CleanupRequest) -> CleanupResponse:
        import pypdfium2 as pdfium

        deadline = time.monotonic() + settings.ocr_timeout_seconds

        def work() -> CleanupResponse:
            with ENGINE_LOCK:
                tmp, doc = open_source(req.source)
            try:
                if doc.page_count > settings.max_cleanup_pages:
                    raise eng.LimitExceeded(f"{doc.page_count} pages, cleanup takes at most {settings.max_cleanup_pages}")
                out_pdf = None
                pages: list[CleanedPage] = []
                with ENGINE_LOCK:
                    out_pdf = pdfium.PdfDocument.new()
                try:
                    for page_no in range(1, doc.page_count + 1):
                        if time.monotonic() > deadline:
                            raise TimeoutError("cleanup budget exceeded")
                        with ENGINE_LOCK:
                            gray = eng.pil_from_vips(doc.render_raster(page_no, settings.ocr_dpi))
                            size = doc.page_size(page_no)
                        rotated = 0
                        if req.rotate:
                            with tempfile.TemporaryDirectory(prefix="dms-cleanup-") as d:
                                probe = os.path.join(d, "p.png")
                                gray.save(probe, format="PNG", compress_level=1)
                                osd = ocrmod.detect_osd(probe, settings.tesseract_timeout_seconds)
                            if osd and osd.rotate and osd.orientation_confidence >= ocrmod.MIN_ORIENTATION_CONFIDENCE:
                                rotated = osd.rotate
                                gray = ocrmod.rotate_clockwise(gray, rotated)
                        angle = 0.0
                        if req.deskew:
                            gray, angle = ocrmod.deskew(gray)
                        if req.despeckle:
                            gray = ocrmod.despeckle(gray)
                        w_pt, h_pt = (size.height_pt, size.width_pt) if rotated in (90, 270) else (size.width_pt, size.height_pt)
                        with ENGINE_LOCK:
                            page = out_pdf.new_page(w_pt, h_pt)
                            image = pdfium.PdfImage.new(out_pdf)
                            bitmap = pdfium.PdfBitmap.from_pil(gray)
                            image.set_bitmap(bitmap)
                            bitmap.close()
                            image.set_matrix(pdfium.PdfMatrix().scale(w_pt, h_pt))
                            page.insert_obj(image)
                            page.gen_content()
                            page.close()
                        pages.append(CleanedPage(pageNo=page_no, deskewDeg=angle, rotatedDeg=rotated, despeckled=req.despeckle))
                    with ENGINE_LOCK:
                        buf = __import__("io").BytesIO()
                        out_pdf.save(buf)
                        data = eng._fixed_creation_date(buf.getvalue())
                finally:
                    with ENGINE_LOCK:
                        if out_pdf is not None:
                            out_pdf.close()
                stored = put_cas(get_store(), req.output.bucket, req.output.keyPrefix, data, "application/pdf")
                return CleanupResponse(
                    key=stored.key, sha256=stored.sha256, bytes=stored.bytes, pageCount=len(pages), pages=pages, engine=_engine()
                )
            finally:
                with ENGINE_LOCK:
                    doc.close()
                tmp.__exit__(None, None, None)

        return await run(work, locked=False, timeout=settings.ocr_timeout_seconds)

    @app.post("/ocr", response_model=OcrResponse)
    async def ocr(req: OcrRequest) -> OcrResponse:
        cap = settings.max_ocr_pages_per_request
        if req.pages is not None and len(req.pages) > cap:
            raise ProblemError(422, "LIMIT_EXCEEDED", "Too many pages requested", f"at most {cap} pages per request")
        if req.searchablePdf and req.output is None:
            raise ProblemError(422, "VALIDATION_FAILED", "searchablePdf needs an output prefix")
        if req.defaultLanguage == "auto":
            raise ProblemError(422, "VALIDATION_FAILED", "defaultLanguage must be a language spec, not auto")
        deadline = time.monotonic() + settings.ocr_timeout_seconds

        def work() -> OcrResponse:
            check_fault_flag()
            if req.languages != "auto":
                ocrmod.check_languages(req.languages)
            ocrmod.check_languages(req.defaultLanguage)
            with ENGINE_LOCK:
                tmp, doc = open_source(req.source)
            try:
                with ENGINE_LOCK:
                    page_nos = list(eng.iter_pages(req.pages, doc.page_count, cap))
                results: list[OcrPage] = []
                for page_no in page_nos:
                    if time.monotonic() > deadline:
                        raise TimeoutError("ocr budget exceeded")
                    with ENGINE_LOCK:
                        gray = eng.pil_from_vips(doc.render_raster(page_no, settings.ocr_dpi))
                    r = ocrmod.ocr_gray_page(
                        gray,
                        req.languages,
                        req.defaultLanguage,
                        req.autoRotate,
                        settings.max_words_per_page,
                        settings.max_text_chars_per_page,
                        settings.tesseract_timeout_seconds,
                    )
                    results.append(
                        OcrPage(
                            pageNo=page_no,
                            text=r.text,
                            words=[OcrWord(t=w.t, x=w.x, y=w.y, w=w.w, h=w.h, c=w.c, d=w.d) for w in r.words],
                            confidence=r.confidence,
                            dir=r.dir,
                            language=r.language,
                            script=r.script,
                            rotation=r.rotation,
                            lines=r.lines,
                            truncated=r.truncated,
                        )
                    )
                searchable = None
                if req.searchablePdf and req.output is not None:
                    languages = "+".join(dict.fromkeys(p for r in results for p in r.language.split("+"))) or req.defaultLanguage
                    searchable = _searchable_pdf(doc, tmp.path, page_nos, languages, req, settings, get_store())
                return OcrResponse(
                    format=doc.format,
                    pageCount=doc.page_count,
                    pages=results,
                    searchablePdf=searchable,
                    engine=EngineInfo(name="dms-imaging", version=f"{__version__};{ocrmod.tesseract_version()};{eng.engine_version()}"),
                )
            finally:
                with ENGINE_LOCK:
                    doc.close()
                tmp.__exit__(None, None, None)

        return await run(work, locked=False, timeout=settings.ocr_timeout_seconds)

    @app.post("/redact", response_model=RedactResponse)
    async def redact(req: RedactRequest) -> RedactResponse:
        """Burn-in (T11.20): see RedactRequest. Metadata, annotations, attachments and the text layer of the source never reach the output."""
        import io

        import pypdfium2 as pdfium
        from PIL import ImageDraw

        if req.defaultLanguage == "auto":
            raise ProblemError(422, "VALIDATION_FAILED", "defaultLanguage must be a language spec, not auto")
        deadline = time.monotonic() + settings.ocr_timeout_seconds

        def work() -> RedactResponse:
            check_fault_flag()
            if req.languages != "auto":
                ocrmod.check_languages(req.languages)
            ocrmod.check_languages(req.defaultLanguage)
            with ENGINE_LOCK:
                tmp, doc = open_source(req.source)
            try:
                count = doc.page_count
                if count > settings.max_cleanup_pages:
                    raise eng.LimitExceeded(f"{count} pages, redaction takes at most {settings.max_cleanup_pages}")
                for b in req.boxes:
                    if b.page > count:
                        raise eng.LimitExceeded(f"box on page {b.page}, the document has {count}")
                pages: list[OcrPage] = []
                burned: list[int] = []
                with ENGINE_LOCK:
                    out_pdf = pdfium.PdfDocument.new()
                try:
                    for page_no in range(1, count + 1):
                        if time.monotonic() > deadline:
                            raise TimeoutError("redaction budget exceeded")
                        with ENGINE_LOCK:
                            gray = eng.pil_from_vips(doc.render_raster(page_no, settings.ocr_dpi))
                            size = doc.page_size(page_no)
                        draw = ImageDraw.Draw(gray)
                        n = 0
                        for b in req.boxes:
                            if b.page != page_no:
                                continue
                            x0 = int(b.x * gray.width)
                            y0 = int(b.y * gray.height)
                            x1 = min(gray.width - 1, math.ceil((b.x + b.w) * gray.width))
                            y1 = min(gray.height - 1, math.ceil((b.y + b.h) * gray.height))
                            draw.rectangle([x0, y0, x1, y1], fill=0)
                            n += 1
                        burned.append(n)
                        r = ocrmod.ocr_gray_page(
                            gray,
                            req.languages,
                            req.defaultLanguage,
                            req.autoRotate,
                            settings.max_words_per_page,
                            settings.max_text_chars_per_page,
                            settings.tesseract_timeout_seconds,
                        )
                        pages.append(
                            OcrPage(
                                pageNo=page_no,
                                text=r.text,
                                words=[OcrWord(t=w.t, x=w.x, y=w.y, w=w.w, h=w.h, c=w.c, d=w.d) for w in r.words],
                                confidence=r.confidence,
                                dir=r.dir,
                                language=r.language,
                                script=r.script,
                                rotation=r.rotation,
                                lines=r.lines,
                                truncated=r.truncated,
                            )
                        )
                        with ENGINE_LOCK:
                            page = out_pdf.new_page(size.width_pt, size.height_pt)
                            image = pdfium.PdfImage.new(out_pdf)
                            bitmap = pdfium.PdfBitmap.from_pil(gray)
                            image.set_bitmap(bitmap)
                            bitmap.close()
                            image.set_matrix(pdfium.PdfMatrix().scale(size.width_pt, size.height_pt))
                            page.insert_obj(image)
                            page.gen_content()
                            page.close()
                    with ENGINE_LOCK:
                        buf = io.BytesIO()
                        out_pdf.save(buf)
                        data = eng._blank_info(eng._fixed_creation_date(buf.getvalue()))
                finally:
                    with ENGINE_LOCK:
                        out_pdf.close()
                stored = put_cas(get_store(), req.output.bucket, req.output.keyPrefix, data, "application/pdf")
                return RedactResponse(
                    key=stored.key,
                    sha256=stored.sha256,
                    bytes=stored.bytes,
                    pageCount=count,
                    burned=burned,
                    pages=pages,
                    engine=EngineInfo(name="dms-imaging", version=f"{__version__};{ocrmod.tesseract_version()};{eng.engine_version()}"),
                )
            finally:
                with ENGINE_LOCK:
                    doc.close()
                tmp.__exit__(None, None, None)

        return await run(work, locked=False, timeout=settings.ocr_timeout_seconds)

    return app


def _searchable_pdf(
    doc: eng.Document, src_path: str, page_nos: list[int], languages: str, req: OcrRequest, settings: Settings, store: ObjectStore
) -> StoredPdf:
    """ocrmypdf over the source (images are wrapped to PDF first). Output is a plain PDF (no PDF/A: no Ghostscript rewrite)."""
    import ocrmypdf

    assert req.output is not None
    with tempfile.TemporaryDirectory(prefix="dms-ocrpdf-") as d:
        src = os.path.join(d, "in.pdf")
        if doc.format == "pdf":
            with open(src_path, "rb") as f, open(src, "wb") as g:
                g.write(f.read())
        else:
            with ENGINE_LOCK:
                data = doc.to_pdf()
            with open(src, "wb") as g:
                g.write(data)
        out = os.path.join(d, "out.pdf")
        try:
            ocrmypdf.ocr(
                src,
                out,
                language=languages.split("+"),
                pages=",".join(str(p) for p in page_nos),
                skip_text=True,
                rotate_pages=req.autoRotate,
                output_type="pdf",
                optimize=0,
                jobs=1,
                progress_bar=False,
                tesseract_timeout=settings.tesseract_timeout_seconds,
            )
        except Exception as e:  # noqa: BLE001 - ocrmypdf raises a family of exit-code exceptions
            raise ocrmod.OcrFailed(f"ocrmypdf: {e}") from e
        with open(out, "rb") as f:
            blob = f.read()
    stored = put_cas(store, req.output.bucket, req.output.keyPrefix, blob, "application/pdf")
    return StoredPdf(key=stored.key, sha256=stored.sha256, bytes=stored.bytes)


app = create_app()
