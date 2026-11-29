"""Safe logging helpers, PII/token/secret redaction, and JSON-lines stdout configuration."""
from __future__ import annotations

from contextvars import ContextVar
from datetime import UTC, datetime
import json
import logging
import os
import re
import sys
from typing import Any

from app.core.config import (
    SecretRedactingFilter,
    install_secret_log_filter,
    redact_secrets,
)

USER_TEXT_MAX_CHARS = 60
MAX_REDACT_INPUT_CHARS = 2048
INTERACTION_LOGGER_NAME = "app.interaction"

_CONTROL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029]+")
_BEARER_RE = re.compile(r"(?i)\bBearer[ \t]+[A-Za-z0-9._~+/=-]{4,}")
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b")
_KEY_TOKEN_RE = re.compile(
    r"(?:"
    r"AIza[0-9A-Za-z_-]{16,}"
    r"|AQ\.[0-9A-Za-z_-]{16,}"
    r"|\b(?:sk|pk|rk|sbp|sb_secret|sb_publishable|f13_esp|gsk|tvly|gd|grad|gradium|esp|tok|token)[-_][A-Za-z0-9_-]{8,}\b"
    r")"
)
_KV_SECRET_RE = re.compile(
    r"(?i)\b(access_token|refresh_token|id_token|api_key|apikey|secret|password|token)=([^\s&\"',;=]+)"
)
# Disjoint dot-separated labels + negative lookbehind -> zero nested/overlapping quantifiers.
_EMAIL_RE = re.compile(
    r"(?<![A-Za-z0-9._%+-])[A-Za-z0-9_%+-]{1,64}(?:\.[A-Za-z0-9_%+-]{1,64}){0,4}"
    r"@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,4}\b"
)
# Colon `:` and comma `,` are excluded from the MIME-parameter class so repeated `data:audio/...`
# without a comma never rescans quadratically (fixes CodeQL py/polynomial-redos).
_DATA_AUDIO_RE = re.compile(
    r"(?i)data:(?:audio|application/octet-stream)[A-Za-z0-9+/=.;_-]{0,64},[A-Za-z0-9+/=%_-]+"
)

_LEVEL_MAP: dict[str, int] = {
    "DEBUG": logging.DEBUG,
    "INFO": logging.INFO,
    "WARNING": logging.WARNING,
    "WARN": logging.WARNING,
    "ERROR": logging.ERROR,
    "CRITICAL": logging.CRITICAL,
}

# Holds the active HTTP request's raw Bearer token in memory ONLY so accidental echoes in errors get scrubbed.
_active_bearer_token_ctx: ContextVar[str] = ContextVar("active_bearer_token", default="")


def safe_log(value: object, *, max_len: int = 300) -> str:
    """Strip CR/LF, Unicode line separators, and control chars from untrusted values before logging."""
    if value is None:
        return ""
    raw = value if isinstance(value, str) else str(value)
    no_newlines = raw.replace("\r\n", " ").replace("\r", " ").replace("\n", " ")
    cleaned = _CONTROL_CHARS_RE.sub(" ", no_newlines)
    if max_len > 0 and len(cleaned) > max_len:
        cleaned = cleaned[:max_len]
    return cleaned.replace("\r", " ").replace("\n", " ")


def redact_sensitive_text(text: str, *, max_input_chars: int = MAX_REDACT_INPUT_CHARS) -> str:
    """Redact configured secrets, Bearer/JWT/API tokens, email addresses, and inline audio URIs."""
    if not text:
        return ""
    bounded = text[:max_input_chars] if max_input_chars > 0 and len(text) > max_input_chars else text
    out = redact_secrets(bounded)
    active_tok = _active_bearer_token_ctx.get()
    if active_tok and len(active_tok) >= 6 and active_tok in out:
        out = out.replace(active_tok, "[REDACTED]")
    lower_probe = out.lower()
    if "data:" in lower_probe:
        out = _DATA_AUDIO_RE.sub("[REDACTED]", out)
    if "bearer" in lower_probe:
        out = _BEARER_RE.sub("Bearer [REDACTED]", out)
    if "eyj" in lower_probe:
        out = _JWT_RE.sub("[REDACTED]", out)
    out = _KEY_TOKEN_RE.sub("[REDACTED]", out)
    if "=" in out:
        out = _KV_SECRET_RE.sub(r"\1=[REDACTED]", out)
    if "@" in out:
        out = _EMAIL_RE.sub("[REDACTED]", out)
    return out


