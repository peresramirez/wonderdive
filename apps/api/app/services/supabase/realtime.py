"""Supabase Realtime broadcast emitter (`emit(lesson_id, event)`) for background jobs and routes.

Why HTTP broadcast (`docs/architecture.md` §10):
- Long-lived WebSockets on FastAPI Cloud are not verified; Supabase Realtime's REST broadcast endpoint
  (`POST <SUPABASE_URL>/realtime/v1/api/broadcast`) fans out events to all subscribed browsers on
  channel `lesson:{lesson_id}` with zero persistent WebSocket state on the API server.
- Every emitted payload is strictly validated against `app.models.RealtimeEventAdapter` first.
"""
from __future__ import annotations

import logging
import re
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any

import httpx
from pydantic import ValidationError

from app.core.config import Settings, get_settings, redact_secrets
from app.models.events import RealtimeEvent, RealtimeEventAdapter
from app.services.supabase.client import (
    SupabaseError,
    SupabaseNotConfiguredError,
    is_supabase_configured,
    resolve_supabase_credentials,
)

logger = logging.getLogger("app.services.supabase.realtime")

_SAFE_LESSON_ID_RE = re.compile(r"^[A-Za-z0-9._\-]{1,128}$")
_captured_events_ctx: ContextVar[list[tuple[str, dict[str, Any]]] | None] = ContextVar(
    "supabase_captured_events", default=None
)
_transport_override_ctx: ContextVar[httpx.AsyncBaseTransport | None] = ContextVar(
    "supabase_realtime_transport", default=None
)


def lesson_channel_topic(lesson_id: str) -> str:
    """Build and validate the canonical Realtime topic `lesson:{lesson_id}` (`docs/api.md`)."""
    raw = (lesson_id or "").strip()
    if raw.startswith("lesson:"):
        raw = raw[len("lesson:") :].strip()
    if not raw or not _SAFE_LESSON_ID_RE.match(raw):
        raise SupabaseError(
            "invalid_lesson_id",
            "lesson_id must be a non-empty identifier without control or path characters.",
            status=400,
        )
    return f"lesson:{raw}"


def serialize_realtime_event(
    event: RealtimeEvent | Mapping[str, Any],
) -> tuple[RealtimeEvent, dict[str, Any]]:
    """Validate `event` against `app.models.RealtimeEvent` and dump a JSON-ready payload."""
    try:
        validated = RealtimeEventAdapter.validate_python(event)
    except ValidationError as exc:
        parts = []
        for err in exc.errors()[:4]:
            loc = ".".join(str(x) for x in err.get("loc", ()))
            msg = str(err.get("msg", "Invalid event field"))
            parts.append(f"{loc}: {msg}" if loc else msg)
        summary = "; ".join(parts) or "Invalid realtime event payload."
        raise SupabaseError("invalid_realtime_event", summary, status=400) from None

    exclude_fields = {"at_ms"} if validated.at_ms is None else set()
    payload = validated.model_dump(mode="json", exclude=exclude_fields)
    return validated, payload


@contextmanager
def capture_emitted_events() -> Iterator[list[tuple[str, dict[str, Any]]]]:
    """Capture `(topic, payload)` pairs emitted within this context (helpful for job unit tests)."""
    sink: list[tuple[str, dict[str, Any]]] = []
    token = _captured_events_ctx.set(sink)
    try:
        yield sink
    finally:
        _captured_events_ctx.reset(token)


@contextmanager
def override_realtime_transport(transport: httpx.AsyncBaseTransport) -> Iterator[None]:
    """Override the HTTP transport used by `emit()` (for offline transport tests)."""
    token = _transport_override_ctx.set(transport)
    try:
        yield
    finally:
        _transport_override_ctx.reset(token)


async def emit(
    lesson_id: str,
    event: RealtimeEvent | Mapping[str, Any],
    *,
    private: bool = False,
    require_configured: bool = False,
    supabase_url: str | None = None,
    service_role_key: str | None = None,
    settings: Settings | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
    timeout_s: float = 10.0,
) -> dict[str, Any]:
    """Validate and broadcast `event` on Supabase Realtime channel `lesson:{lesson_id}`.

    Returns the validated JSON payload dictionary.
    When `SUPABASE_URL` is unset and `require_configured=False`, still validates `event` strictly
    (catching schema bugs in offline job tests) and skips the network call cleanly.
    """
    topic = lesson_channel_topic(lesson_id)
    validated, payload = serialize_realtime_event(event)

    sink = _captured_events_ctx.get()
    if sink is not None:
        sink.append((topic, payload))

    cfg = settings or get_settings()
    active_transport = transport or _transport_override_ctx.get()
    has_explicit_creds = bool(supabase_url and service_role_key)

    if not has_explicit_creds and not is_supabase_configured(cfg):
        if require_configured:
            raise SupabaseNotConfiguredError()
        logger.debug(
            "Supabase is not configured; validated realtime event %s for %s without network broadcast.",
            validated.type,
            topic,
        )
        return payload

    url, key = resolve_supabase_credentials(
        supabase_url=supabase_url,
        service_role_key=service_role_key,
        settings=cfg,
    )
    endpoint = f"{url}/realtime/v1/api/broadcast"
    envelope = {
        "messages": [
            {
                "topic": topic,
                "event": validated.type,
                "payload": payload,
                "private": private,
            }
        ]
    }
    headers = {
        "apikey": key,
        "Authorization": f"Bearer {key}",
        "Content-Type": "application/json",
    }

    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(timeout_s, connect=5.0),
            transport=active_transport,
        ) as http:
            response = await http.post(endpoint, json=envelope, headers=headers)
    except httpx.TimeoutException:
        raise SupabaseError(
            "realtime_timeout",
            f"Realtime broadcast for {validated.type} timed out.",
            status=504,
        ) from None
    except httpx.HTTPError as exc:
        raise SupabaseError(
            "realtime_network_error",
            f"Could not reach Supabase Realtime: {redact_secrets(str(exc))}",
            status=502,
        ) from None

    if response.status_code >= 400:
        detail = response.reason_phrase or f"HTTP {response.status_code}"
        try:
            err_json = response.json()
            if isinstance(err_json, dict):
                detail = str(err_json.get("error") or err_json.get("message") or detail)
        except ValueError:
            pass
        raise SupabaseError(
            "realtime_emit_failed",
            f"Realtime broadcast failed ({response.status_code}): {redact_secrets(detail)[:300]}",
            status=502,
        )

    return payload
