"""End-to-end authentication, token cache, dev fallback, rate-limit, and live RLS tests (`#52`)."""
from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
import jwt
import pytest
import respx
from fastapi import APIRouter, Depends
from fastapi.testclient import TestClient

import app.core.security as security_module
from app.core.config import FLAG_NAMES, REPO_ROOT, install_secret_log_filter
from app.core.security import (
    DEV_USER_ID,
    SEEDED_DEMO_OWNER_ID,
    TOKEN_CACHE_TTL_SECONDS,
    AuthUser,
    clear_auth_cache,
    current_user,
    is_auth_dev_fallback_enabled,
    rate_limit,
    reset_rate_limits,
)
from app.main import create_app
from app.models.lessons import LessonCreateRequest, LessonCreateResponse
from app.services.supabase import (
    lessons,
    override_async_service_client,
    reset_supabase_clients,
)

FAKE_SUPABASE_URL = "https://wonderdive-auth-unit.supabase.co"
FAKE_ANON_KEY = "sb-anon-unit-placeholder-key"
FAKE_SERVICE_KEY = "sb-service-unit-placeholder-key"
FAKE_JWT_SECRET = "unit-test-hs256-jwt-secret-32bytes!"
ZERO_UUID = "00000000-0000-0000-0000-000000000000"

_AUTH_ENV_KEYS = (
    "AUTH_DEV_FALLBACK",
    "SUPABASE_PROJECT_REF",
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_DB_PASSWORD",
    "SUPABASE_JWT_SECRET",
    "GRADIUM_API_KEY",
    *FLAG_NAMES,
)


def _read_dotenv_dict(dotenv_path: Path) -> dict[str, str]:
    """Read key-value pairs from local `.env` for gated live tests without printing values."""
    if not dotenv_path.is_file():
        return {}
    parsed: dict[str, str] = {}
    for raw_line in dotenv_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        clean_key = key.removeprefix("export ").strip()
        clean_val = val.strip()
        if len(clean_val) >= 2 and clean_val[0] == clean_val[-1] and clean_val[0] in ("'", '"'):
            clean_val = clean_val[1:-1]
        if clean_key and clean_val:
            parsed[clean_key] = clean_val
    return parsed


def _live_supabase_creds() -> tuple[str, str, str] | None:
    file_env = _read_dotenv_dict(REPO_ROOT / ".env")
    url = (os.environ.get("SUPABASE_URL") or file_env.get("SUPABASE_URL") or "").strip().rstrip("/")
    anon = (os.environ.get("SUPABASE_ANON_KEY") or file_env.get("SUPABASE_ANON_KEY") or "").strip()
    service = (
        os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
        or file_env.get("SUPABASE_SERVICE_ROLE_KEY")
        or ""
    ).strip()
    if url and anon and service:
        return url, anon, service
    return None


_INITIAL_SUPABASE_CREDS = _live_supabase_creds()
HAS_LIVE_SUPABASE = _INITIAL_SUPABASE_CREDS is not None


@pytest.fixture(autouse=True)
def _clean_auth_env(monkeypatch: pytest.MonkeyPatch) -> Any:
    for key in _AUTH_ENV_KEYS:
        monkeypatch.delenv(key, raising=False)
    clear_auth_cache()
    reset_rate_limits()
    reset_supabase_clients()
    yield
    clear_auth_cache()
    reset_rate_limits()
    reset_supabase_clients()


@dataclass
class _FakeResult:
    data: Any


class _FakeProfileTable:
    def __init__(self, store: "_FakeProfileSupabase") -> None:
        self._store = store
        self._op = "select"
        self._eq_id: str | None = None
        self._payload: dict[str, Any] = {}

    def select(self, *_cols: str) -> "_FakeProfileTable":
        self._op = "select"
        return self

    def eq(self, col: str, val: str) -> "_FakeProfileTable":
        if col == "id":
            self._eq_id = val
        return self

    def limit(self, _n: int) -> "_FakeProfileTable":
        return self

    def insert(self, payload: dict[str, Any]) -> "_FakeProfileTable":
        self._op = "insert"
        self._payload = dict(payload)
        return self

    def upsert(self, payload: dict[str, Any], *, on_conflict: str = "id") -> "_FakeProfileTable":
        self._op = "upsert"
        self._payload = dict(payload)
        return self

    async def execute(self) -> _FakeResult:
        self._store.table_calls += 1
        if self._op == "select":
            matches = [r for r in self._store.profiles if r.get("id") == self._eq_id]
            return _FakeResult(matches[:1])
        uid = str(self._payload["id"])
        existing = next((r for r in self._store.profiles if r.get("id") == uid), None)
        if existing is not None:
            existing.update(self._payload)
            return _FakeResult([dict(existing)])
        row = {
            "id": uid,
            "display_name": self._payload.get("display_name"),
            "audience": self._payload.get("audience", "teen"),
        }
        self._store.profiles.append(row)
        return _FakeResult([dict(row)])


class _FakeAuthAdmin:
    def __init__(self, store: "_FakeProfileSupabase") -> None:
        self._store = store

    async def create_user(self, attrs: dict[str, Any]) -> dict[str, Any]:
        self._store.admin_create_calls += 1
        uid = str(attrs["id"])
        meta = attrs.get("user_metadata") or {}
        if not any(p.get("id") == uid for p in self._store.profiles):
            self._store.profiles.append(
                {
                    "id": uid,
                    "display_name": meta.get("display_name"),
                    "audience": meta.get("audience", "teen"),
                }
            )
        return {"id": uid}


class _FakeAuthNamespace:
    def __init__(self, store: "_FakeProfileSupabase") -> None:
        self.admin = _FakeAuthAdmin(store)


