"""Authentication (`current_user`) and in-memory token-bucket rate limiting (`rate_limit`)."""
from __future__ import annotations

import hashlib
import logging
import math
import os
import re
import threading
import time
from collections.abc import Callable, Coroutine
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
import jwt
from fastapi import Depends, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel

import app.core.config as config_module
from app.core.config import Settings, get_settings
from app.core.errors import ApiError
from app.services.supabase.client import is_supabase_configured
from app.services.supabase.repositories import ensure_profile

logger = logging.getLogger("app.security")

# Seeded demo owner (`ada@wonderdive.local` in `supabase/seed.sql`); never `00000000-...`.
SEEDED_DEMO_OWNER_ID = "11111111-1111-4111-8111-111111111101"
DEV_USER_ID = SEEDED_DEMO_OWNER_ID

TOKEN_CACHE_TTL_SECONDS = 60.0
_AUTH_HTTP_TIMEOUT_SECONDS = 10.0
_MAX_TOKEN_CACHE = 4_096
_MAX_PROFILE_CACHE = 8_192
_MAX_BUCKETS = 10_000
_TRUTHY = frozenset({"1", "true", "yes", "on"})
_ENV_LINE_RE = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$")

_bearer = HTTPBearer(auto_error=False)


class AuthUser(BaseModel):
    """Authenticated (or opted-in dev fallback) learner identity."""

    id: str
    email: str | None = None
    role: str = "authenticated"
    is_anonymous: bool = False
    is_dev: bool = False

    @property
    def sub(self) -> str:
        return self.id

    @property
    def user_id(self) -> str:
        return self.id

    def __getitem__(self, key: str) -> Any:
        if key in ("id", "sub", "user_id"):
            return self.id
        if key in type(self).model_fields:
            return getattr(self, key)
        raise KeyError(key)


User = AuthUser


@dataclass
class _CachedTokenUser:
    user: AuthUser
    expires_mono: float
    token_exp: float | None = None


_auth_cache_lock = threading.Lock()
_token_cache: dict[str, _CachedTokenUser] = {}
_verified_profiles: set[str] = set()


def _parse_bool_flag(raw: Any) -> bool:
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, (int, float)):
        return bool(raw)
    if isinstance(raw, str):
        return raw.strip().lower() in _TRUTHY
    return False


def _read_env_file_var(var_name: str) -> str | None:
    for candidate in config_module._active_env_files():
        try:
            text = Path(candidate).read_text(encoding="utf-8")
        except OSError:
            continue
        found: str | None = None
        for line in text.splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            match = _ENV_LINE_RE.match(line)
            if match and match.group(1) == var_name:
                val = match.group(2).strip()
                if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                    val = val[1:-1]
                found = val
        if found is not None:
            return found
    return None


def is_auth_dev_fallback_enabled(settings: Settings | None = None) -> bool:
    """Return True ONLY when `AUTH_DEV_FALLBACK=true` (default False)."""
    if settings is not None:
        cls_fields = getattr(type(settings), "model_fields", {})
        if "AUTH_DEV_FALLBACK" in cls_fields:
            return _parse_bool_flag(getattr(settings, "AUTH_DEV_FALLBACK", False))
        raw_dict = getattr(settings, "__dict__", {})
        if "AUTH_DEV_FALLBACK" in raw_dict:
            return _parse_bool_flag(raw_dict["AUTH_DEV_FALLBACK"])

    env_val = os.environ.get("AUTH_DEV_FALLBACK")
    if env_val is not None:
        return _parse_bool_flag(env_val)

    file_val = _read_env_file_var("AUTH_DEV_FALLBACK")
    if file_val is not None:
        return _parse_bool_flag(file_val)

    return False


