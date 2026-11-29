"""Server-side Gemini core client, input sanitizer, retry wrapper, and JSON-schema role runner.

Ported from `labs/gemini-node/client.mjs`.
Security rules:
- `GEMINI_API_KEY` stays strictly on the server; never included in logs, errors, or reprs.
- Prompts containing user content are never logged at INFO level (nor at DEBUG).
- Untrusted text inputs have control characters stripped and lengths capped before reaching Gemini.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
import warnings
from collections.abc import Callable, Iterator, Mapping
from dataclasses import asdict, dataclass, field
from typing import Any, TypeVar

import httpx
from google import genai
from google.genai import errors as genai_errors
from google.genai import types

from .config import (
    ROLES,
    get_model_for_role,
    get_store,
    normalize_thinking,
)

# Suppress experimental warnings emitted by google-genai when accessing `.environments` / `.interactions`
warnings.filterwarnings("ignore", message=".*experimental.*", category=UserWarning)

DEFAULT_ROLE_TIMEOUT_S = 60.0
DEFAULT_MEDIA_TIMEOUT_S = 120.0
DEFAULT_RETRY_DELAY_S = 0.25

MAX_UNTRUSTED_CHARS = 32_000
MAX_LIST_ITEMS = 200
MAX_GRADE_ANSWER_CHARS = 80
MAX_DICT_DEPTH = 12

# Strip ASCII C0 (except \t and \n), DEL (0x7f), and C1 (0x80-0x9f) control characters
_CTRL_KEEP_WS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")
# Single-line untrusted inputs (e.g. student quiz answers): strip all C0 including \t, \r, \n
_CTRL_ALL = re.compile(r"[\x00-\x1f\x7f-\x9f]")
# Key-like token patterns for defence-in-depth redaction in error messages/logs
_KEY_PATTERNS = re.compile(r"(AIza[0-9A-Za-z_\-]{20,}|AQ\.[A-Za-z0-9_\-]{20,})")


def redact_secrets(text: str, extra_secret: str | None = None) -> str:
    """Remove API keys from any diagnostic or error string."""
    if not text:
        return ""
    out = text
    env_key = os.environ.get("GEMINI_API_KEY")
    for secret in (extra_secret, env_key):
        if secret and secret in out:
            out = out.replace(secret, "***")
    return _KEY_PATTERNS.sub("***", out)


class _SecretRedactingFilter(logging.Filter):
    """Guarantees API keys never leak into log records on `wonderdive.gemini`."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = redact_secrets(record.msg)
        if record.args:
            if isinstance(record.args, tuple):
                record.args = tuple(redact_secrets(a) if isinstance(a, str) else a for a in record.args)
            elif isinstance(record.args, dict):
                record.args = {
                    k: (redact_secrets(v) if isinstance(v, str) else v) for k, v in record.args.items()
                }
        return True


logger = logging.getLogger("wonderdive.gemini")
if not any(isinstance(f, _SecretRedactingFilter) for f in logger.filters):
    logger.addFilter(_SecretRedactingFilter())


class _DictAccessMixin(Mapping[str, Any]):
    """Allows result dataclasses to be used both as attributes (`res.data`) and dicts (`res['data']`)."""

    def _as_mapping(self) -> dict[str, Any]:
        return {k: getattr(self, k) for k in self.__dataclass_fields__}  # type: ignore[attr-defined]

    def __getitem__(self, key: str) -> Any:
        mapping = self._as_mapping()
        if key in mapping:
            return mapping[key]
        if hasattr(self, key):
            return getattr(self, key)
        raise KeyError(key)

    def __iter__(self) -> Iterator[str]:
        return iter(self.__dataclass_fields__)  # type: ignore[attr-defined]

    def __len__(self) -> int:
        return len(self.__dataclass_fields__)  # type: ignore[attr-defined]

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)  # type: ignore[arg-type]


