"""Structured backend interaction & request logging (`fastapi cloud logs` JSON lines).

Provides:
- `InteractionLogMiddleware`: one JSON line per HTTP request (`req_id`, `X-Request-Id`, `method`,
  `route` template, `status`, `ms`, `lesson_id`/`job_id` from path params, short-hashed `user`,
  `client = "web" | "unknown"`), skipping `/health` and `/v1/health` noise at `INFO`.
- `log_event(stage, **fields)`: emits one structured JSON line carrying `req_id`, `job_id`, and
  `lesson_id` from `contextvars`, truncating user text to 60 safe chars + character length,
  stripping keys/tokens/emails/audio, and formatting exceptions through the redaction filter.
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
from contextvars import ContextVar, Token
from datetime import UTC, datetime
import hashlib
import hmac
import json
import logging
import math
import os
import re
import secrets
import threading
import time
from typing import Any, Literal
import uuid

from starlette.routing import Match
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.config import DEFAULT_WEB_ORIGINS, get_settings
from app.core.errors import request_id_ctx
from app.core.jobs import current_job
from app.core.logging import (
    INTERACTION_LOGGER_NAME,
    USER_TEXT_MAX_CHARS,
    _active_bearer_token_ctx,
    configure_logging,
    format_logged_error,
    redact_sensitive_text,
    resolve_log_level,
    safe_log,
    summarize_user_text,
)

CLIENT_REQUEST_ID_HEADER = "X-Request-Id"
VALID_CLIENT_REQ_ID_RE = re.compile(r"^[A-Za-z0-9-]{8,64}$")

req_id_ctx: ContextVar[str] = ContextVar("interaction_req_id", default="")
job_id_ctx: ContextVar[str] = ContextVar("interaction_job_id", default="")
lesson_id_ctx: ContextVar[str] = ContextVar("interaction_lesson_id", default="")
_active_scope_ctx: ContextVar[Scope | None] = ContextVar("interaction_active_scope", default=None)

_HEALTH_PATHS: frozenset[str] = frozenset({"/health", "/v1/health"})

_FORBIDDEN_FIELD_KEYS: frozenset[str] = frozenset(
    {
        "token",
        "access_token",
        "refresh_token",
        "id_token",
        "jwt",
        "bearer",
        "authorization",
        "api_key",
        "apikey",
        "secret",
        "password",
        "service_role_key",
        "anon_key",
        "jwt_secret",
        "db_password",
        "cookie",
        "set_cookie",
        "email",
        "user_email",
        "audio",
        "audio_bytes",
        "audio_b64",
        "raw_audio",
        "wav",
        "pcm",
    }
)

_USER_TEXT_KEYS: frozenset[str] = frozenset(
    {
        "text",
        "question",
        "prompt",
        "topic",
        "wish",
        "answer",
        "learner_answer",
        "utterance",
        "transcript",
        "query",
        "user_text",
        "display_name",
        "input",
    }
)

_IDENTIFIER_FIELD_LIMITS: dict[str, int] = {
    "error": 240,
    "error_type": 80,
    "route": 160,
    "env_id": 128,
    "environment_id": 128,
    "voice_id": 128,
    "part_key": 128,
    "quiz_id": 128,
    "slug": 128,
    "after_segment_id": 128,
    "model": 96,
    "source": 64,
    "substage": 64,
    "intent": 64,
    "action": 64,
    "outcome": 64,
    "status": 64,
    "method": 16,
    "client": 16,
}


def accept_or_generate_req_id(raw_header: str | None) -> str:
    """Accept caller `X-Request-Id` iff it matches `^[A-Za-z0-9-]{8,64}$`; else generate a fresh ID."""
    if isinstance(raw_header, str) and VALID_CLIENT_REQ_ID_RE.fullmatch(raw_header):
        return raw_header
    return uuid.uuid4().hex


_LOG_HASH_LOGGER = logging.getLogger(__name__)
_LOG_HASH_LOCK = threading.Lock()
_EPHEMERAL_LOG_HASH_KEY: bytes | None = None
_EPHEMERAL_LOG_HASH_WARNED = False


def _get_log_hash_key() -> bytes:
    """Return the server HMAC key for user log hashes (`LOG_HASH_SECRET`, or a random per-process key)."""
    global _EPHEMERAL_LOG_HASH_KEY, _EPHEMERAL_LOG_HASH_WARNED

    configured = os.environ.get("LOG_HASH_SECRET", "").strip()
    if configured:
        return configured.encode("utf-8")

    with _LOG_HASH_LOCK:
        if _EPHEMERAL_LOG_HASH_KEY is None:
            _EPHEMERAL_LOG_HASH_KEY = secrets.token_bytes(32)
        if not _EPHEMERAL_LOG_HASH_WARNED:
            _EPHEMERAL_LOG_HASH_WARNED = True
            _LOG_HASH_LOGGER.warning(
                "LOG_HASH_SECRET is not set; using an ephemeral per-process HMAC key for hashed user IDs."
            )
        return _EPHEMERAL_LOG_HASH_KEY


def hash_user_id(user_id: str | None) -> str | None:
    """Return a short 12-hex HMAC-SHA256 hash of `user_id` (never the raw UUID, email, or auth token)."""
    if not user_id or not isinstance(user_id, str):
        return None
    cleaned = user_id.strip()
    if not cleaned:
        return None
    return hmac.new(_get_log_hash_key(), cleaned.encode("utf-8"), hashlib.sha256).hexdigest()[:12]


def detect_client(
    headers: Mapping[str, str],
    web_origins: Sequence[str] = DEFAULT_WEB_ORIGINS,
) -> Literal["web", "unknown"]:
    """Classify the HTTP caller strictly as `'web'` or `'unknown'` without echoing raw header values."""
    explicit = headers.get("x-client", "").strip().lower()
    if explicit == "web":
        return "web"

    allowed = {o.strip().rstrip("/").lower() for o in web_origins if isinstance(o, str) and o.strip()}
    origin = headers.get("origin", "").strip().rstrip("/").lower()
    if origin and origin in allowed:
        return "web"

    if headers.get("sec-fetch-mode") or headers.get("sec-fetch-site"):
        return "web"

    referer = headers.get("referer", "").strip().lower()
    if referer and any(referer.startswith(o) for o in allowed):
        return "web"

    ua = headers.get("user-agent", "").lower()
    if "mozilla/" in ua:
        return "web"

    return "unknown"


def _extract_scope_ids(scope: Scope | None) -> tuple[str, str]:
    if not isinstance(scope, Mapping):
        return "", ""
    path_params = scope.get("path_params")
    if not isinstance(path_params, Mapping) or not path_params:
        return "", ""
    route_obj = scope.get("route")
    route_path = getattr(route_obj, "path", "") or ""
    raw_lesson = path_params.get("lesson_id")
    if raw_lesson is None and isinstance(route_path, str) and route_path.startswith("/v1/lessons/{id}"):
        raw_lesson = path_params.get("id")
    raw_job = path_params.get("job_id")
    return (
        str(raw_lesson).strip() if raw_lesson is not None else "",
        str(raw_job).strip() if raw_job is not None else "",
    )


def get_req_id() -> str:
    """Return the active `req_id` from `req_id_ctx` or `app.core.errors.request_id_ctx`."""
    return req_id_ctx.get() or request_id_ctx.get()


def get_job_id() -> str:
    """Return the active `job_id` from `job_id_ctx`, `current_job()`, or request `path_params`."""
    explicit = job_id_ctx.get()
    if explicit:
        return explicit
    job = current_job()
    if job is not None and job.id:
        return job.id
    _, scope_job = _extract_scope_ids(_active_scope_ctx.get())
    return scope_job


def get_lesson_id() -> str:
    """Return the active `lesson_id` from `lesson_id_ctx` or request `path_params`."""
    explicit = lesson_id_ctx.get()
    if explicit:
        return explicit
    scope_lesson, _ = _extract_scope_ids(_active_scope_ctx.get())
    return scope_lesson


class interaction_context:  # noqa: N801 - idiomatic sync/async context manager name
    """Bind `req_id`, `job_id`, and/or `lesson_id` into `contextvars` for a request or background job."""

    def __init__(
        self,
        *,
        req_id: str | None = None,
        job_id: str | None = None,
        lesson_id: str | None = None,
    ) -> None:
        self._req_id = req_id
        self._job_id = job_id
        self._lesson_id = lesson_id
        self._tokens: list[tuple[ContextVar[str], Token[str]]] = []

    def __enter__(self) -> "interaction_context":
        if self._req_id is not None:
            clean_rid = safe_log(redact_sensitive_text(self._req_id), max_len=64)
            self._tokens.append((req_id_ctx, req_id_ctx.set(clean_rid)))
            self._tokens.append((request_id_ctx, request_id_ctx.set(clean_rid)))
        if self._job_id is not None:
            clean_jid = safe_log(redact_sensitive_text(self._job_id), max_len=128)
            self._tokens.append((job_id_ctx, job_id_ctx.set(clean_jid)))
        if self._lesson_id is not None:
            clean_lid = safe_log(redact_sensitive_text(self._lesson_id), max_len=128)
            self._tokens.append((lesson_id_ctx, lesson_id_ctx.set(clean_lid)))
        return self

    def __exit__(self, *exc: Any) -> None:
        for var, tok in reversed(self._tokens):
            var.reset(tok)
        self._tokens.clear()

    async def __aenter__(self) -> "interaction_context":
        return self.__enter__()

    async def __aexit__(self, *exc: Any) -> None:
        self.__exit__(*exc)


bind_interaction_context = interaction_context


def _ensure_interaction_logger() -> logging.Logger:
    logger = logging.getLogger(INTERACTION_LOGGER_NAME)
    if not any(getattr(h, "_is_wonderdive_stdout_json", False) for h in logger.handlers):
        configure_logging()
    elif "LOG_LEVEL" in os.environ:
        target = resolve_log_level()
        if logger.level != target:
            logger.setLevel(target)
    return logger


def _sanitize_nested_value(value: Any, *, depth: int = 0) -> Any:
    if depth > 3:
        return "[truncated]"
    if value is None or isinstance(value, (bool, int)):
        return value
    if isinstance(value, float):
        return round(value, 3) if math.isfinite(value) else None
    if isinstance(value, (bytes, bytearray, memoryview)):
        return None
    if isinstance(value, BaseException):
        err_type, err_msg = format_logged_error(value)
        return {"error_type": err_type, "error": err_msg}
    if isinstance(value, str):
        return safe_log(redact_sensitive_text(value), max_len=USER_TEXT_MAX_CHARS)
    if isinstance(value, Mapping):
        out: dict[str, Any] = {}
        for idx, (k, v) in enumerate(value.items()):
            if idx >= 20:
                break
            key_str = safe_log(str(k), max_len=64)
            if key_str.lower() in _FORBIDDEN_FIELD_KEYS or isinstance(v, (bytes, bytearray, memoryview)):
                continue
            out[key_str] = _sanitize_nested_value(v, depth=depth + 1)
        return out
    if isinstance(value, (list, tuple, set)):
        items = [
            _sanitize_nested_value(item, depth=depth + 1)
            for item in list(value)[:20]
            if not isinstance(item, (bytes, bytearray, memoryview))
        ]
        return items
    return safe_log(redact_sensitive_text(str(value)), max_len=USER_TEXT_MAX_CHARS)


def _emit_json_entry(record_level: int, entry: dict[str, Any]) -> None:
    logger = _ensure_interaction_logger()
    serialized = json.dumps(entry, ensure_ascii=False, separators=(",", ":"))
    line = safe_log(redact_sensitive_text(serialized), max_len=8192)
    logger.log(record_level, line, extra={"is_json_line": True})


def log_event(
    stage: str,
    *,
    level: int | str = logging.INFO,
    **fields: Any,
) -> dict[str, Any]:
    """Emit one structured JSON stage log line carrying `req_id` / `job_id` from `contextvars`.

    Guarantees:
    - User text is never logged in full: length (`*_len` / `chars`) + first 60 chars via `safe_log()`.
    - Keys, tokens, JWTs, Bearer headers, emails, and audio bytes are stripped/dropped.
    - Exceptions (`err=exc` / `exc=exc` / `error=exc`) log `error_type` + redacted `error`.
    """
    rec_level = resolve_log_level(level) if isinstance(level, str) else int(level)
    now_iso = datetime.now(UTC).isoformat().replace("+00:00", "Z")

    explicit_req = fields.pop("req_id", None)
    explicit_job = fields.pop("job_id", None)
    explicit_lesson = fields.pop("lesson_id", None)

    rid = str(explicit_req).strip() if explicit_req else get_req_id()
    jid = str(explicit_job).strip() if explicit_job else get_job_id()
    lid = str(explicit_lesson).strip() if explicit_lesson else get_lesson_id()

    entry: dict[str, Any] = {
        "ts": now_iso,
        "level": logging.getLevelName(rec_level),
        "stage": safe_log(redact_sensitive_text(stage), max_len=64),
    }
    if rid:
        entry["req_id"] = safe_log(redact_sensitive_text(rid), max_len=64)
    if jid:
        entry["job_id"] = safe_log(redact_sensitive_text(jid), max_len=128)
    if lid:
        entry["lesson_id"] = safe_log(redact_sensitive_text(lid), max_len=128)

    for raw_key, val in fields.items():
        key = safe_log(str(raw_key), max_len=64)
        key_lower = key.lower()

        if key_lower in _FORBIDDEN_FIELD_KEYS:
            continue
        if isinstance(val, (bytes, bytearray, memoryview)):
            continue

        if isinstance(val, BaseException):
            err_type, err_msg = format_logged_error(val)
            entry["error_type"] = err_type
            entry["error"] = err_msg
            continue

        if key_lower in ("user_id", "userid"):
            entry["user"] = hash_user_id(str(val)) if val is not None else None
            continue
        if key_lower == "user" and val is not None and not isinstance(val, str):
            uid = getattr(val, "id", None)
            entry["user"] = hash_user_id(str(uid)) if uid else None
            continue

        if key_lower in _USER_TEXT_KEYS and val is not None:
            summary = summarize_user_text(val, max_chars=USER_TEXT_MAX_CHARS)
            len_key = f"{key}_len"
            if len_key not in fields and "chars" not in fields:
                entry[len_key] = summary["chars"]
            entry[key] = summary["preview"]
            continue

        if isinstance(val, str):
            cap = _IDENTIFIER_FIELD_LIMITS.get(key_lower)
            if cap is not None:
                entry[key] = safe_log(redact_sensitive_text(val), max_len=cap)
            else:
                if len(val) > USER_TEXT_MAX_CHARS and f"{key}_len" not in fields:
                    entry[f"{key}_len"] = len(val)
                entry[key] = safe_log(redact_sensitive_text(val), max_len=USER_TEXT_MAX_CHARS)
            continue

        entry[key] = _sanitize_nested_value(val)

    _emit_json_entry(rec_level, entry)
    return entry


def _resolve_route_template(scope: Scope) -> str:
    """Resolve the FastAPI/Starlette route template (never the raw untrusted URL path)."""
    matched_route = scope.get("route")
    route_path = getattr(matched_route, "path", None)
    if isinstance(route_path, str) and route_path:
        return route_path

    app_obj = scope.get("app")
    routes = getattr(app_obj, "routes", None)
    if routes:
        for route in routes:
            matches_fn = getattr(route, "matches", None)
            if not callable(matches_fn):
                continue
            try:
                match, _ = matches_fn(scope)
            except Exception:  # noqa: BLE001
                continue
            rpath = getattr(route, "path", None)
            if match in (Match.FULL, Match.PARTIAL) and isinstance(rpath, str) and rpath:
                return rpath

    return "unmatched"


class InteractionLogMiddleware:
    """ASGI middleware setting `X-Request-Id` and emitting one structured JSON line per HTTP request."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        t0 = time.perf_counter()
        headers_dict: dict[str, str] = {}
        for raw_k, raw_v in scope.get("headers") or ():
            k = raw_k.decode("latin-1", errors="ignore").lower()
            if k not in headers_dict:
                headers_dict[k] = raw_v.decode("latin-1", errors="ignore")

        req_id = accept_or_generate_req_id(headers_dict.get("x-request-id"))
        state = scope.setdefault("state", {})
        if isinstance(state, dict):
            state["request_id"] = req_id

        raw_auth = headers_dict.get("authorization", "")
        bearer_secret = ""
        if raw_auth.lower().startswith("bearer "):
            bearer_secret = raw_auth[7:].strip()

        tok_req = req_id_ctx.set(req_id)
        tok_err_req = request_id_ctx.set(req_id)
        tok_bearer = _active_bearer_token_ctx.set(bearer_secret)
        tok_scope = _active_scope_ctx.set(scope)

        status_code = 500
        unhandled_exc: BaseException | None = None
        req_id_bytes = req_id.encode("latin-1")

        async def _send_with_request_id(message: Message) -> None:
            nonlocal status_code
            if message.get("type") == "http.response.start":
                status_code = int(message.get("status", 200))
                existing_headers = [
                    (k, v)
                    for k, v in (message.get("headers") or [])
                    if k.lower() != b"x-request-id"
                ]
                existing_headers.append((b"x-request-id", req_id_bytes))
                message = {**message, "headers": existing_headers}
            await send(message)

        try:
            await self.app(scope, receive, _send_with_request_id)
        except Exception as exc:
            unhandled_exc = exc
            status_code = 500
            raise
        finally:
            try:
                ms = round((time.perf_counter() - t0) * 1000)
                route_template = _resolve_route_template(scope)
                raw_path = str(scope.get("path") or "")
                is_health = route_template in _HEALTH_PATHS or raw_path in _HEALTH_PATHS

                lesson_val, job_val = _extract_scope_ids(scope)

                state_obj = scope.get("state")
                state_user = state_obj.get("user") if isinstance(state_obj, Mapping) else getattr(state_obj, "user", None)
                raw_uid = getattr(state_user, "id", None)
                if raw_uid is None and isinstance(state_user, Mapping):
                    raw_uid = state_user.get("id")
                user_hash = hash_user_id(str(raw_uid)) if raw_uid else None

                try:
                    web_origins: Sequence[str] = get_settings().WEB_ORIGINS
                except Exception:  # noqa: BLE001
                    web_origins = DEFAULT_WEB_ORIGINS
                client_kind = detect_client(headers_dict, web_origins)

                if is_health and status_code < 400:
                    rec_level = logging.DEBUG
                elif status_code >= 500:
                    rec_level = logging.ERROR
                else:
                    rec_level = logging.INFO

                req_entry: dict[str, Any] = {
                    "ts": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
                    "level": logging.getLevelName(rec_level),
                    "stage": "http.request",
                    "req_id": safe_log(req_id, max_len=64),
                    "method": safe_log(scope.get("method", "GET"), max_len=16),
                    "route": safe_log(route_template, max_len=160),
                    "status": status_code,
                    "ms": ms,
                }
                if lesson_val:
                    req_entry["lesson_id"] = safe_log(redact_sensitive_text(lesson_val), max_len=128)
                if job_val:
                    req_entry["job_id"] = safe_log(redact_sensitive_text(job_val), max_len=128)
                req_entry["user"] = user_hash
                req_entry["client"] = client_kind

                if unhandled_exc is not None:
                    err_type, err_msg = format_logged_error(unhandled_exc)
                    req_entry["error_type"] = err_type
                    req_entry["error"] = err_msg

                _emit_json_entry(rec_level, req_entry)
            finally:
                _active_scope_ctx.reset(tok_scope)
                _active_bearer_token_ctx.reset(tok_bearer)
                request_id_ctx.reset(tok_err_req)
                req_id_ctx.reset(tok_req)


__all__ = [
    "CLIENT_REQUEST_ID_HEADER",
    "VALID_CLIENT_REQ_ID_RE",
    "InteractionLogMiddleware",
    "accept_or_generate_req_id",
    "bind_interaction_context",
    "detect_client",
    "get_job_id",
    "get_lesson_id",
    "get_req_id",
    "hash_user_id",
    "interaction_context",
    "job_id_ctx",
    "lesson_id_ctx",
    "log_event",
    "req_id_ctx",
]