def _extract_unverified_exp(token: str) -> float | None:
    """Read numeric `exp` claim from a JWT without trusting it for authentication."""
    if token.count(".") != 2:
        return None
    try:
        claims = jwt.decode(
            token,
            options={
                "verify_signature": False,
                "verify_exp": False,
                "verify_aud": False,
            },
        )
    except jwt.PyJWTError:
        return None
    if isinstance(claims, dict):
        exp = claims.get("exp")
        if isinstance(exp, (int, float)) and not isinstance(exp, bool):
            return float(exp)
    return None


def _validate_audience(aud: Any) -> None:
    if aud is None:
        return
    valid_aud = aud == "authenticated" or (
        isinstance(aud, list) and "authenticated" in aud
    )
    if not valid_aud:
        raise ApiError(
            "invalid_token",
            "Invalid token audience.",
            401,
            headers={"WWW-Authenticate": "Bearer"},
        )


def _decode_supabase_jwt(token: str, jwt_secret: str) -> dict[str, Any]:
    try:
        payload = jwt.decode(
            token,
            jwt_secret,
            algorithms=["HS256"],
            options={"require": ["sub", "exp"], "verify_aud": False},
        )
    except jwt.ExpiredSignatureError:
        raise ApiError(
            "token_expired",
            "Access token has expired.",
            401,
            headers={"WWW-Authenticate": "Bearer"},
        ) from None
    except jwt.InvalidTokenError:
        raise ApiError(
            "invalid_token",
            "Invalid access token.",
            401,
            headers={"WWW-Authenticate": "Bearer"},
        ) from None

    if not isinstance(payload, dict):
        raise ApiError(
            "invalid_token",
            "Invalid access token.",
            401,
            headers={"WWW-Authenticate": "Bearer"},
        )

    _validate_audience(payload.get("aud"))

    sub = payload.get("sub")
    if not isinstance(sub, str) or not sub.strip():
        raise ApiError(
            "invalid_token",
            "Token is missing a subject.",
            401,
            headers={"WWW-Authenticate": "Bearer"},
        )
    return payload


def _token_cache_key(token: str, supabase_url: str, api_key: str) -> str:
    raw = f"{supabase_url}|{api_key}|{token}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _get_cached_token_user(cache_key: str) -> AuthUser | None:
    mono_now = time.monotonic()
    wall_now = time.time()
    with _auth_cache_lock:
        entry = _token_cache.get(cache_key)
        if entry is None:
            return None
        if entry.token_exp is not None and wall_now >= entry.token_exp:
            _token_cache.pop(cache_key, None)
            return None
        if mono_now >= entry.expires_mono:
            _token_cache.pop(cache_key, None)
            return None
        return entry.user


def _put_cached_token_user(
    cache_key: str,
    user: AuthUser,
    *,
    token_exp: float | None,
) -> None:
    mono_now = time.monotonic()
    ttl = TOKEN_CACHE_TTL_SECONDS
    if token_exp is not None:
        remaining = token_exp - time.time()
        if remaining <= 0:
            return
        ttl = min(ttl, remaining)

    with _auth_cache_lock:
        if len(_token_cache) >= _MAX_TOKEN_CACHE:
            expired_keys = [
                k for k, v in _token_cache.items() if mono_now >= v.expires_mono
            ]
            for k in expired_keys:
                _token_cache.pop(k, None)
            if len(_token_cache) >= _MAX_TOKEN_CACHE:
                oldest_key = min(
                    _token_cache, key=lambda k: _token_cache[k].expires_mono
                )
                _token_cache.pop(oldest_key, None)
        _token_cache[cache_key] = _CachedTokenUser(
            user=user,
            expires_mono=mono_now + ttl,
            token_exp=token_exp,
        )