def summarize_user_text(
    value: object,
    *,
    max_chars: int = USER_TEXT_MAX_CHARS,
) -> dict[str, Any]:
    """Summarize untrusted user text as exact character length + first `max_chars` (60) via `safe_log()`."""
    if value is None:
        return {"chars": 0, "preview": ""}
    raw = value if isinstance(value, str) else str(value)
    char_len = len(raw)
    # Keep a bounded window wide enough to match any token straddling `max_chars` before truncating.
    window = raw[: max(max_chars * 8, 512)]
    redacted = redact_sensitive_text(window)
    preview = safe_log(redacted, max_len=max_chars)
    return {"chars": char_len, "preview": preview}


def format_logged_error(exc: BaseException) -> tuple[str, str]:
    """Return `(exception_type_name, redacted_single_line_message)` for safe error logging."""
    exc_type = type(exc).__name__
    raw_msg = str(exc).strip()
    clean_msg = safe_log(redact_sensitive_text(raw_msg), max_len=240) if raw_msg else exc_type
    return exc_type, clean_msg


def resolve_log_level(explicit: str | int | None = None) -> int:
    """Resolve active log level from `explicit` or `LOG_LEVEL` env var (default `INFO`)."""
    if isinstance(explicit, int):
        return explicit
    raw = explicit if isinstance(explicit, str) and explicit.strip() else os.environ.get("LOG_LEVEL", "INFO")
    return _LEVEL_MAP.get(raw.strip().upper(), logging.INFO)


class JsonLineFormatter(logging.Formatter):
    """Formats log records as single-line JSON objects for `fastapi cloud logs`."""

    def format(self, record: logging.LogRecord) -> str:
        msg = record.getMessage()
        if getattr(record, "is_json_line", False):
            return safe_log(redact_sensitive_text(msg), max_len=8192)

        payload: dict[str, Any] = {
            "ts": datetime.fromtimestamp(record.created, tz=UTC).isoformat().replace("+00:00", "Z"),
            "level": record.levelname,
            "logger": record.name,
            "stage": "log",
            "msg": safe_log(redact_sensitive_text(msg), max_len=500),
        }
        if record.exc_info and record.exc_info[1] is not None:
            err_type, err_msg = format_logged_error(record.exc_info[1])
            payload["error_type"] = err_type
            payload["error"] = err_msg
        return redact_sensitive_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))


class StdoutJsonHandler(logging.Handler):
    """Writes structured JSON lines to the current `sys.stdout` (compatible with `fastapi cloud logs` & `capsys`)."""

    _is_wonderdive_stdout_json = True

    def __init__(self) -> None:
        super().__init__(level=logging.DEBUG)
        self.setFormatter(JsonLineFormatter())
        self.addFilter(SecretRedactingFilter())

    def emit(self, record: logging.LogRecord) -> None:
        if record.levelno < resolve_log_level():
            return
        try:
            line = self.format(record)
            stream = sys.stdout
            if stream is not None:
                stream.write(f"{line}\n")
                stream.flush()
        except Exception:
            self.handleError(record)


def configure_logging(level: str | int | None = None) -> int:
    """Idempotently configure JSON-line stdout logging and secret redaction from `LOG_LEVEL` (default `INFO`)."""
    install_secret_log_filter()
    resolved = resolve_log_level(level)

    interaction_logger = logging.getLogger(INTERACTION_LOGGER_NAME)
    interaction_logger.setLevel(resolved)
    interaction_logger.propagate = True

    if not any(getattr(h, "_is_wonderdive_stdout_json", False) for h in interaction_logger.handlers):
        interaction_logger.addHandler(StdoutJsonHandler())
    if not any(isinstance(f, SecretRedactingFilter) for f in interaction_logger.filters):
        interaction_logger.addFilter(SecretRedactingFilter())

    return resolved


__all__ = [
    "INTERACTION_LOGGER_NAME",
    "USER_TEXT_MAX_CHARS",
    "JsonLineFormatter",
    "StdoutJsonHandler",
    "_active_bearer_token_ctx",
    "configure_logging",
    "format_logged_error",
    "redact_sensitive_text",
    "resolve_log_level",
    "safe_log",
    "summarize_user_text",
]
