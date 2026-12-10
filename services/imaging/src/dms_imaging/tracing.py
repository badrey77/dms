"""W3C Trace Context (traceparent) propagation, PIPE §2.6.

The worker sends `traceparent` with every sidecar call; the sidecar continues the trace with a new
span id, echoes the result in the response `traceparent` header, and logs the trace id. A full
OpenTelemetry SDK can replace this module later without changing the wire behaviour.
"""

from __future__ import annotations

import contextvars
import re
import secrets
from dataclasses import dataclass

_TRACEPARENT_RE = re.compile(r"^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$")


@dataclass(frozen=True)
class TraceContext:
    trace_id: str
    span_id: str
    parent_span_id: str | None
    flags: str

    @property
    def traceparent(self) -> str:
        return f"00-{self.trace_id}-{self.span_id}-{self.flags}"


current_trace: contextvars.ContextVar[TraceContext | None] = contextvars.ContextVar("current_trace", default=None)


def parse_traceparent(header: str | None) -> tuple[str, str, str] | None:
    """Returns (trace_id, parent_id, flags) or None when absent or invalid (spec §3.2.2)."""
    if not header:
        return None
    m = _TRACEPARENT_RE.match(header.strip().lower())
    if not m:
        return None
    version, trace_id, parent_id, flags, rest = m.groups()
    if version == "ff":
        return None
    if version == "00" and rest:
        return None
    if trace_id == "0" * 32 or parent_id == "0" * 16:
        return None
    return trace_id, parent_id, flags


def continue_or_start(header: str | None) -> TraceContext:
    """Continue the caller's trace with a fresh span, or start a new sampled trace."""
    parsed = parse_traceparent(header)
    span_id = secrets.token_hex(8)
    if parsed:
        trace_id, parent_id, flags = parsed
        return TraceContext(trace_id=trace_id, span_id=span_id, parent_span_id=parent_id, flags=flags)
    return TraceContext(trace_id=secrets.token_hex(16), span_id=span_id, parent_span_id=None, flags="01")