def _classify_auth_rejection(
    response: httpx.Response,
    *,
    token_exp: float | None,
) -> ApiError:
    text_parts: list[str] = []
    try:
        body = response.json()
        if isinstance(body, dict):
            for field in ("msg", "message", "error_description", "error_code", "error"):
                val = body.get(field)
                if isinstance(val, str) and val:
                    text_parts.append(val.lower())
    except ValueError:
        pass

    combined = " ".join(text_parts)
    is_expired = "expir" in combined or (
        token_exp is not None and token_exp <= time.time()
    )
    if is_expired:
        return ApiError(
            "token_expired",
            "Access token has expired.",
            401,
            headers={"WWW-Authenticate": "Bearer"},
        )
    return ApiError(
        "invalid_token",
        "Invalid access token.",
        401,
        headers={"WWW-Authenticate": "Bearer"},
    )


async def _verify_via_supabase_auth_api(
    token: str,
    *,
    supabase_url: str,
    api_key: str,
) -> AuthUser:
    """Verify `token` via `GET {SUPABASE_URL}/auth/v1/user` with ~60s per-token cache."""
    cache_key = _token_cache_key(token, supabase_url, api_key)
    cached = _get_cached_token_user(cache_key)
    if cached is not None:
        return cached

    token_exp = _extract_unverified_exp(token)
    endpoint = f"{supabase_url}/auth/v1/user"
    headers = {
        "apikey": api_key,
        "Authorization": f"Bearer {token}",
    }

    try:
        async with httpx.AsyncClient(timeout=_AUTH_HTTP_TIMEOUT_SECONDS) as client:
            response = await client.get(endpoint, headers=headers)
    except httpx.TimeoutException:
        raise ApiError(
            "auth_timeout",
            "Timed out verifying access token with Supabase Auth.",
            504,
        ) from None
    except httpx.HTTPError:
        raise ApiError(
            "auth_unavailable",
            "Could not reach Supabase Auth to verify access token.",
            503,
        ) from None

    if response.status_code in (401, 403):
        raise _classify_auth_rejection(response, token_exp=token_exp)

    if 400 <= response.status_code < 500:
        raise ApiError(
            "invalid_token",
            "Invalid access token.",
            401,
            headers={"WWW-Authenticate": "Bearer"},
        )

    if response.status_code >= 500:
        raise ApiError(
            "auth_unavailable",
            "Supabase Auth returned an upstream error.",
            503,
        )

    try:
        payload = response.json()
    except ValueError:
        raise ApiError(
            "auth_unavailable",
            "Supabase Auth returned a malformed response.",
            502,
        ) from None

    if not isinstance(payload, dict):
        raise ApiError(
            "invalid_token",
            "Invalid access token.",
            401,
            headers={"WWW-Authenticate": "Bearer"},
        )

    if token_exp is not None and token_exp <= time.time():
        raise ApiError(
            "token_expired",
            "Access token has expired.",
            401,
            headers={"WWW-Authenticate": "Bearer"},
        )

    _validate_audience(payload.get("aud"))

    raw_id = payload.get("id")
    if not isinstance(raw_id, str) or not raw_id.strip():
        raise ApiError(
            "invalid_token",
            "Token user record is missing an id.",
            401,
            headers={"WWW-Authenticate": "Bearer"},
        )

    raw_email = payload.get("email")
    email = raw_email.strip() if isinstance(raw_email, str) and raw_email.strip() else None

    user = AuthUser(
        id=raw_id.strip(),
        email=email,
        role=str(payload.get("role") or "authenticated"),
        is_anonymous=bool(payload.get("is_anonymous", False)),
        is_dev=False,
    )
    _put_cached_token_user(cache_key, user, token_exp=token_exp)
    return user


def _has_token_verifier_configured(settings: Settings) -> bool:
    supabase_url = settings.SUPABASE_URL.strip()
    anon_or_service = (
        settings.SUPABASE_ANON_KEY.strip() or settings.SUPABASE_SERVICE_ROLE_KEY.strip()
    )
    if supabase_url and anon_or_service:
        return True
    return bool(settings.SUPABASE_JWT_SECRET.strip())


