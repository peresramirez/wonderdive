"""Server-only Supabase service-role client factories and safe error translation.

Security contract (`SECURITY.md`):
- Uses `SUPABASE_SERVICE_ROLE_KEY` on the server only; never exposes or logs secret keys.
- Lazy initialization: importing this module never requires `SUPABASE_URL` to be set.
- Supports dependency injection / test overrides so unit tests run offline when `SUPABASE_URL` is unset.
"""
from __future__ import annotations

import asyncio
import hashlib
import threading
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Iterator

import httpx
from postgrest.exceptions import APIError as PostgrestAPIError
from storage3.exceptions import StorageException
from supabase import (
    AsyncClient,
    AsyncClientOptions,
    AuthApiError,
    Client,
    ClientOptions,
    acreate_client,
    create_client,
)

from app.core.config import Settings, get_settings, redact_secrets
from app.core.errors import ApiError


class SupabaseError(ApiError):
    """Server-side Supabase failure mapped cleanly to the `docs/api.md` JSON error envelope."""

    def __init__(
        self,
        code: str = "supabase_error",
        message: str = "Database or storage operation failed.",
        status: int = 502,
    ) -> None:
        super().__init__(code=code, message=redact_secrets(message), status=status)


class SupabaseNotConfiguredError(SupabaseError):
    """Raised when a route or job requires Supabase credentials that are not configured."""

    def __init__(
        self,
        message: str = "Supabase is not configured on this server (set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY).",
    ) -> None:
        super().__init__(code="supabase_not_configured", message=message, status=503)


_async_client_override_ctx: ContextVar[Any | None] = ContextVar(
    "supabase_async_client_override", default=None
)
_sync_client_override_ctx: ContextVar[Any | None] = ContextVar(
    "supabase_sync_client_override", default=None
)

_sync_cache_lock = threading.Lock()
_sync_clients: dict[tuple[str, str], Client] = {}

_async_cache_lock = threading.Lock()
_async_clients: dict[tuple[int, str, str], AsyncClient] = {}
_async_init_locks: dict[tuple[int, str, str], asyncio.Lock] = {}


def _key_fingerprint(key: str) -> str:
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:16]


def resolve_supabase_credentials(
    *,
    supabase_url: str | None = None,
    service_role_key: str | None = None,
    settings: Settings | None = None,
) -> tuple[str, str]:
    """Validate and return `(supabase_url, service_role_key)` without leaking secret values."""
    cfg = settings or get_settings()
    raw_url = (supabase_url if supabase_url is not None else cfg.SUPABASE_URL).strip().rstrip("/")
    raw_key = (
        service_role_key if service_role_key is not None else cfg.SUPABASE_SERVICE_ROLE_KEY
    ).strip()

    if not raw_url or not raw_key:
        raise SupabaseNotConfiguredError()
    if not (raw_url.startswith("https://") or raw_url.startswith("http://")):
        raise SupabaseError(
            "supabase_invalid_url",
            "SUPABASE_URL must start with http:// or https://.",
            status=500,
        )
    return raw_url, raw_key


def is_supabase_configured(settings: Settings | None = None) -> bool:
    """Return True when both `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are present."""
    cfg = settings or get_settings()
    return bool(cfg.SUPABASE_URL.strip() and cfg.SUPABASE_SERVICE_ROLE_KEY.strip())


def create_service_client(
    *,
    supabase_url: str | None = None,
    service_role_key: str | None = None,
    settings: Settings | None = None,
    httpx_client: httpx.Client | None = None,
) -> Client:
    """Create a synchronous server-only Supabase service-role `Client`."""
    url, key = resolve_supabase_credentials(
        supabase_url=supabase_url,
        service_role_key=service_role_key,
        settings=settings,
    )
    options = ClientOptions(
        auto_refresh_token=False,
        persist_session=False,
        httpx_client=httpx_client,
    )
    try:
        return create_client(url, key, options)
    except Exception as exc:
        raise translate_supabase_error(exc) from None


async def create_async_service_client(
    *,
    supabase_url: str | None = None,
    service_role_key: str | None = None,
    settings: Settings | None = None,
    httpx_client: httpx.AsyncClient | None = None,
) -> AsyncClient:
    """Create an async server-only Supabase service-role `AsyncClient`."""
    url, key = resolve_supabase_credentials(
        supabase_url=supabase_url,
        service_role_key=service_role_key,
        settings=settings,
    )
    options = AsyncClientOptions(
        auto_refresh_token=False,
        persist_session=False,
        httpx_client=httpx_client,
    )
    try:
        return await acreate_client(url, key, options)
    except Exception as exc:
        raise translate_supabase_error(exc) from None


