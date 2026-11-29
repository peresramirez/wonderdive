"""Tests for FastAPI skeleton: /v1/health, /docs, config, flags, autodiscovery, errors, auth, rate limit, jobs."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

import jwt
import pytest
from fastapi import APIRouter, Depends, HTTPException
from fastapi.testclient import TestClient
from pydantic import BaseModel

import app.routers
import app.core.security as security_module
from app.core.config import (
    API_ROOT,
    FLAG_NAMES,
    REPO_ROOT,
    SecretRedactingFilter,
    Settings,
    _resolve_api_root,
    _resolve_repo_root,
    get_settings,
    install_secret_log_filter,
    redact_secrets,
    settings,
)
from app.core.errors import REQUEST_ID_HEADER, ApiError
from app.core.jobs import current_job, get_job, job_runner, record_stage, stage, submit
from app.core.logging import safe_log
from app.core.security import DEV_USER_ID, AuthUser, current_user, rate_limit
from app.main import create_app
from app.services.f13 import F13Error

_ENV_KEYS_TO_CLEAR = (
    "ESPRESSO_API_KEY",
    "GEMINI_API_KEY",
    "GRADIUM_API_KEY",
    "TAVILY_API_KEY",
    "SUPABASE_PROJECT_REF",
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_DB_PASSWORD",
    "SUPABASE_JWT_SECRET",
    "WEB_ORIGINS",
    *FLAG_NAMES,
)


@pytest.fixture(autouse=True)
def _clean_skeleton_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in _ENV_KEYS_TO_CLEAR:
        monkeypatch.delenv(key, raising=False)


# ── Health, OpenAPI docs, config & feature flags ────────────────────────────────────────────────────────────
def test_health_default_unconfigured_and_flags() -> None:
    with TestClient(create_app()) as client:
        res = client.get("/v1/health")

    assert res.status_code == 200
    assert res.headers.get(REQUEST_ID_HEADER)
    body = res.json()
    assert set(body.keys()) == {"ok", "version", "flags", "configured"}
    assert body["ok"] is True
    assert body["version"] == "0.1.0"

    expected_services = {"f13", "gemini", "gradium", "tavily", "supabase"}
    assert set(body["configured"].keys()) == expected_services
    assert all(v is False and isinstance(v, bool) for v in body["configured"].values())

    assert set(body["flags"].keys()) == set(FLAG_NAMES)
    assert len(body["flags"]) == 15
    assert body["flags"]["FLAG_OMNI_CLIPS"] is False
    for name in FLAG_NAMES:
        assert isinstance(body["flags"][name], bool)
        if name != "FLAG_OMNI_CLIPS":
            assert body["flags"][name] is True


def test_docs_and_openapi_are_served() -> None:
    with TestClient(create_app()) as client:
        docs_res = client.get("/docs")
        schema_res = client.get("/openapi.json")

    assert docs_res.status_code == 200
    assert "Swagger UI" in docs_res.text or "openapi" in docs_res.text.lower()
    assert schema_res.status_code == 200
    assert "/v1/health" in schema_res.json()["paths"]


def test_env_example_names_all_covered_in_settings() -> None:
    env_example_path = REPO_ROOT / ".env.example"
    if not env_example_path.is_file():
        pytest.skip(".env.example not present when apps/api runs outside monorepo")
    env_example = env_example_path.read_text(encoding="utf-8")
    names = [
        m.group(1)
        for line in env_example.splitlines()
        if (m := re.match(r"^\s*([A-Z0-9_]+)\s*=", line))
    ]
    assert len(names) >= 15
    for name in names:
        assert name in Settings.model_fields, f"Missing {name} in Settings"
    for extra in ("WEB_ORIGINS", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_JWT_SECRET"):
        assert extra in Settings.model_fields


def test_config_imports_cleanly_from_standalone_copy_without_parent_repo(tmp_path: Path) -> None:
    standalone_api = tmp_path / "standalone_api"
    shutil.copytree(
        API_ROOT,
        standalone_api,
        ignore=shutil.ignore_patterns(".venv", ".pytest_cache", "__pycache__", "*.pyc"),
    )

    script = (
        "import json\n"
        "from pathlib import Path\n"
        "from fastapi.testclient import TestClient\n"
        "import app.core.config as cfg\n"
        "from app.main import app\n"
        "s = cfg.Settings()\n"
        "gs = cfg.get_settings()\n"
        "with TestClient(app) as client:\n"
        "    health = client.get('/v1/health').json()\n"
        "print(json.dumps({\n"
        "    'config_file': str(Path(cfg.__file__).resolve()),\n"
        "    'api_root': str(cfg.API_ROOT),\n"
        "    'repo_root': str(cfg.REPO_ROOT),\n"
        "    'gemini_configured': s.configured()['gemini'] and gs.configured()['gemini'],\n"
        "    'omni_flag': health['flags']['FLAG_OMNI_CLIPS'],\n"
        "    'ok': health['ok'],\n"
        "}))\n"
    )
    env = {
        "PATH": os.environ.get("PATH", ""),
        "PYTHONPATH": str(standalone_api),
        "GEMINI_API_KEY": "aaaa-1111",
        "FLAG_OMNI_CLIPS": "on",
    }
    proc = subprocess.run(
        [sys.executable, "-c", script],
        cwd=str(standalone_api),
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    payload = json.loads(proc.stdout.strip().splitlines()[-1])
    resolved_dir = str(standalone_api.resolve())
    assert payload == {
        "config_file": str((standalone_api / "app" / "core" / "config.py").resolve()),
        "api_root": resolved_dir,
        "repo_root": resolved_dir,
        "gemini_configured": True,
        "omni_flag": True,
        "ok": True,
    }

    # Also verify shallow container paths like /app/app/core/config.py and /config.py never raise IndexError
    shallow_api = _resolve_api_root(Path("/app/app/core/config.py"))
    assert shallow_api == Path("/app")
    assert _resolve_repo_root(shallow_api) == Path("/app")
    assert _resolve_api_root(Path("/config.py")) == Path("/")


def test_configured_booleans_and_flag_overrides(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ESPRESSO_API_KEY", "aaaa-1111")
    monkeypatch.setenv("GEMINI_API_KEY", "bbbb-2222")
    monkeypatch.setenv("SUPABASE_URL", "https://example.supabase.co")
    # Supabase needs BOTH URL and service role key to report configured=True
    assert settings.configured() == {
        "f13": True,
        "gemini": True,
        "gradium": False,
        "tavily": False,
        "supabase": False,
    }

    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "cccc-3333")
    monkeypatch.setenv("GRADIUM_API_KEY", "dddd-4444")
    monkeypatch.setenv("TAVILY_API_KEY", "eeee-5555")
    monkeypatch.setenv("FLAG_OMNI_CLIPS", "on")
    monkeypatch.setenv("FLAG_RESEARCH", "off")

    with TestClient(create_app()) as client:
        body = client.get("/v1/health").json()

    assert body["configured"] == {
        "f13": True,
        "gemini": True,
        "gradium": True,
        "tavily": True,
        "supabase": True,
    }
    assert body["flags"]["FLAG_OMNI_CLIPS"] is True
    assert body["flags"]["FLAG_RESEARCH"] is False


def test_cors_from_web_origins(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("WEB_ORIGINS", "https://wonderdive.vercel.app/, http://localhost:3000")
    cfg = get_settings()
    assert cfg.WEB_ORIGINS == ["https://wonderdive.vercel.app", "http://localhost:3000"]

    with TestClient(create_app()) as client:
        allowed = client.options(
            "/v1/health",
            headers={
                "Origin": "https://wonderdive.vercel.app",
                "Access-Control-Request-Method": "GET",
            },
        )
        blocked = client.options(
            "/v1/health",
            headers={
                "Origin": "https://evil.example.com",
                "Access-Control-Request-Method": "GET",
            },
        )

    assert allowed.headers.get("access-control-allow-origin") == "https://wonderdive.vercel.app"
    assert "access-control-allow-origin" not in blocked.headers


# ── Router autodiscovery ────────────────────────────────────────────────────────────────────────────────────
def test_router_autodiscovery_mounts_modules_under_v1(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    routers_dir = tmp_path / "autodiscovered_routers"
    routers_dir.mkdir()

    (routers_dir / "alpha.py").write_text(
        "from fastapi import APIRouter\n"
        "router = APIRouter(prefix='/alpha', tags=['alpha'])\n"
        "@router.get('/ping')\n"
        "async def ping():\n"
        "    return {'source': 'alpha'}\n",
        encoding="utf-8",
    )
    # Router that already carries /v1 prefix must NOT become /v1/v1/beta
    (routers_dir / "beta.py").write_text(
        "from fastapi import APIRouter\n"
        "router = APIRouter(prefix='/v1/beta', tags=['beta'])\n"
        "@router.get('/ping')\n"
        "async def ping():\n"
        "    return {'source': 'beta'}\n",
        encoding="utf-8",
    )
    # Module without a `router` attribute should be skipped cleanly
    (routers_dir / "helpers.py").write_text("VALUE = 42\n", encoding="utf-8")
    # Private module (`_...`) should never be mounted
    (routers_dir / "_private.py").write_text(
        "from fastapi import APIRouter\n"
        "router = APIRouter(prefix='/secret')\n"
        "@router.get('/ping')\n"
        "async def ping():\n"
        "    return {'source': 'private'}\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(app.routers, "__path__", [str(routers_dir)])
    try:
        discovered_app = create_app()
        assert discovered_app.state.mounted_routers == ["app.routers.alpha", "app.routers.beta"]

        with TestClient(discovered_app) as client:
            assert client.get("/v1/alpha/ping").json() == {"source": "alpha"}
            assert client.get("/v1/beta/ping").json() == {"source": "beta"}
            assert client.get("/v1/v1/beta/ping").status_code == 404
            assert client.get("/v1/secret/ping").status_code == 404
    finally:
        for mod_name in ("app.routers.alpha", "app.routers.beta", "app.routers.helpers", "app.routers._private"):
            sys.modules.pop(mod_name, None)


# ── Request ID & docs/api.md JSON error shape ──────────────────────────────────────────────────────────────
class _SampleBody(BaseModel):
    prompt: str


def test_error_handlers_and_request_id_shape() -> None:
    test_app = create_app()
    r = APIRouter(prefix="/v1")

    @r.get("/err-api")
    async def err_api() -> None:
        raise ApiError("f13_timeout", "F13 timed out after 300s.", 504)

    @r.get("/err-f13")
    async def err_f13() -> None:
        raise F13Error("rate_limit_exceeded", "Slow down.", status=429, retry_after=2.0)

    @r.get("/err-http")
    async def err_http() -> None:
        raise HTTPException(status_code=403, detail="Not owner of lesson.")

    @r.post("/err-val")
    async def err_val(body: _SampleBody) -> dict[str, str]:
        return {"prompt": body.prompt}

    @r.get("/err-boom")
    async def err_boom() -> None:
        raise RuntimeError("boom internal details")

    test_app.include_router(r)

    with TestClient(test_app, raise_server_exceptions=False) as client:
        # Caller-provided safe request ID is preserved
        res_api = client.get("/v1/err-api", headers={REQUEST_ID_HEADER: "req-abc-123"})
        assert res_api.status_code == 504
        assert res_api.headers[REQUEST_ID_HEADER] == "req-abc-123"
        assert res_api.json() == {
            "error": {"code": "f13_timeout", "message": "F13 timed out after 300s."},
            "request_id": "req-abc-123",
        }

        # Unsafe X-Request-ID header is replaced with a generated ID
        res_missing = client.get("/v1/unknown-route", headers={REQUEST_ID_HEADER: "bad header\r\ninject"})
        assert res_missing.status_code == 404
        gen_rid = res_missing.headers[REQUEST_ID_HEADER]
        assert gen_rid != "bad header\r\ninject" and len(gen_rid) == 32
        assert res_missing.json()["error"]["code"] == "not_found"
        assert res_missing.json()["request_id"] == gen_rid

        # F13Error maps cleanly with Retry-After
        res_f13 = client.get("/v1/err-f13")
        assert res_f13.status_code == 429
        assert res_f13.headers["Retry-After"] == "2"
        assert res_f13.json()["error"]["code"] == "f13_rate_limit_exceeded"

        # HTTPException
        res_http = client.get("/v1/err-http")
        assert res_http.status_code == 403
        assert res_http.json()["error"] == {"code": "forbidden", "message": "Not owner of lesson."}

        # RequestValidationError (422)
        res_val = client.post("/v1/err-val", json={})
        assert res_val.status_code == 422
        assert res_val.json()["error"]["code"] == "validation_error"
        assert "prompt" in res_val.json()["error"]["message"]

        # Unexpected exception hides internal details behind 500 internal_error
        res_boom = client.get("/v1/err-boom")
        assert res_boom.status_code == 500
        assert res_boom.json()["error"] == {
            "code": "internal_error",
            "message": "Internal server error.",
        }


# ── Auth (current_user) & Token-bucket rate limiter ────────────────────────────────────────────────────────
def test_current_user_falls_back_to_logged_anonymous_dev_user(caplog: pytest.LogCaptureFixture) -> None:
    test_app = create_app()

    @test_app.get("/v1/whoami")
    async def whoami(user: AuthUser = Depends(current_user)) -> dict[str, object]:
        return {"id": user.id, "sub": user["sub"], "is_anonymous": user.is_anonymous, "is_dev": user.is_dev}

    with caplog.at_level(logging.WARNING, logger="app.security"):
        with TestClient(test_app) as client:
            res = client.get("/v1/whoami")

    assert res.status_code == 200
    assert res.json() == {
        "id": DEV_USER_ID,
        "sub": DEV_USER_ID,
        "is_anonymous": True,
        "is_dev": True,
    }
    assert any("anonymous dev user" in rec.getMessage() for rec in caplog.records)


def test_current_user_verifies_supabase_jwt_when_secret_is_set(monkeypatch: pytest.MonkeyPatch) -> None:
    jwt_secret = "aaaa" * 8
    monkeypatch.setenv("SUPABASE_JWT_SECRET", jwt_secret)

    test_app = create_app()

    @test_app.get("/v1/whoami")
    async def whoami(user: AuthUser = Depends(current_user)) -> AuthUser:
        return user

    now = int(time.time())
    valid_token = jwt.encode(
        {
            "sub": "11111111-2222-3333-4444-555555555555",
            "email": "learner@example.com",
            "aud": "authenticated",
            "role": "authenticated",
            "is_anonymous": False,
            "exp": now + 300,
        },
        jwt_secret,
        algorithm="HS256",
    )
    expired_token = jwt.encode(
        {"sub": "11111111-2222-3333-4444-555555555555", "aud": "authenticated", "exp": now - 10},
        jwt_secret,
        algorithm="HS256",
    )
    wrong_sig_token = jwt.encode(
        {"sub": "11111111-2222-3333-4444-555555555555", "aud": "authenticated", "exp": now + 300},
        "bbbb" * 8,
        algorithm="HS256",
    )
    wrong_aud_token = jwt.encode(
        {"sub": "11111111-2222-3333-4444-555555555555", "aud": "other-service", "exp": now + 300},
        jwt_secret,
        algorithm="HS256",
    )

    with TestClient(test_app) as client:
        missing = client.get("/v1/whoami")
        assert missing.status_code == 401
        assert missing.json()["error"]["code"] == "unauthorized"

        ok = client.get("/v1/whoami", headers={"Authorization": f"Bearer {valid_token}"})
        assert ok.status_code == 200
        assert ok.json()["id"] == "11111111-2222-3333-4444-555555555555"
        assert ok.json()["email"] == "learner@example.com"
        assert ok.json()["is_dev"] is False

        expired = client.get("/v1/whoami", headers={"Authorization": f"Bearer {expired_token}"})
        assert expired.status_code == 401
        assert expired.json()["error"]["code"] == "token_expired"

        bad_sig = client.get("/v1/whoami", headers={"Authorization": f"Bearer {wrong_sig_token}"})
        assert bad_sig.status_code == 401
        assert bad_sig.json()["error"]["code"] == "invalid_token"

        bad_aud = client.get("/v1/whoami", headers={"Authorization": f"Bearer {wrong_aud_token}"})
        assert bad_aud.status_code == 401
        assert bad_aud.json()["error"]["code"] == "invalid_token"


def test_token_bucket_rate_limit_enforces_and_refills(monkeypatch: pytest.MonkeyPatch) -> None:
    fake_now = [1000.0]
    monkeypatch.setattr(security_module.time, "monotonic", lambda: fake_now[0])

    test_app = create_app()

    @test_app.post("/v1/ask-test", dependencies=[Depends(rate_limit("ask", per_minute=20, burst=2))])
    async def ask_test() -> dict[str, bool]:
        return {"ok": True}

    with TestClient(test_app) as client:
        assert client.post("/v1/ask-test").status_code == 200
        assert client.post("/v1/ask-test").status_code == 200

        limited = client.post("/v1/ask-test")
        assert limited.status_code == 429
        assert limited.headers.get("Retry-After") == "3"
        assert limited.json()["error"]["code"] == "rate_limited"

        # Advance clock by 3.1s -> 20/min = 1 token every 3.0s
        fake_now[0] += 3.1
        assert client.post("/v1/ask-test").status_code == 200


# ── Background job runner (core/jobs.py) ───────────────────────────────────────────────────────────────────
async def test_background_job_runner_tracks_status_and_stage_timings() -> None:
    async def sample_pipeline() -> dict[str, int]:
        assert current_job() is not None
        async with stage("research"):
            await asyncio.sleep(0.01)
        with stage("plan"):
            await asyncio.sleep(0.005)
        record_stage("f13_draw", 42)
        return {"segments": 3}

    job = submit("build_lesson", sample_pipeline())
    assert job.id
    assert get_job(job.id) is job

    result = await job.wait()
    assert result == {"segments": 3}
    assert job.status == "completed"
    assert job.result == {"segments": 3}
    assert job.error is None
    assert job.duration_ms is not None and job.duration_ms >= 10
    assert set(job.timings.keys()) == {"research", "plan", "f13_draw"}
    assert job.timings["research"] >= 5
    assert job.timings["f13_draw"] == 42


async def test_background_job_failure_records_redacted_error(monkeypatch: pytest.MonkeyPatch) -> None:
    secret_val = "ffff-6666"
    monkeypatch.setenv("TAVILY_API_KEY", secret_val)

    async def failing_job() -> None:
        raise RuntimeError(f"Upstream call failed with key {secret_val}")

    job = submit("failing_job", failing_job())
    with pytest.raises(RuntimeError):
        await job.wait()

    assert job.status == "failed"
    assert job.error is not None
    assert secret_val not in job.error
    assert "[REDACTED]" in job.error
    assert len(job_runner.list()) == 1


# ── Secret non-leakage across responses, repr(), and logs ──────────────────────────────────────────────────
def test_no_secret_values_appear_in_responses_repr_or_logs(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    fake_secrets = {
        "ESPRESSO_API_KEY": "aaaa-0001",
        "GEMINI_API_KEY": "bbbb-0002",
        "GRADIUM_API_KEY": "cccc-0003",
        "TAVILY_API_KEY": "dddd-0004",
        "SUPABASE_ANON_KEY": "eeee-0005",
        "SUPABASE_SERVICE_ROLE_KEY": "ffff-0006",
        "SUPABASE_DB_PASSWORD": "gggg-0007",
        "SUPABASE_JWT_SECRET": "hhhh-0008",
    }
    for k, v in fake_secrets.items():
        monkeypatch.setenv(k, v)
    monkeypatch.setenv("SUPABASE_URL", "https://example.supabase.co")

    install_secret_log_filter()
    test_app = create_app()

    @test_app.get("/v1/leak-api-err")
    async def leak_api_err() -> None:
        raise ApiError("upstream_failed", f"Failed using {fake_secrets['GEMINI_API_KEY']}", 502)

    @test_app.get("/v1/leak-crash")
    async def leak_crash() -> None:
        raise ValueError(f"Crashed with {fake_secrets['ESPRESSO_API_KEY']}")

    assert any(isinstance(f, SecretRedactingFilter) for f in logging.getLogger().filters)
    redacted_probe = redact_secrets(
        f"Debug check {fake_secrets['GRADIUM_API_KEY']} and {fake_secrets['TAVILY_API_KEY']}"
    )
    assert redacted_probe == "Debug check [REDACTED] and [REDACTED]"

    with caplog.at_level(logging.INFO):
        with TestClient(test_app, raise_server_exceptions=False) as client:
            r_health = client.get("/v1/health")
            r_api_err = client.get("/v1/leak-api-err")
            r_crash = client.get("/v1/leak-crash")

    assert any("[REDACTED]" in rec.getMessage() for rec in caplog.records)
    combined_output = "\n".join(
        [
            r_health.text,
            str(dict(r_health.headers)),
            r_api_err.text,
            r_crash.text,
            repr(get_settings()),
            str(get_settings()),
            repr(settings),
            redacted_probe,
            *(rec.getMessage() for rec in caplog.records),
        ]
    )
    for env_name, secret_value in fake_secrets.items():
        assert secret_value not in combined_output, f"Secret for {env_name} leaked!"


def test_safe_log_strips_newlines_and_control_chars() -> None:
    forged = "lesson-1\r\n2026-11-28 INFO forged=true\nsecond\rthird\x00null\x1b[31mansi\u2028sep\u2029par"
    cleaned = safe_log(forged)
    assert "\n" not in cleaned
    assert "\r" not in cleaned
    assert "\x00" not in cleaned
    assert "\x1b" not in cleaned
    assert "\u2028" not in cleaned
    assert "\u2029" not in cleaned
    assert "lesson-1" in cleaned
    assert "forged=true" in cleaned
    assert safe_log(None) == ""
    assert len(safe_log("x" * 500, max_len=64)) == 64