def _extract_unverified_alg(token: str) -> str | None:
    if token.count(".") != 2:
        return None
    try:
        header = jwt.get_unverified_header(token)
    except jwt.PyJWTError:
        return None
    alg = header.get("alg") if isinstance(header, dict) else None
    return alg if isinstance(alg, str) else None


async def _verify_access_token(token: str, settings: Settings) -> AuthUser:
    """Verify a Bearer token via `GET {SUPABASE_URL}/auth/v1/user` (or `SUPABASE_JWT_SECRET` for HS256)."""
    jwt_secret = settings.SUPABASE_JWT_SECRET.strip()
    supabase_url = settings.SUPABASE_URL.strip().rstrip("/")
    api_key = (
        settings.SUPABASE_ANON_KEY.strip() or settings.SUPABASE_SERVICE_ROLE_KEY.strip()
    )

    if jwt_secret and (not (supabase_url and api_key) or _extract_unverified_alg(token) == "HS256"):
        payload = _decode_supabase_jwt(token, jwt_secret)
        return AuthUser(
            id=payload["sub"].strip(),
            email=payload.get("email") if isinstance(payload.get("email"), str) else None,
            role=str(payload.get("role") or "authenticated"),
            is_anonymous=bool(payload.get("is_anonymous", False)),
            is_dev=False,
        )

    if supabase_url and api_key:
        return await _verify_via_supabase_auth_api(
            token,
            supabase_url=supabase_url,
            api_key=api_key,
        )

    raise ApiError(
        "invalid_token",
        "Authentication verifier is not configured on this server.",
        401,
        headers={"WWW-Authenticate": "Bearer"},
    )


async def _ensure_profile_if_configured(user: AuthUser, settings: Settings) -> None:
    """Ensure a `public.profiles` row exists once per user when Supabase DB is configured."""
    if not is_supabase_configured(settings):
        return

    with _auth_cache_lock:
        if user.id in _verified_profiles:
            return

    try:
        await ensure_profile(
            user.id,
            display_name="Ada" if user.is_dev else None,
            is_anonymous=user.is_anonymous,
        )
    except Exception as exc:
        # `on_auth_user_created` -> `handle_new_user()` already inserts `profiles` for real users;
        # log if PostgREST is unreachable or unmocked in an isolated unit test.
        logger.warning("Could not verify profile row for user %s: %s", user.id, type(exc).__name__)
        return

    with _auth_cache_lock:
        if len(_verified_profiles) >= _MAX_PROFILE_CACHE:
            _verified_profiles.clear()
        _verified_profiles.add(user.id)


def _build_dev_fallback_user() -> AuthUser:
    return AuthUser(
        id=DEV_USER_ID,
        email="ada@wonderdive.local",
        role="authenticated",
        is_anonymous=True,
        is_dev=True,
    )


async def current_user(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
    settings: Settings = Depends(get_settings),
) -> AuthUser:
    """Authenticate caller via Supabase Auth (`GET /auth/v1/user`), or opted-in `AUTH_DEV_FALLBACK=true`."""
    existing_user = getattr(request.state, "user", None)
    if isinstance(existing_user, AuthUser):
        await _ensure_profile_if_configured(existing_user, settings)
        return existing_user

    has_bearer = (
        credentials is not None
        and credentials.scheme.lower() == "bearer"
        and bool(credentials.credentials.strip())
    )

    if has_bearer and credentials is not None:
        raw_token = credentials.credentials.strip()
        if not _has_token_verifier_configured(settings) and is_auth_dev_fallback_enabled(settings):
            logger.warning(
                "AUTH_DEV_FALLBACK=true with no token verifier configured; falling back to anonymous dev user (%s).",
                DEV_USER_ID,
            )
            dev_user = _build_dev_fallback_user()
            await _ensure_profile_if_configured(dev_user, settings)
            request.state.user = dev_user
            return dev_user

        user = await _verify_access_token(raw_token, settings)
        await _ensure_profile_if_configured(user, settings)
        request.state.user = user
        return user

    if is_auth_dev_fallback_enabled(settings) and not settings.SUPABASE_JWT_SECRET.strip():
        logger.warning(
            "AUTH_DEV_FALLBACK=true; falling back to anonymous dev user (%s).",
            DEV_USER_ID,
        )
        dev_user = _build_dev_fallback_user()
        await _ensure_profile_if_configured(dev_user, settings)
        request.state.user = dev_user
        return dev_user

    raise ApiError(
        "unauthorized",
        "Missing or invalid Authorization bearer token.",
        401,
        headers={"WWW-Authenticate": "Bearer"},
    )