def get_service_client(*, settings: Settings | None = None) -> Client:
    """Return a cached synchronous service-role client (or active test override)."""
    override = _sync_client_override_ctx.get()
    if override is not None:
        return override

    url, key = resolve_supabase_credentials(settings=settings)
    cache_key = (url, _key_fingerprint(key))
    with _sync_cache_lock:
        cached = _sync_clients.get(cache_key)
        if cached is None:
            cached = create_service_client(supabase_url=url, service_role_key=key)
            _sync_clients[cache_key] = cached
        return cached


async def get_async_service_client(*, settings: Settings | None = None) -> AsyncClient:
    """Return a cached per-event-loop async service-role client (or active test override)."""
    override = _async_client_override_ctx.get()
    if override is not None:
        return override

    url, key = resolve_supabase_credentials(settings=settings)
    loop_id = id(asyncio.get_running_loop())
    cache_key = (loop_id, url, _key_fingerprint(key))

    with _async_cache_lock:
        cached = _async_clients.get(cache_key)
        if cached is not None:
            return cached
        init_lock = _async_init_locks.get(cache_key)
        if init_lock is None:
            init_lock = asyncio.Lock()
            _async_init_locks[cache_key] = init_lock

    async with init_lock:
        with _async_cache_lock:
            cached = _async_clients.get(cache_key)
            if cached is not None:
                return cached
        created = await create_async_service_client(supabase_url=url, service_role_key=key)
        with _async_cache_lock:
            _async_clients[cache_key] = created
        return created


@contextmanager
def override_async_service_client(client: Any) -> Iterator[Any]:
    """Temporarily override `get_async_service_client()` within the current context (for tests)."""
    token = _async_client_override_ctx.set(client)
    try:
        yield client
    finally:
        _async_client_override_ctx.reset(token)


@contextmanager
def override_service_client(client: Any) -> Iterator[Any]:
    """Temporarily override `get_service_client()` within the current context (for tests)."""
    token = _sync_client_override_ctx.set(client)
    try:
        yield client
    finally:
        _sync_client_override_ctx.reset(token)


def reset_supabase_clients() -> None:
    """Clear cached sync and async service-role clients (used in test teardown)."""
    with _sync_cache_lock:
        _sync_clients.clear()
    with _async_cache_lock:
        _async_clients.clear()
        _async_init_locks.clear()


def translate_supabase_error(
    exc: Exception,
    *,
    default_code: str = "supabase_error",
    default_status: int = 502,
) -> SupabaseError:
    """Convert PostgREST, Storage, Auth, or HTTP errors into a redacted `SupabaseError`."""
    if isinstance(exc, SupabaseError):
        return exc

    if isinstance(exc, PostgrestAPIError):
        pg_code = str(getattr(exc, "code", "") or "")
        raw_msg = str(getattr(exc, "message", "") or str(exc))
        safe_msg = redact_secrets(raw_msg)[:400] or "Database query failed."
        if pg_code == "23505":
            return SupabaseError("conflict", safe_msg, status=409)
        if pg_code in ("23503", "23514", "22P02"):
            return SupabaseError("invalid_reference", safe_msg, status=400)
        if pg_code == "PGRST116":
            return SupabaseError("not_found", safe_msg, status=404)
        return SupabaseError(default_code, safe_msg, status=default_status)

    if isinstance(exc, StorageException):
        raw_msg = redact_secrets(str(exc))[:400] or "Storage operation failed."
        lowered = raw_msg.lower()
        if "not found" in lowered or "404" in lowered:
            return SupabaseError("storage_not_found", raw_msg, status=404)
        return SupabaseError("storage_error", raw_msg, status=default_status)

    if isinstance(exc, AuthApiError):
        raw_msg = redact_secrets(str(exc))[:400] or "Supabase Auth admin error."
        return SupabaseError("supabase_auth_error", raw_msg, status=default_status)

    if isinstance(exc, httpx.TimeoutException):
        return SupabaseError("supabase_timeout", "Supabase request timed out.", status=504)

    if isinstance(exc, httpx.HTTPError):
        return SupabaseError("supabase_network_error", "Could not reach Supabase.", status=502)

    safe_fallback = redact_secrets(str(exc))[:400] or "Supabase operation failed."
    return SupabaseError(default_code, safe_fallback, status=default_status)