class GeminiError(Exception):
    """Structured error from the Gemini service. Never includes `GEMINI_API_KEY` or raw user prompts."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        status: int | None = None,
        ms: int | None = None,
        timings: dict[str, Any] | None = None,
        secret: str | None = None,
    ) -> None:
        clean_msg = redact_secrets(str(message), extra_secret=secret)[:400]
        super().__init__(clean_msg)
        self.code = code
        self.message = clean_msg
        self.status = status
        self.ms = ms
        self.timings = timings or ({"total_ms": ms} if ms is not None else {})

    def __repr__(self) -> str:
        return (
            f"GeminiError(code={self.code!r}, status={self.status}, "
            f"ms={self.ms}, message={self.message!r})"
        )


@dataclass(frozen=True)
class RoleResult(_DictAccessMixin):
    data: Any
    ms: int
    model: str
    timings: dict[str, Any] = field(default_factory=dict)
    usage: Any = None
    id: str | None = None

    def __repr__(self) -> str:
        return f"RoleResult(model={self.model!r}, ms={self.ms}, id={self.id!r})"


# ── Untrusted text sanitization ──────────────────────────────────────────────────────────────────────────────
def strip_control_chars(text: str, *, single_line: bool = False, max_chars: int = MAX_UNTRUSTED_CHARS) -> str:
    """Strip ASCII/Unicode C0/C1 control characters and cap length on untrusted text."""
    pattern = _CTRL_ALL if single_line else _CTRL_KEEP_WS
    cleaned = pattern.sub(" ", str(text))
    if max_chars >= 0 and len(cleaned) > max_chars:
        return cleaned[:max_chars]
    return cleaned


def sanitize_untrusted(
    value: Any,
    *,
    role_name: str | None = None,
    max_chars: int = MAX_UNTRUSTED_CHARS,
    max_items: int = MAX_LIST_ITEMS,
    _depth: int = 0,
) -> Any:
    """Recursively strip control chars and enforce size caps on untrusted inputs before model calls."""
    if _depth > MAX_DICT_DEPTH:
        return "[truncated]"

    # Role-specific strict caps matching `labs/gemini-node/client.mjs`
    if _depth == 0 and role_name == "grade" and isinstance(value, Mapping) and isinstance(value.get("answers"), list):
        answers = []
        for item in value["answers"][:max_items]:
            if isinstance(item, Mapping):
                copied = {
                    str(k)[:120]: sanitize_untrusted(v, max_chars=max_chars, max_items=max_items, _depth=_depth + 2)
                    for k, v in item.items()
                }
                copied["text"] = strip_control_chars(
                    item.get("text", "") or "",
                    single_line=True,
                    max_chars=MAX_GRADE_ANSWER_CHARS,
                )
                answers.append(copied)
            else:
                answers.append(strip_control_chars(str(item), single_line=True, max_chars=MAX_GRADE_ANSWER_CHARS))
        out = {
            str(k)[:120]: sanitize_untrusted(v, max_chars=max_chars, max_items=max_items, _depth=_depth + 1)
            for k, v in value.items()
            if k != "answers"
        }
        out["answers"] = answers
        return out

    if isinstance(value, str):
        return strip_control_chars(value, single_line=False, max_chars=max_chars)
    if isinstance(value, (int, float, bool)) or value is None:
        return value
    if isinstance(value, Mapping):
        sanitized_dict: dict[str, Any] = {}
        for idx, (k, v) in enumerate(value.items()):
            if idx >= max_items:
                break
            clean_key = strip_control_chars(str(k), single_line=True, max_chars=120)
            sanitized_dict[clean_key] = sanitize_untrusted(
                v, max_chars=max_chars, max_items=max_items, _depth=_depth + 1
            )
        return sanitized_dict
    if isinstance(value, (list, tuple)):
        return [
            sanitize_untrusted(item, max_chars=max_chars, max_items=max_items, _depth=_depth + 1)
            for item in list(value)[:max_items]
        ]
    return strip_control_chars(str(value), single_line=False, max_chars=max_chars)


# ── Shared Client management ─────────────────────────────────────────────────────────────────────────────────
_default_client: genai.Client | None = None
_default_client_key: str | None = None
_beta_client: genai.Client | None = None
_beta_client_key: str | None = None


def is_gemini_configured() -> bool:
    """Return True if `GEMINI_API_KEY` is present in the environment."""
    return bool((os.environ.get("GEMINI_API_KEY") or "").strip())


def reset_clients() -> None:
    """Clear cached SDK clients (useful in tests when rotating env vars or transports)."""
    global _default_client, _default_client_key, _beta_client, _beta_client_key
    _default_client = None
    _default_client_key = None
    _beta_client = None
    _beta_client_key = None


def _disable_nextgen_hidden_retries(client: genai.Client) -> genai.Client:
    """Enforce zero hidden SDK retries on NextGen `interactions`/`environments` clients.

    `google-genai==2.34.0` (required by `google-adk==2.15.1`) has an off-by-one in
    `_translate_retry_config` that maps `HttpRetryOptions(attempts=1)` to `max_retries=1`
    instead of `0`. Explicitly setting `strategy="none"` and `max_retries=0` restores the
    intended single-attempt behavior across both 2.34.x and 3.x.
    """
    for attr in ("interactions", "environments"):
        try:
            sub = getattr(client.aio, attr, None)
            sdk_cfg = getattr(sub, "sdk_configuration", None)
            rc = getattr(sdk_cfg, "retry_config", None)
            if rc is not None:
                rc.strategy = "none"
                rc.max_retries = 0
        except Exception:
            continue
    return client


def get_client(
    *,
    api_version: str | None = None,
    timeout_ms: int | None = None,
    api_key: str | None = None,
    http_client: httpx.AsyncClient | None = None,
    base_url: str | None = None,
) -> genai.Client:
    """Return a server-only `google.genai.Client` configured with SDK hidden retries disabled (`attempts=1`)."""
    global _default_client, _default_client_key, _beta_client, _beta_client_key

    resolved_key = (api_key or os.environ.get("GEMINI_API_KEY") or "").strip()
    if not resolved_key:
        raise GeminiError(
            "missing_api_key",
            "GEMINI_API_KEY is missing: create one at https://aistudio.google.com/apikey and add it to .env",
            status=500,
        )

    is_custom = http_client is not None or api_key is not None or timeout_ms is not None or base_url is not None
    effective_timeout_ms = timeout_ms or (120_000 if api_version == "v1beta" else 60_000)

    http_opts_kwargs: dict[str, Any] = {
        "api_version": api_version or "v1",
        "timeout": effective_timeout_ms,
        # Disable hidden SDK retries so our explicit 1-retry policy on 5xx/timeout is deterministic.
        "retry_options": types.HttpRetryOptions(attempts=1),
    }
    if http_client is not None:
        http_opts_kwargs["httpx_async_client"] = http_client
    if base_url is not None:
        http_opts_kwargs["base_url"] = base_url

    if is_custom:
        return _disable_nextgen_hidden_retries(
            genai.Client(api_key=resolved_key, http_options=types.HttpOptions(**http_opts_kwargs))
        )

    if api_version == "v1beta":
        if _beta_client is None or _beta_client_key != resolved_key:
            _beta_client = _disable_nextgen_hidden_retries(
                genai.Client(api_key=resolved_key, http_options=types.HttpOptions(**http_opts_kwargs))
            )
            _beta_client_key = resolved_key
        return _beta_client

    if _default_client is None or _default_client_key != resolved_key:
        _default_client = _disable_nextgen_hidden_retries(
            genai.Client(api_key=resolved_key, http_options=types.HttpOptions(**http_opts_kwargs))
        )
        _default_client_key = resolved_key
    return _default_client


# Alias matching `labs/gemini-node/client.mjs`
gemini = get_client


# ── Error classification and 1-retry execution ───────────────────────────────────────────────────────────────
_STATUS_CODES: dict[int, str] = {
    400: "invalid_request",
    401: "invalid_api_key",
    403: "permission_denied",
    404: "model_not_found",
    413: "request_too_large",
    422: "unprocessable_request",
    429: "rate_limit_exceeded",
    500: "server_error",
    502: "bad_gateway",
    503: "service_unavailable",
    504: "timeout",
}


def _extract_status(exc: BaseException) -> int | None:
    for attr in ("code", "status_code", "http_status"):
        val = getattr(exc, attr, None)
        if isinstance(val, int) and 100 <= val <= 599:
            return val
    resp = getattr(exc, "response", None)
    if resp is not None:
        sc = getattr(resp, "status_code", None)
        if isinstance(sc, int):
            return sc
    return None


def _is_retryable(exc: BaseException) -> tuple[bool, bool]:
    """Return `(should_retry, is_timeout)` — retries strictly on 5xx and timeouts/transient transport drops."""
    if isinstance(exc, (TimeoutError, asyncio.TimeoutError, httpx.TimeoutException)):
        return True, True
    if isinstance(exc, (httpx.ConnectError, httpx.RemoteProtocolError, httpx.ReadError, httpx.WriteError)):
        return True, False
    status = _extract_status(exc)
    if status is not None and 500 <= status < 600:
        return True, status == 504
    if isinstance(exc, genai_errors.ServerError):
        return True, False
    # Inspect chained cause as well (google-genai wraps transport errors)
    cause = exc.__cause__ or exc.__context__
    if cause is not None and cause is not exc:
        return _is_retryable(cause)
    return False, False


T = TypeVar("T")


async def call_with_retry(
    operation: str,
    call_fn: Callable[[], Any],
    *,
    timeout_s: float = DEFAULT_ROLE_TIMEOUT_S,
    max_retries: int = 1,
    retry_delay_s: float = DEFAULT_RETRY_DELAY_S,
) -> tuple[Any, dict[str, Any]]:
    """Run an async SDK operation with a per-attempt timeout and at most `max_retries` (1) on 5xx/timeout."""
    t_start = time.perf_counter()
    attempts_ms: list[int] = []
    last_exc: BaseException | None = None

    for attempt in range(max_retries + 1):
        t_attempt = time.perf_counter()
        try:
            result = await asyncio.wait_for(call_fn(), timeout=timeout_s)
            attempt_ms = round((time.perf_counter() - t_attempt) * 1000)
            attempts_ms.append(attempt_ms)
            total_ms = round((time.perf_counter() - t_start) * 1000)
            timings = {
                "total_ms": total_ms,
                "attempts_ms": attempts_ms,
                "attempts": len(attempts_ms),
                "retries": attempt,
            }
            logger.debug("gemini.%s ok attempt=%d ms=%d", operation, attempt + 1, attempt_ms)
            return result, timings
        except GeminiError:
            raise
        except Exception as exc:  # noqa: BLE001
            attempt_ms = round((time.perf_counter() - t_attempt) * 1000)
            attempts_ms.append(attempt_ms)
            last_exc = exc
            retryable, is_timeout = _is_retryable(exc)
            logger.debug(
                "gemini.%s failed attempt=%d ms=%d retryable=%s status=%s",
                operation,
                attempt + 1,
                attempt_ms,
                retryable,
                _extract_status(exc),
            )
            if retryable and attempt < max_retries:
                if retry_delay_s > 0:
                    await asyncio.sleep(retry_delay_s)
                continue

            total_ms = round((time.perf_counter() - t_start) * 1000)
            timings = {
                "total_ms": total_ms,
                "attempts_ms": attempts_ms,
                "attempts": len(attempts_ms),
                "retries": attempt,
            }
            if is_timeout:
                raise GeminiError(
                    "timeout",
                    f"Gemini {operation} timed out after {timeout_s:g}s.",
                    status=504,
                    ms=total_ms,
                    timings=timings,
                ) from None

            status = _extract_status(exc)
            code = _STATUS_CODES.get(status or 0, "server_error" if (status and status >= 500) else "gemini_error")
            raw_msg = getattr(exc, "message", None) or str(exc) or f"Gemini {operation} failed."
            raise GeminiError(
                code,
                raw_msg,
                status=status or 502,
                ms=total_ms,
                timings=timings,
            ) from None

    # Unreachable defensive fallback
    total_ms = round((time.perf_counter() - t_start) * 1000)
    raise GeminiError("gemini_error", str(last_exc or "Unknown Gemini failure"), ms=total_ms)


# ── Structured JSON Role Runner ──────────────────────────────────────────────────────────────────────────────
_MULTIMODAL_BLOCK_TYPES: frozenset[str] = frozenset({"text", "image", "audio", "document", "video"})
_INLINE_MEDIA_MAX_B64_CHARS = 14_000_000  # ~10.5 MB binary per block
_MAX_TOTAL_INLINE_B64_CHARS = 16_000_000  # ~12 MB total inline binary per Gemini call
_MAX_TOTAL_MEDIA_BYTES_PER_CALL = 25 * 1024 * 1024  # 25 MB hard cap across all media blocks in one call
_UNTRUSTED_CLOSE_TAG = "</untrusted_input_data>"


def _truncate_preserving_untrusted_wrapper(text: str, *, max_chars: int = MAX_UNTRUSTED_CHARS) -> str:
    """Strip control chars and cap length without ever removing a closing `</untrusted_input_data>` wrapper tag."""
    cleaned = _CTRL_KEEP_WS.sub(" ", str(text))
    if max_chars < 0 or len(cleaned) <= max_chars:
        return cleaned
    if _UNTRUSTED_CLOSE_TAG in cleaned:
        suffix = f"\n{_UNTRUSTED_CLOSE_TAG}"
        keep = max(0, max_chars - len(suffix))
        return cleaned[:keep] + suffix
    return cleaned[:max_chars]


def _is_multimodal_content_list(value: Any) -> bool:
    """Return True if `value` is a non-empty list of Interactions API content blocks (`text`/`document`/`image`/`audio`)."""
    if not isinstance(value, (list, tuple)) or not value:
        return False
    has_media = False
    for item in value:
        if not isinstance(item, Mapping):
            return False
        btype = str(item.get("type") or "").strip().lower()
        if btype not in _MULTIMODAL_BLOCK_TYPES:
            return False
        if btype != "text":
            has_media = True
    return has_media


def _sanitize_multimodal_blocks(blocks: list[Mapping[str, Any]] | tuple[Mapping[str, Any], ...]) -> list[dict[str, Any]]:
    """Sanitize Interactions API multimodal content blocks without truncating or stringifying base64 media."""
    cleaned: list[dict[str, Any]] = []
    total_media_bytes = 0
    for raw in list(blocks)[:32]:
        btype = str(raw.get("type") or "").strip().lower()
        if btype == "text":
            text_val = _truncate_preserving_untrusted_wrapper(
                str(raw.get("text") or ""), max_chars=MAX_UNTRUSTED_CHARS
            )
            cleaned.append({"type": "text", "text": text_val})
            continue

        mime = strip_control_chars(str(raw.get("mime_type") or ""), single_line=True, max_chars=128).strip().lower()
        uri = raw.get("uri")
        data = raw.get("data")
        block: dict[str, Any] = {"type": btype}
        if mime:
            block["mime_type"] = mime
        if isinstance(uri, str) and uri.strip():
            block["uri"] = strip_control_chars(uri.strip(), single_line=True, max_chars=2048)
        elif isinstance(data, str) and data.strip():
            # Keep base64 intact (strip only whitespace/control chars; never truncate at MAX_UNTRUSTED_CHARS!).
            b64_clean = re.sub(r"\s+", "", _CTRL_ALL.sub("", data))
            est_bytes = (len(b64_clean) * 3) // 4
            total_media_bytes += est_bytes
            if total_media_bytes > _MAX_TOTAL_MEDIA_BYTES_PER_CALL:
                raise GeminiError(
                    "request_too_large",
                    f"Total uploaded media exceeds {_MAX_TOTAL_MEDIA_BYTES_PER_CALL // (1024 * 1024)} MB limit per call.",
                    status=413,
                )
            block["data"] = b64_clean
        else:
            continue
        cleaned.append(block)
    return cleaned


async def _promote_large_media_to_files_api(
    sdk_client: genai.Client,
    blocks: list[dict[str, Any]],
    *,
    uploaded_names: list[str],
) -> list[dict[str, Any]]:
    """Upload oversized or cumulative-cap-exceeding media blocks via Gemini Files API (`uri`), recording names immediately."""
    import base64
    import io

    inline_b64_used = 0
    out: list[dict[str, Any]] = []
    for block in blocks:
        btype = block.get("type")
        b64_data = block.get("data")
        mime = str(block.get("mime_type") or "application/pdf")
        if btype in ("document", "audio", "video", "image") and isinstance(b64_data, str):
            needs_files_api = (
                len(b64_data) > _INLINE_MEDIA_MAX_B64_CHARS
                or (inline_b64_used + len(b64_data)) > _MAX_TOTAL_INLINE_B64_CHARS
            )
            if needs_files_api:
                raw_bytes = base64.b64decode(b64_data, validate=False)
                uploaded = await sdk_client.aio.files.upload(
                    file=io.BytesIO(raw_bytes),
                    config={"mime_type": mime},
                )
                name = getattr(uploaded, "name", None)
                if name:
                    uploaded_names.append(str(name))
                uri = getattr(uploaded, "uri", None)
                if uri:
                    out.append({"type": btype, "uri": str(uri), "mime_type": mime})
                    continue
            inline_b64_used += len(b64_data)
        out.append(block)
    return out


async def run_role(
    name: str,
    input: Any,  # noqa: A002 - matches issue signature `run_role(name, input, *, schema, model=None, thinking=None)`
    *,
    schema: Mapping[str, Any] | None = None,
    model: str | None = None,
    thinking: str | None = None,
    system: str | None = None,
    max_output_tokens: int | None = None,
    timeout_s: float = DEFAULT_ROLE_TIMEOUT_S,
    retry_delay_s: float = DEFAULT_RETRY_DELAY_S,
    client: genai.Client | None = None,
) -> RoleResult:
    """Run a structured-JSON Gemini role on the Interactions API (`google-genai`).

    - Enforces JSON-schema output (`response_format` with `mime_type='application/json'`).
    - Sets `store=False` by default (`GEMINI_STORE=true` to opt in).
    - Resolves model per role from `GEMINI_MODEL_LIVE` / `GEMINI_MODEL_PREP` / `GEMINI_MODEL_SMART`.
    - Strips control characters and caps untrusted text lengths before sending.
    - Preserves native Interactions API multimodal content blocks (`document`/`image`/`audio` + `text`)
      without truncating or JSON-stringifying base64 media payloads.
    - Applies a 60 s per-attempt timeout and retries once on 5xx or timeout.
    """
    if not isinstance(name, str) or not name.strip():
        raise GeminiError("invalid_request", "Role name must be a non-empty string.", status=400)
    role_name = name.strip()
    role_def = ROLES.get(role_name)

    resolved_schema = dict(schema) if schema is not None else (dict(role_def["schema"]) if role_def else None)
    if not resolved_schema:
        raise GeminiError(
            "invalid_request",
            f'Unknown Gemini role "{role_name}" without explicit schema. Built-in roles: {", ".join(ROLES)}',
            status=400,
        )

    resolved_model = get_model_for_role(role_name, model)
    resolved_thinking = normalize_thinking(resolved_model, thinking, role_name=role_name)
    resolved_system = system if system is not None else (role_def.get("system") if role_def else None)
    resolved_max_tokens = (
        max_output_tokens
        if max_output_tokens is not None
        else (role_def.get("max_output_tokens", 4096) if role_def else 4096)
    )

    store = get_store()
    sdk_client = client or get_client(timeout_ms=max(int(timeout_s * 1000), 1000))

    uploaded_file_names: list[str] = []
    try:
        if _is_multimodal_content_list(input):
            sanitized_blocks = _sanitize_multimodal_blocks(input)
            wire_input: Any = await _promote_large_media_to_files_api(
                sdk_client, sanitized_blocks, uploaded_names=uploaded_file_names
            )
        elif isinstance(input, str):
            wire_input = _truncate_preserving_untrusted_wrapper(input, max_chars=MAX_UNTRUSTED_CHARS)
        else:
            clean_input = sanitize_untrusted(input, role_name=role_name)
            wire_input = clean_input if isinstance(clean_input, str) else json.dumps(clean_input, ensure_ascii=False)

        create_kwargs: dict[str, Any] = {
            "model": resolved_model,
            "input": wire_input,
            "response_format": {
                "type": "text",
                "mime_type": "application/json",
                "schema": resolved_schema,
            },
            "generation_config": {
                "thinking_level": resolved_thinking,
                "max_output_tokens": resolved_max_tokens,
            },
            "store": store,
            "timeout": timeout_s,
        }
        if resolved_system:
            create_kwargs["system_instruction"] = resolved_system

        interaction, timings = await call_with_retry(
            f"role:{role_name}",
            lambda: sdk_client.aio.interactions.create(**create_kwargs),
            timeout_s=timeout_s,
            max_retries=1,
            retry_delay_s=retry_delay_s,
        )
    finally:
        for fname in uploaded_file_names:
            try:
                await sdk_client.aio.files.delete(name=fname)
            except Exception:
                pass

    raw_text = getattr(interaction, "output_text", None) or ""
    try:
        parsed = json.loads(raw_text)
    except (ValueError, TypeError):
        raise GeminiError(
            "invalid_json",
            f'Gemini role "{role_name}" returned non-JSON output.',
            status=502,
            ms=timings["total_ms"],
            timings=timings,
        ) from None

    return RoleResult(
        data=parsed,
        ms=timings["total_ms"],
        model=resolved_model,
        timings=timings,
        usage=getattr(interaction, "usage", None),
        id=getattr(interaction, "id", None),
    )