@dataclass
class _Bucket:
    tokens: float
    updated_at: float


class TokenBucketLimiter:
    """Process-local thread-safe token-bucket rate limiter."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._buckets: dict[tuple[str, str], _Bucket] = {}

    def check(self, name: str, subject: str, *, per_minute: int, burst: int | None = None) -> None:
        if per_minute <= 0:
            raise ApiError("rate_limited", f"Rate limit exceeded for {name}.", 429, headers={"Retry-After": "60"})
        capacity = float(burst if burst is not None else per_minute)
        refill_per_sec = per_minute / 60.0
        now = time.monotonic()
        key = (name, subject)

        with self._lock:
            bucket = self._buckets.get(key)
            if bucket is None:
                if len(self._buckets) >= _MAX_BUCKETS:
                    oldest_key = min(self._buckets, key=lambda k: self._buckets[k].updated_at)
                    self._buckets.pop(oldest_key, None)
                self._buckets[key] = _Bucket(tokens=capacity - 1.0, updated_at=now)
                return

            elapsed = max(0.0, now - bucket.updated_at)
            available = min(capacity, bucket.tokens + elapsed * refill_per_sec)
            if available >= 1.0:
                bucket.tokens = available - 1.0
                bucket.updated_at = now
                return

            bucket.tokens = available
            bucket.updated_at = now
            retry_after = max(1, math.ceil((1.0 - available) / refill_per_sec))

        raise ApiError(
            "rate_limited",
            f"Rate limit exceeded for {name}. Try again in {retry_after}s.",
            429,
            headers={"Retry-After": str(retry_after)},
        )

    def reset(self) -> None:
        with self._lock:
            self._buckets.clear()


_limiter = TokenBucketLimiter()


def clear_auth_cache() -> None:
    """Clear in-memory verified-token and verified-profile caches."""
    with _auth_cache_lock:
        _token_cache.clear()
        _verified_profiles.clear()


def reset_rate_limits() -> None:
    """Clear all in-memory token buckets and auth caches (used in tests)."""
    _limiter.reset()
    clear_auth_cache()


async def _caller_subject(request: Request, settings: Settings) -> str:
    state_user = getattr(request.state, "user", None)
    if isinstance(state_user, AuthUser):
        return f"user:{state_user.id}"

    auth_header = request.headers.get("authorization", "")
    if auth_header.lower().startswith("bearer "):
        raw_token = auth_header[7:].strip()
        if raw_token and _has_token_verifier_configured(settings):
            try:
                user = await _verify_access_token(raw_token, settings)
                request.state.user = user
                return f"user:{user.id}"
            except ApiError:
                pass

    host = request.client.host if request.client and request.client.host else "local"
    return f"ip:{host}"


def rate_limit(
    name: str,
    per_minute: int = 60,
    *,
    burst: int | None = None,
) -> Callable[..., Coroutine[Any, Any, None]]:
    """FastAPI dependency enforcing a token-bucket limit per caller (`rate_limit("ask", per_minute=20)`)."""
    if per_minute < 0:
        raise ValueError("per_minute must be >= 0")

    async def _dependency(
        request: Request,
        settings: Settings = Depends(get_settings),
    ) -> None:
        subject = await _caller_subject(request, settings)
        _limiter.check(name, subject, per_minute=per_minute, burst=burst)

    return _dependency