class _FakeStorageBucket:
    async def create_signed_upload_url(self, path: str) -> dict[str, str]:
        return {
            "signed_url": f"{FAKE_SUPABASE_URL}/storage/v1/object/upload/sign/uploads/{path}?token=t",
            "path": path,
        }


class _FakeStorageNamespace:
    def from_(self, _bucket: str) -> _FakeStorageBucket:
        return _FakeStorageBucket()


class _FakeUploadsTable:
    def __init__(self, store: "_FakeProfileSupabase") -> None:
        self._store = store
        self._payload: dict[str, Any] = {}

    def insert(self, payload: dict[str, Any]) -> "_FakeUploadsTable":
        self._payload = dict(payload)
        return self

    async def execute(self) -> _FakeResult:
        self._store.uploads.append(dict(self._payload))
        return _FakeResult([dict(self._payload)])


class _FakeProfileSupabase:
    def __init__(self) -> None:
        self.profiles: list[dict[str, Any]] = []
        self.uploads: list[dict[str, Any]] = []
        self.table_calls = 0
        self.admin_create_calls = 0
        self.auth = _FakeAuthNamespace(self)
        self.storage = _FakeStorageNamespace()

    def table(self, name: str) -> Any:
        if name == "profiles":
            return _FakeProfileTable(self)
        if name == "uploads":
            return _FakeUploadsTable(self)
        raise AssertionError(f"Unexpected table {name}")


def _make_whoami_app() -> Any:
    app = create_app()
    router = APIRouter(prefix="/v1")

    @router.get("/whoami")
    async def whoami(user: AuthUser = Depends(current_user)) -> dict[str, Any]:
        return {
            "id": user.id,
            "sub": user.sub,
            "user_id": user.user_id,
            "email": user.email,
            "role": user.role,
            "is_anonymous": user.is_anonymous,
            "is_dev": user.is_dev,
        }

    app.include_router(router)
    return app


# ── 1. No token with fallback off -> 401 on write routes; health stays public ───────────────────────────────


