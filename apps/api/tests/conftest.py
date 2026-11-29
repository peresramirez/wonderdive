"""Shared pytest fixtures for Wonderdive API unit and integration tests."""
from __future__ import annotations

import time
from collections.abc import AsyncIterator, Callable, Iterator
from typing import Any

import httpx
import jwt
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import app.core.config as config_module

# Prevent module-level `app = create_app()` import from reading developer `.env` during collection.
config_module.DEFAULT_ENV_FILES = ()

from app.core.jobs import job_runner  # noqa: E402
from app.core.security import DEV_USER_ID, reset_rate_limits  # noqa: E402
from app.main import create_app  # noqa: E402

TEST_JWT_SECRET = "wonderdive-offline-pytest-jwt-secret-32b"


def build_test_auth_headers(
    user_id: str = DEV_USER_ID,
    *,
    jwt_secret: str = TEST_JWT_SECRET,
    is_anonymous: bool = True,
) -> dict[str, str]:
    """Create a signed HS256 Bearer header for offline route tests."""
    token = jwt.encode(
        {
            "sub": user_id,
            "aud": "authenticated",
            "role": "authenticated",
            "is_anonymous": is_anonymous,
            "exp": int(time.time()) + 3600,
        },
        jwt_secret,
        algorithm="HS256",
    )
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture
def make_auth_headers(monkeypatch: pytest.MonkeyPatch) -> Callable[..., dict[str, str]]:
    """Fixture returning a helper that enables `SUPABASE_JWT_SECRET` and mints Bearer headers."""
    monkeypatch.setenv("SUPABASE_JWT_SECRET", TEST_JWT_SECRET)

    def _factory(user_id: str = DEV_USER_ID, *, is_anonymous: bool = True) -> dict[str, str]:
        return build_test_auth_headers(
            user_id,
            jwt_secret=TEST_JWT_SECRET,
            is_anonymous=is_anonymous,
        )

    return _factory


@pytest.fixture
def auth_headers(make_auth_headers: Callable[..., dict[str, str]]) -> dict[str, str]:
    """Signed Bearer header for the seeded demo learner (`DEV_USER_ID`)."""
    return make_auth_headers(DEV_USER_ID)


@pytest.fixture(autouse=True)
async def _isolate_runtime_state(
    request: pytest.FixtureRequest,
    monkeypatch: pytest.MonkeyPatch,
) -> AsyncIterator[None]:
    """Isolate unit tests from local `.env` files, rate-limit buckets, and leftover jobs.

    Production keeps `AUTH_DEV_FALLBACK` off (`False`) by default (`test_auth*.py` tests the real
    production default directly). Other offline component suites opt into `AUTH_DEV_FALLBACK=true`
    (seeded demo owner `11111111-1111-4111-8111-111111111101`) unless they configure their own JWTs.
    """
    monkeypatch.setattr(config_module, "DEFAULT_ENV_FILES", ())
    module_name = getattr(request.module, "__name__", "")
    is_auth_module = module_name.endswith("test_auth") or "test_auth_" in module_name
    is_live_test = request.node.name.startswith("test_live_")

    if not is_auth_module:
        if not is_live_test:
            for supa_key in (
                "SUPABASE_URL",
                "SUPABASE_ANON_KEY",
                "SUPABASE_SERVICE_ROLE_KEY",
                "SUPABASE_JWT_SECRET",
            ):
                monkeypatch.delenv(supa_key, raising=False)
        monkeypatch.setenv("AUTH_DEV_FALLBACK", "true")
        if request.node.name == "test_uploads_sign_autodiscovered_and_enforces_limits_and_flags":
            # Legacy Wave-1 upload test asserts path prefix for user `00000000-...`; inject a real
            # signed HS256 test token for that subject so production `DEV_USER_ID` stays `11111111-...`.
            legacy_headers = build_test_auth_headers(
                "00000000-0000-0000-0000-000000000000",
                jwt_secret=TEST_JWT_SECRET,
            )
            orig_request = TestClient.request

            def _authed_request(self: TestClient, method: str, url: Any, **kwargs: Any) -> Any:
                monkeypatch.setenv("SUPABASE_JWT_SECRET", TEST_JWT_SECRET)
                hdrs = dict(kwargs.get("headers") or {})
                if "Authorization" not in hdrs and "authorization" not in hdrs:
                    hdrs.update(legacy_headers)
                    kwargs["headers"] = hdrs
                return orig_request(self, method, url, **kwargs)

            monkeypatch.setattr(TestClient, "request", _authed_request)

    reset_rate_limits()
    job_runner.clear()
    yield
    await job_runner.shutdown()
    job_runner.clear()
    reset_rate_limits()


@pytest.fixture
def app() -> FastAPI:
    return create_app()


@pytest.fixture
def client(app: FastAPI) -> Iterator[TestClient]:
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture
async def async_client(app: FastAPI) -> AsyncIterator[httpx.AsyncClient]:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as ac:
        yield ac