def test_no_token_with_fallback_off_returns_401_while_health_stays_public(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("SUPABASE_URL", FAKE_SUPABASE_URL)
    monkeypatch.setenv("SUPABASE_ANON_KEY", FAKE_ANON_KEY)
    assert is_auth_dev_fallback_enabled() is False

    app = _make_whoami_app()
    with TestClient(app) as client:
        # Public health check never requires a token.
        health = client.get("/v1/health")
        assert health.status_code == 200
        assert health.json()["ok"] is True

        # Protected & write routes reject missing/malformed tokens with 401.
        for method, path, body in (
            ("GET", "/v1/whoami", None),
            ("POST", "/v1/uploads/sign", {"filename": "a.png", "mime": "image/png", "bytes": 128}),
            ("POST", "/v1/voice/token", None),
            ("POST", "/v1/tts", {"text": "Hello"}),
        ):
            res = client.request(method, path, json=body)
            assert res.status_code == 401, f"Expected 401 on {method} {path}, got {res.status_code}"
            assert res.headers.get("WWW-Authenticate") == "Bearer"
            assert res.json()["error"]["code"] == "unauthorized"

        # Non-bearer scheme or blank bearer token -> 401
        basic_res = client.get("/v1/whoami", headers={"Authorization": "Basic dXNlcjpwYXNz"})
        assert basic_res.status_code == 401
        assert basic_res.json()["error"]["code"] == "unauthorized"


# ── 2. Verify token via GET {SUPABASE_URL}/auth/v1/user + ~60s cache + invalid/expired -> 401 ───────────────


@respx.mock
def test_supabase_auth_user_verification_and_60s_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("SUPABASE_URL", FAKE_SUPABASE_URL)
    monkeypatch.setenv("SUPABASE_ANON_KEY", FAKE_ANON_KEY)

    fake_mono = [1_000.0]
    monkeypatch.setattr(security_module.time, "monotonic", lambda: fake_mono[0])

    anon_uid = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa"
    valid_token = "mock-supabase-access-tok-1"

    auth_route = respx.get(f"{FAKE_SUPABASE_URL}/auth/v1/user").mock(
        side_effect=lambda request: (
            httpx.Response(
                200,
                json={
                    "id": anon_uid,
                    "aud": "authenticated",
                    "role": "authenticated",
                    "email": "",
                    "is_anonymous": True,
                },
            )
            if (
                request.headers.get("apikey") == FAKE_ANON_KEY
                and request.headers.get("authorization") == f"Bearer {valid_token}"
            )
            else httpx.Response(
                403,
                json={"code": 403, "error_code": "bad_jwt", "msg": "invalid JWT"},
            )
        )
    )

    app = _make_whoami_app()
    with TestClient(app) as client:
        # 1st call hits GET /auth/v1/user and caches result.
        r1 = client.get("/v1/whoami", headers={"Authorization": f"Bearer {valid_token}"})
        assert r1.status_code == 200
        assert r1.json() == {
            "id": anon_uid,
            "sub": anon_uid,
            "user_id": anon_uid,
            "email": None,
            "role": "authenticated",
            "is_anonymous": True,
            "is_dev": False,
        }
        assert auth_route.call_count == 1

        # Calls within 60 s are served from cache (no extra GoTrue call).
        fake_mono[0] += 30.0
        r2 = client.get("/v1/whoami", headers={"Authorization": f"Bearer {valid_token}"})
        assert r2.status_code == 200
        assert r2.json()["id"] == anon_uid
        assert auth_route.call_count == 1

        # Raw token string is never stored as a plaintext cache key.
        assert all(valid_token not in k for k in security_module._token_cache.keys())

        # Advancing past TOKEN_CACHE_TTL_SECONDS (~60 s) re-verifies with Supabase Auth.
        fake_mono[0] += TOKEN_CACHE_TTL_SECONDS + 0.5
        r3 = client.get("/v1/whoami", headers={"Authorization": f"Bearer {valid_token}"})
        assert r3.status_code == 200
        assert auth_route.call_count == 2


@respx.mock
def test_invalid_and_expired_tokens_return_401(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("SUPABASE_URL", FAKE_SUPABASE_URL)
    monkeypatch.setenv("SUPABASE_ANON_KEY", FAKE_ANON_KEY)

    now = int(time.time())
    expired_es_like = jwt.encode(
        {"sub": "22222222-2222-4222-8222-222222222222", "aud": "authenticated", "exp": now - 30},
        FAKE_JWT_SECRET,
        algorithm="HS256",
    )
    short_lived_token = jwt.encode(
        {"sub": "33333333-3333-4333-8333-333333333333", "aud": "authenticated", "exp": now + 5},
        FAKE_JWT_SECRET,
        algorithm="HS256",
    )

    def _auth_handler(request: httpx.Request) -> httpx.Response:
        auth_hdr = request.headers.get("authorization", "")
        if auth_hdr == "Bearer bad-garbage-token":
            # Real hosted Supabase GoTrue returns 403 bad_jwt on malformed/forged tokens.
            return httpx.Response(
                403,
                json={"code": 403, "error_code": "bad_jwt", "msg": "unable to parse or verify signature"},
            )
        if auth_hdr == "Bearer server-reported-expired":
            return httpx.Response(
                401,
                json={"code": 401, "error_code": "bad_jwt", "msg": "Token is expired"},
            )
        if auth_hdr == f"Bearer {expired_es_like}":
            return httpx.Response(
                403,
                json={"code": 403, "error_code": "bad_jwt", "msg": "invalid claims"},
            )
        if auth_hdr == "Bearer wrong-aud-token":
            return httpx.Response(
                200,
                json={
                    "id": "44444444-4444-4444-8444-444444444444",
                    "aud": "other-project",
                    "role": "authenticated",
                },
            )
        if auth_hdr == f"Bearer {short_lived_token}":
            return httpx.Response(
                200,
                json={
                    "id": "33333333-3333-4333-8333-333333333333",
                    "aud": "authenticated",
                    "role": "authenticated",
                    "is_anonymous": True,
                },
            )
        return httpx.Response(401, json={"msg": "Unauthorized"})

    respx.get(f"{FAKE_SUPABASE_URL}/auth/v1/user").mock(side_effect=_auth_handler)

    app = _make_whoami_app()
    with TestClient(app) as client:
        bad = client.get("/v1/whoami", headers={"Authorization": "Bearer bad-garbage-token"})
        assert bad.status_code == 401
        assert bad.json()["error"]["code"] == "invalid_token"

        exp_srv = client.get("/v1/whoami", headers={"Authorization": "Bearer server-reported-expired"})
        assert exp_srv.status_code == 401
        assert exp_srv.json()["error"]["code"] == "token_expired"

        exp_claim = client.get("/v1/whoami", headers={"Authorization": f"Bearer {expired_es_like}"})
        assert exp_claim.status_code == 401
        assert exp_claim.json()["error"]["code"] == "token_expired"

        wrong_aud = client.get("/v1/whoami", headers={"Authorization": "Bearer wrong-aud-token"})
        assert wrong_aud.status_code == 401
        assert wrong_aud.json()["error"]["code"] == "invalid_token"

        # Token with 5s left succeeds initially, then evicts from cache once `exp` passes.
        ok_short = client.get("/v1/whoami", headers={"Authorization": f"Bearer {short_lived_token}"})
        assert ok_short.status_code == 200

        monkeypatch.setattr(security_module.time, "time", lambda: float(now + 10))
        after_exp = client.get("/v1/whoami", headers={"Authorization": f"Bearer {short_lived_token}"})
        assert after_exp.status_code == 401
        assert after_exp.json()["error"]["code"] == "token_expired"


# ── 3. Dev fallback switch (`AUTH_DEV_FALLBACK=true`, default false, seeded demo owner, never `0000...`) ────


def test_auth_dev_fallback_switch_uses_seeded_demo_owner_and_never_zero_uuid(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    assert DEV_USER_ID == SEEDED_DEMO_OWNER_ID == "11111111-1111-4111-8111-111111111101"
    assert DEV_USER_ID != ZERO_UUID

    # Default (unset) and explicit falsey values -> disabled (401)
    app = _make_whoami_app()
    for false_val in (None, "", "false", "FALSE", "0", "off", "no"):
        if false_val is None:
            monkeypatch.delenv("AUTH_DEV_FALLBACK", raising=False)
        else:
            monkeypatch.setenv("AUTH_DEV_FALLBACK", false_val)
        assert is_auth_dev_fallback_enabled() is False
        with TestClient(app) as client:
            res = client.get("/v1/whoami")
            assert res.status_code == 401

    # Opt-in `AUTH_DEV_FALLBACK=true` -> returns seeded demo owner (`11111111-1111-4111-8111-111111111101`)
    monkeypatch.setenv("AUTH_DEV_FALLBACK", "true")
    assert is_auth_dev_fallback_enabled() is True

    fake_supa = _FakeProfileSupabase()
    fake_supa.profiles.append({"id": SEEDED_DEMO_OWNER_ID, "display_name": "Ada", "audience": "teen"})

    with (
        override_async_service_client(fake_supa),
        caplog.at_level(logging.WARNING, logger="app.security"),
        TestClient(app) as client,
    ):
        res = client.get("/v1/whoami")
        assert res.status_code == 200
        body = res.json()
        assert body["id"] == SEEDED_DEMO_OWNER_ID
        assert body["id"] != ZERO_UUID
        assert body["is_dev"] is True
        assert any(SEEDED_DEMO_OWNER_ID in rec.getMessage() for rec in caplog.records)

        # Write route `/v1/uploads/sign` stores owner_id as the seeded demo owner, never `0000...`
        up = client.post(
            "/v1/uploads/sign",
            json={"filename": "diagram.png", "mime": "image/png", "bytes": 1024},
        )
        assert up.status_code == 200
        assert up.json()["path"].startswith(f"uploads/{SEEDED_DEMO_OWNER_ID}/")
        assert ZERO_UUID not in up.json()["path"]
        assert fake_supa.uploads[0]["owner_id"] == SEEDED_DEMO_OWNER_ID

    # Even with AUTH_DEV_FALLBACK=true, an invalid bearer token is rejected when verifier is configured.
    monkeypatch.setenv("SUPABASE_JWT_SECRET", FAKE_JWT_SECRET)
    with TestClient(app) as client:
        bad_tok = client.get("/v1/whoami", headers={"Authorization": "Bearer forged.jwt.token"})
        assert bad_tok.status_code == 401
        assert bad_tok.json()["error"]["code"] == "invalid_token"


# ── 4. Ensure `profiles` row exists for authenticated user & rate limits keyed by `user.id` ─────────────────


@respx.mock
def test_ensures_profile_row_once_per_user_and_keys_rate_limits_by_user_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("SUPABASE_URL", FAKE_SUPABASE_URL)
    monkeypatch.setenv("SUPABASE_ANON_KEY", FAKE_ANON_KEY)
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", FAKE_SERVICE_KEY)

    user_a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"
    user_b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2"

    # Two distinct tokens belonging to the SAME `user_a` (e.g. token refresh) + one for `user_b`.
    respx.get(f"{FAKE_SUPABASE_URL}/auth/v1/user").mock(
        side_effect=lambda req: httpx.Response(
            200,
            json={
                "id": user_a if "tok-a" in req.headers.get("authorization", "") else user_b,
                "aud": "authenticated",
                "role": "authenticated",
                "is_anonymous": True,
            },
        )
    )

    fake_supa = _FakeProfileSupabase()
    app = create_app()
    router = APIRouter(prefix="/v1")

    @router.post(
        "/limited-write",
        dependencies=[Depends(rate_limit("limited_write", per_minute=20, burst=2))],
    )
    async def limited_write(user: AuthUser = Depends(current_user)) -> dict[str, str]:
        return {"user_id": user.id}

    app.include_router(router)

    with override_async_service_client(fake_supa), TestClient(app) as client:
        # 1st call for user_a with tok-a-1 -> provisions missing profile row once.
        r1 = client.post("/v1/limited-write", headers={"Authorization": "Bearer tok-a-1"})
        assert r1.status_code == 200
        assert r1.json() == {"user_id": user_a}
        assert any(p["id"] == user_a for p in fake_supa.profiles)
        calls_after_first = fake_supa.table_calls

        # 2nd call for SAME user_a using a DIFFERENT refreshed token `tok-a-2`:
        # shares the `user:{user_a}` rate-limit bucket AND skips redundant profile DB queries!
        r2 = client.post("/v1/limited-write", headers={"Authorization": "Bearer tok-a-2"})
        assert r2.status_code == 200
        assert fake_supa.table_calls == calls_after_first

        # 3rd call for user_a exceeds burst=2 -> 429 rate_limited (proving bucket is `user:{id}`, not token hash!).
        r3 = client.post("/v1/limited-write", headers={"Authorization": "Bearer tok-a-2"})
        assert r3.status_code == 429
        assert r3.json()["error"]["code"] == "rate_limited"

        # Different authenticated user_b from the same IP has an independent bucket -> 200 OK.
        rb = client.post("/v1/limited-write", headers={"Authorization": "Bearer tok-b-1"})
        assert rb.status_code == 200
        assert rb.json() == {"user_id": user_b}
        assert any(p["id"] == user_b for p in fake_supa.profiles)


def test_auth_errors_never_leak_supabase_keys(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    secret_anon = "sb-anon-secret-value-98765"
    secret_srv = "sb-service-secret-value-54321"
    monkeypatch.setenv("SUPABASE_URL", FAKE_SUPABASE_URL)
    monkeypatch.setenv("SUPABASE_ANON_KEY", secret_anon)
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", secret_srv)
    install_secret_log_filter()

    with respx.mock:
        respx.get(f"{FAKE_SUPABASE_URL}/auth/v1/user").mock(
            return_value=httpx.Response(401, json={"msg": f"Invalid key {secret_anon}"})
        )
        app = _make_whoami_app()
        with TestClient(app) as client:
            res = client.get("/v1/whoami", headers={"Authorization": "Bearer bad-tok"})

    assert res.status_code == 401
    assert secret_anon not in res.text
    assert secret_srv not in res.text


# ── 5. Web auth + bearer header + Realtime session contract test (`apps/web/lib/{supabase,auth,api,realtime}.ts`)


def test_web_ensure_session_bearer_header_and_realtime_session() -> None:
    web_dir = REPO_ROOT / "apps" / "web"
    node_bin = shutil.which("node")
    if not node_bin or not (web_dir / "node_modules" / "vite").is_dir():
        pytest.skip("apps/web node_modules not installed in this environment")

    script = """
import assert from "node:assert/strict";
import { createServer } from "vite";

const vite = await createServer({
  root: process.cwd(),
  logLevel: "error",
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

try {
  // 1. Verify fixture mode leaves behavior unchanged and never calls Supabase Auth
  process.env.NEXT_PUBLIC_API_BASE_URL = "";
  process.env.NEXT_PUBLIC_SUPABASE_URL = "";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "";

  const supabaseMod = await vite.ssrLoadModule("/lib/supabase.ts");
  const authMod = await vite.ssrLoadModule("/lib/auth.ts");
  const apiMod = await vite.ssrLoadModule("/lib/api.ts");
  const realtimeMod = await vite.ssrLoadModule("/lib/realtime.ts");

  assert.equal(supabaseMod.getSupabaseBrowserClient(), null);
  assert.equal(await authMod.ensureSession(), null);
  const fixtureLesson = await apiMod.createLesson({
    prompt: "How does the heart pump blood?",
    audience: "teen",
    style: "cutout",
  });
  assert.equal(fixtureLesson.lesson_id, "heart");

  // 2. Verify live mode: single-flight signInAnonymously() once, persisted session, Bearer header, Realtime auth
  process.env.NEXT_PUBLIC_API_BASE_URL = "https://api.wonderdive.test";
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "public-anon-placeholder";

  let signInCalls = 0;
  const seenHeaders = [];
  const origFetch = globalThis.fetch;

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/auth/v1/signup")) {
      signInCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(JSON.stringify({
        access_token: "live-anon-jwt-xyz",
        token_type: "bearer",
        expires_in: 3600,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        refresh_token: "live-refresh-xyz",
        user: {
          id: "99999999-9999-4999-8999-999999999999",
          aud: "authenticated",
          role: "authenticated",
          is_anonymous: true,
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const hdrs = init?.headers ?? {};
    const authVal = hdrs instanceof Headers ? hdrs.get("Authorization") : (hdrs.Authorization ?? null);
    seenHeaders.push({ url: u, auth: authVal });
    if (u.endsWith("/v1/health")) {
      return new Response(JSON.stringify({
        ok: true,
        version: "0.1.0",
        flags: {},
        configured: { f13: true, gemini: true, gradium: true, tavily: true, supabase: true },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({
      lesson_id: "lesson-123",
      job_id: "job-123",
      status: "queued",
    }), { status: 202, headers: { "Content-Type": "application/json" } });
  };

  try {
    supabaseMod.resetSupabaseBrowserClient();
    authMod.resetAuthSessionState();

    // Public health stays unauthenticated without triggering signInAnonymously
    await apiMod.getHealth();
    assert.equal(signInCalls, 0);
    assert.equal(seenHeaders[0].auth, null);

    // Concurrent live API calls + realtime subscribe trigger signInAnonymously() ONCE and share the session
    const unsub = realtimeMod.subscribe("11111111-1111-4111-8111-111111111111", () => {});
    const [c1, c2] = await Promise.all([
      apiMod.createLesson({ prompt: "Topic 1", audience: "teen", style: "cutout" }),
      apiMod.createLesson({ prompt: "Topic 2", audience: "teen", style: "cutout" }),
    ]);
    unsub();

    assert.equal(signInCalls, 1, "signInAnonymously must only run once across concurrent requests");
    assert.equal(c1.lesson_id, "lesson-123");
    assert.equal(c2.lesson_id, "lesson-123");
    assert.equal(seenHeaders[1].auth, "Bearer live-anon-jwt-xyz");
    assert.equal(seenHeaders[2].auth, "Bearer live-anon-jwt-xyz");

    // Subsequent ensureSession() reuses persisted session without calling signInAnonymously again
    const reused = await authMod.ensureSession();
    assert.equal(reused?.access_token, "live-anon-jwt-xyz");
    assert.equal(signInCalls, 1);
  } finally {
    globalThis.fetch = origFetch;
  }

  console.log("WEB_AUTH_OK");
} finally {
  await vite.close();
}
process.exit(0);
"""
    proc = subprocess.run(
        [node_bin, "--input-type=module", "-e", script],
        cwd=str(web_dir),
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"Web auth check failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
    assert "WEB_AUTH_OK" in proc.stdout


# ── 6. Live hosted Supabase acceptance test: anon session -> POST /v1/lessons -> RLS isolation ───────────────


@pytest.mark.skipif(not HAS_LIVE_SUPABASE, reason="Hosted/local SUPABASE_URL + keys not configured")
async def test_live_hosted_supabase_anonymous_session_persists_lesson_and_enforces_rls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import struct
    from app.core.config import get_settings
    from app.core.jobs import get_job
    from app.jobs.build_lesson import (
        LESSON_STORE,
        BatchAnimItem,
        PipelineDeps,
        SandboxCheckResult,
        SupabaseBridge,
        WarmSandboxAdapter,
    )
    from app.jobs.lanes import LessonLanes
    from app.routers.lessons import get_pipeline_deps
    from app.services.f13 import DrawResult
    from app.services.gradium import SynthesizedSpeech, WordTiming
    from app.services.tavily import ResearchOutput
    from app.skills import SkillRunResult

    creds = _INITIAL_SUPABASE_CREDS or _live_supabase_creds()
    assert creds is not None
    supabase_url, anon_key, service_key = creds

    monkeypatch.setenv("SUPABASE_URL", supabase_url)
    monkeypatch.setenv("SUPABASE_ANON_KEY", anon_key)
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", service_key)
    monkeypatch.delenv("SUPABASE_JWT_SECRET", raising=False)
    monkeypatch.delenv("AUTH_DEV_FALLBACK", raising=False)
    assert is_auth_dev_fallback_enabled() is False

    sample_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300">'
        '<g data-part="gear"><circle cx="200" cy="150" r="60" fill="#e6b422"/></g>'
        "</svg>"
    )
    pcm = b"\x00\x00" * 4800
    fake_wav = (
        struct.pack(
            "<4sI4s4sIHHIIHH4sI",
            b"RIFF",
            36 + len(pcm),
            b"WAVE",
            b"fmt ",
            16,
            1,
            1,
            24000,
            48000,
            2,
            16,
            b"data",
            len(pcm),
        )
        + pcm
    )

    class _FastSandbox(WarmSandboxAdapter):
        async def acquire(self, lesson_id: str, settings: Any) -> dict[str, Any]:
            return {"status": "ready", "backend": "stub", "ms": 5}

        async def verify_batch(
            self, lesson_id: str, items: list[BatchAnimItem], settings: Any
        ) -> dict[int, SandboxCheckResult]:
            return {
                it.idx: SandboxCheckResult(ok=True, error=None, verified_remotely=True, ms=5)
                for it in items
            }

    async def _fake_skill(name: str, _payload: Any, **_kwargs: Any) -> SkillRunResult:
        if name == "storyboard":
            return SkillRunResult(
                skill=name,
                version="1.0.0",
                data={
                    "title": "How Bike Gears Multiply Force",
                    "hook": "Watch chainrings trade speed for climbing torque.",
                    "scenes": [
                        {
                            "scene_idx": 0,
                            "title": "Front and Rear Sprockets",
                            "goal": "Compare chainring teeth to rear cog teeth.",
                            "f13_request": "bicycle gears and chainring diagram, labelled",
                            "f13_kind": "diagram",
                            "scale": "30 cm",
                            "dive_into": "",
                        }
                    ],
                    "first_segment": {
                        "id": "seg-0",
                        "idx": 0,
                        "scene": 0,
                        "duration_s": 6.0,
                        "f13_request": "bicycle gears and chainring diagram, labelled",
                        "f13_kind": "diagram",
                        "narration": "Shifting to a larger rear cog multiplies torque for steep climbs.",
                        "animation_wish": "rotate gear smoothly",
                        "camera": {"hold": "full", "push_to": "part:gear", "dive_at_end": False, "zoom": 1.15},
                        "highlights": [{"part": "gear", "at_ms": 1200, "duration_ms": 1500}],
                    },
                },
                ms=10,
                model="gemini-4-hydrogen",
            )
        if name == "narrator":
            return SkillRunResult(
                skill=name,
                version="1.0.0",
                data={
                    "scene_idx": 0,
                    "audience": "teen",
                    "language": "en",
                    "tone_summary": "Crisp physics.",
                    "segments": [
                        {
                            "segment_idx": 0,
                            "narration": "Shifting to a larger rear cog multiplies torque for steep climbs.",
                            "estimated_duration_s": 6.0,
                            "focus_parts": ["gear"],
                        }
                    ],
                },
                ms=8,
                model="gemini-4-hydrogen",
            )
        if name == "lesson-planner":
            return SkillRunResult(
                skill=name,
                version="1.0.0",
                data={
                    "title": "How Bike Gears Multiply Force",
                    "audience": "teen",
                    "language": "en",
                    "outro": "Gear ratios trade pedal cadence for wheel torque.",
                    "scenes": [
                        {
                            "idx": 0,
                            "title": "Front and Rear Sprockets",
                            "f13_request": "bicycle gears and chainring diagram, labelled",
                            "f13_kind": "diagram",
                            "f13_labels": False,
                            "scale": "30 cm",
                            "dive_into": "",
                            "parts": [{"part_key": "gear", "name": "Gear", "note": "Transfers chain torque."}],
                        }
                    ],
                    "segments": [
                        {
                            "id": "seg-0",
                            "idx": 0,
                            "scene": 0,
                            "start_ms": 0,
                            "duration_ms": 6000,
                            "narration": "Shifting to a larger rear cog multiplies torque for steep climbs.",
                            "animation_wish": "rotate gear smoothly",
                            "camera": {"hold": "full", "push_to": "part:gear", "dive_at_end": False, "zoom": 1.15},
                            "highlights": [{"part": "gear", "at": 1200, "duration_ms": 1500}],
                        }
                    ],
                    "checkpoints": [],
                },
                ms=12,
                model="gemini-4-carbon",
            )
        raise AssertionError(f"Unexpected skill {name}")

    async def _fake_research(*_args: Any, **_kwargs: Any) -> ResearchOutput:
        return ResearchOutput(
            facts=[{"text": "Gear ratio equals driven teeth divided by driving teeth.", "source_url": "https://physics.example/gears"}],
            sources=[{"url": "https://physics.example/gears", "title": "Gear Ratios Explained", "snippet": "Torque and cadence."}],
            ms=5,
        )

    async def _fake_f13(req: str, *, labels: bool = False, language: str = "en") -> DrawResult:
        return DrawResult(request=req, svg=sample_svg, kind="diagram", labels=["Gear"], bytes=len(sample_svg), ms=5)

    async def _fake_tts(text: str, *, audience: str = "teen") -> SynthesizedSpeech:
        return SynthesizedSpeech(
            audio=fake_wav,
            duration=6.0,
            voice_id="v1",
            format="wav",
            timings=(WordTiming("Shifting", 0.05, 0.4),),
        )

    async def _fake_animate(*, wish: str, svg_meta: Any, previous: Any = None) -> dict[str, Any]:
        return {"code": "api.loop((t) => api.set(api.root, { rotate: api.wave(t, 2) * 5 }));", "summary": "Spin", "ms": 5}

    live_settings = get_settings()
    live_deps = PipelineDeps(
        run_skill_fn=_fake_skill,
        research_fn=_fake_research,
        f13_draw_fn=_fake_f13,
        tts_fn=_fake_tts,
        animate_fn=_fake_animate,
        sandbox=_FastSandbox(),
        supabase=SupabaseBridge(live_settings),
        lanes=LessonLanes(f13_min_interval_s=0.0),
    )

    app = create_app()
    app.dependency_overrides[get_pipeline_deps] = lambda: live_deps

    created_user_ids: list[str] = []
    created_lesson_id: str | None = None

    async with httpx.AsyncClient(timeout=25.0) as http:
        try:
            # 1. Fresh browser #1 -> anonymous Supabase sign-in (`POST /auth/v1/signup`)
            s1 = await http.post(
                f"{supabase_url}/auth/v1/signup",
                headers={"apikey": anon_key, "Content-Type": "application/json"},
                json={},
            )
            assert s1.status_code == 200, f"Anonymous sign-in #1 failed: {s1.status_code}"
            s1_data = s1.json()
            user_1_id = s1_data["user"]["id"]
            token_1 = s1_data["access_token"]
            assert s1_data["user"]["is_anonymous"] is True
            created_user_ids.append(user_1_id)

            # 2. Fresh browser #2 -> separate anonymous Supabase user
            s2 = await http.post(
                f"{supabase_url}/auth/v1/signup",
                headers={"apikey": anon_key, "Content-Type": "application/json"},
                json={},
            )
            assert s2.status_code == 200, f"Anonymous sign-in #2 failed: {s2.status_code}"
            s2_data = s2.json()
            user_2_id = s2_data["user"]["id"]
            token_2 = s2_data["access_token"]
            assert user_2_id != user_1_id
            created_user_ids.append(user_2_id)

            # 3. Verify `handle_new_user` trigger created `public.profiles` rows for both anonymous users
            prof_res = await http.get(
                f"{supabase_url}/rest/v1/profiles",
                params={"id": f"in.({user_1_id},{user_2_id})", "select": "id,audience"},
                headers={"apikey": service_key, "Authorization": f"Bearer {service_key}"},
            )
            assert prof_res.status_code == 200
            prof_ids = {r["id"] for r in prof_res.json()}
            assert prof_ids == {user_1_id, user_2_id}

            # 4. Call real `POST /v1/lessons` route: no token -> 401; health -> 200; valid token_1 -> 202 + persisted!
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as api_client:
                health = await api_client.get("/v1/health")
                assert health.status_code == 200

                no_tok = await api_client.post(
                    "/v1/lessons",
                    json={"prompt": "How do bike gears work?", "audience": "teen", "style": "cutout"},
                )
                assert no_tok.status_code == 401

                created = await api_client.post(
                    "/v1/lessons",
                    headers={"Authorization": f"Bearer {token_1}"},
                    json={"prompt": "How do bike gears work?", "audience": "teen", "style": "cutout"},
                )
                assert created.status_code == 202, created.text
                created_body = created.json()
                created_lesson_id = created_body["lesson_id"]
                job_id = created_body["job_id"]

                job = get_job(job_id)
                assert job is not None
                await job.wait()

                rec = LESSON_STORE.get(created_lesson_id)
                assert rec is not None
                assert rec.owner_id == user_1_id
                assert rec.timings.get("persistence") == "ok", f"Persistence degraded: {rec.timings}"

                # User 2 is also blocked by the API on private lesson read (`403 forbidden`)
                api_other = await api_client.get(
                    f"/v1/lessons/{created_lesson_id}",
                    headers={"Authorization": f"Bearer {token_2}"},
                )
                assert api_other.status_code == 403

                # 5. Direct hosted Supabase RLS check: owner (`token_1`) reads the persisted `lessons` row
                owner_read = await http.get(
                    f"{supabase_url}/rest/v1/lessons",
                    params={"id": f"eq.{created_lesson_id}", "select": "id,owner_id,visibility,status"},
                    headers={"apikey": anon_key, "Authorization": f"Bearer {token_1}"},
                )
                assert owner_read.status_code == 200
                assert owner_read.json() == [
                    {
                        "id": created_lesson_id,
                        "owner_id": user_1_id,
                        "visibility": "private",
                        "status": "ready",
                    }
                ]

                # 6. Another anonymous user (`token_2`) CANNOT read the private lesson under RLS
                other_private_read = await http.get(
                    f"{supabase_url}/rest/v1/lessons",
                    params={"id": f"eq.{created_lesson_id}", "select": "id,owner_id,visibility"},
                    headers={"apikey": anon_key, "Authorization": f"Bearer {token_2}"},
                )
                assert other_private_read.status_code == 200
                assert other_private_read.json() == []

                # 7. Share via real `POST /v1/lessons/{id}/share` + join via real `POST /v1/play/{slug}/join`
                share_res = await api_client.post(
                    f"/v1/lessons/{created_lesson_id}/share",
                    headers={"Authorization": f"Bearer {token_1}"},
                    json={"visibility": "unlisted"},
                )
                assert share_res.status_code == 200, share_res.text
                slug = share_res.json()["slug"]

                # Unlisted is still hidden from `user_2` before joining by slug (#29)
                before_join = await http.get(
                    f"{supabase_url}/rest/v1/lessons",
                    params={"id": f"eq.{created_lesson_id}", "select": "id"},
                    headers={"apikey": anon_key, "Authorization": f"Bearer {token_2}"},
                )
                assert before_join.json() == []

                join_res = await api_client.post(
                    f"/v1/play/{slug}/join",
                    headers={"Authorization": f"Bearer {token_2}"},
                    json={"display_name": "VisitorTwo"},
                )
                assert join_res.status_code == 200, join_res.text

                # Direct PostgREST `join_lesson_by_slug` RPC also grants RLS read to `token_2`
                rpc_join = await http.post(
                    f"{supabase_url}/rest/v1/rpc/join_lesson_by_slug",
                    headers={
                        "apikey": anon_key,
                        "Authorization": f"Bearer {token_2}",
                        "Content-Type": "application/json",
                    },
                    json={"p_slug": slug, "p_name": "VisitorTwo"},
                )
                assert rpc_join.status_code == 200

                after_join = await http.get(
                    f"{supabase_url}/rest/v1/lessons",
                    params={"id": f"eq.{created_lesson_id}", "select": "id,owner_id,visibility,status"},
                    headers={"apikey": anon_key, "Authorization": f"Bearer {token_2}"},
                )
                assert after_join.status_code == 200
                assert after_join.json() == [
                    {
                        "id": created_lesson_id,
                        "owner_id": user_1_id,
                        "visibility": "unlisted",
                        "status": "ready",
                    }
                ]

                print(
                    "\n[AUTH_E2E_LIVE_EVIDENCE]",
                    json.dumps(
                        {
                            "lesson_id": created_lesson_id,
                            "owner_id": user_1_id,
                            "other_anon_user_id": user_2_id,
                            "persistence": rec.timings.get("persistence"),
                            "owner_rls_rows": len(owner_read.json()),
                            "other_rls_rows_while_private": len(other_private_read.json()),
                            "other_api_status_while_private": api_other.status_code,
                            "other_rls_rows_before_slug_join": len(before_join.json()),
                            "share_slug": slug,
                            "other_rls_rows_after_slug_join": len(after_join.json()),
                        }
                    ),
                )
        finally:
            if created_lesson_id:
                await http.delete(
                    f"{supabase_url}/rest/v1/lessons",
                    params={"id": f"eq.{created_lesson_id}"},
                    headers={"apikey": service_key, "Authorization": f"Bearer {service_key}"},
                )
            for uid in created_user_ids:
                await http.delete(
                    f"{supabase_url}/auth/v1/admin/users/{uid}",
                    headers={"apikey": service_key, "Authorization": f"Bearer {service_key}"},
                )


def test_ci_security_workflow_write_endpoint_ast_check_passes_main_and_rejects_missing_guards(
    tmp_path: Any,
) -> None:
    """Execute the exact script from `.github/workflows/security.yml` ('Every API write endpoint enforces auth and rate_limit')
    against `apps/api/app/routers` AND against top-level + helper-indented broken routes (#121).
    """
    import subprocess
    import sys
    import textwrap
    from pathlib import Path
    import yaml

    repo_root = Path(__file__).resolve().parents[3]
    wf_path = repo_root / ".github" / "workflows" / "security.yml"
    wf = yaml.safe_load(wf_path.read_text(encoding="utf-8"))
    steps = wf["jobs"]["hygiene"]["steps"]
    step = next(
        s for s in steps if s.get("name") == "Every API write endpoint enforces auth and rate_limit"
    )
    run_cmd = step["run"]

    # 1. Passes on today's routers (including helper-indented @router.post / @router.api_route in demo.py)
    ok_proc = subprocess.run(
        ["bash", "-euo", "pipefail", "-c", run_cmd],
        cwd=str(repo_root),
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert ok_proc.returncode == 0, f"STDOUT:\n{ok_proc.stdout}\nSTDERR:\n{ok_proc.stderr}"
    assert "ok: all " in ok_proc.stdout

    # 2. Fails on an indented helper route missing `current_user` (even if a following route has both)
    fake_repo = tmp_path / "repo_missing_user"
    routers_dir = fake_repo / "apps" / "api" / "app" / "routers"
    routers_dir.mkdir(parents=True)
    (routers_dir / "sample.py").write_text(
        textwrap.dedent(
            """\
            from fastapi import APIRouter, Depends

            router = APIRouter()

            def _register_nested() -> None:
                @router.post("/nested", dependencies=[Depends(rate_limit("x", per_minute=10))])
                async def nested_missing_user() -> dict:
                    # current_user in a comment/body must NOT satisfy signature check
                    _ = "current_user"
                    return {"ok": True}

            @router.post("/top", dependencies=[Depends(rate_limit("x", per_minute=10))])
            async def top_ok(user=Depends(current_user)) -> dict:
                return {"ok": True}
            """
        ),
        encoding="utf-8",
    )
    fail_user = subprocess.run(
        ["bash", "-euo", "pipefail", "-c", run_cmd],
        cwd=str(fake_repo),
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert fail_user.returncode != 0
    assert "nested_missing_user (POST) is missing Depends(current_user)" in fail_user.stderr

    # 3. Fails on a route missing `rate_limit(...)`
    (routers_dir / "sample.py").write_text(
        textwrap.dedent(
            """\
            from fastapi import APIRouter, Depends

            router = APIRouter()

            @router.delete("/items/{item_id}")
            async def delete_missing_rl(item_id: str, user=Depends(current_user)) -> dict:
                return {"deleted": item_id}
            """
        ),
        encoding="utf-8",
    )
    fail_rl = subprocess.run(
        ["bash", "-euo", "pipefail", "-c", run_cmd],
        cwd=str(fake_repo),
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert fail_rl.returncode != 0
    assert "delete_missing_rl (DELETE) is missing rate_limit(...)" in fail_rl.stderr
