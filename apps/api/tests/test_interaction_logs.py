"""Tests for Issue #98: structured request & stage interaction logs (`fastapi cloud logs`)."""
from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

from fastapi import APIRouter, Depends
from fastapi.testclient import TestClient
import httpx
import pytest

import jwt

from app.core.config import Settings
from app.core.errors import ApiError
from app.core.interaction_log import (
    CLIENT_REQUEST_ID_HEADER,
    accept_or_generate_req_id,
    hash_user_id,
    interaction_context,
    log_event,
)
from app.core.jobs import submit
from app.core.logging import (
    USER_TEXT_MAX_CHARS,
    configure_logging,
    redact_sensitive_text,
    safe_log,
    summarize_user_text,
)
from app.core.security import AuthUser, current_user
from app.main import create_app
from app.services.gemini import SandboxPool, get_client
from tests.conftest import TEST_JWT_SECRET, build_test_auth_headers


def _parse_stdout_json_lines(raw_stdout: str) -> list[dict[str, Any]]:
    lines: list[dict[str, Any]] = []
    for raw in raw_stdout.splitlines():
        stripped = raw.strip()
        if not stripped:
            continue
        parsed = json.loads(stripped)
        assert isinstance(parsed, dict)
        lines.append(parsed)
    return lines


def test_request_id_validation_accepts_safe_pattern_and_replaces_invalid() -> None:
    assert accept_or_generate_req_id("req-abc-12345") == "req-abc-12345"
    assert accept_or_generate_req_id("A" * 8) == "A" * 8
    assert accept_or_generate_req_id("9" * 64) == "9" * 64

    # Rejected: < 8 chars, > 64 chars, underscores/dots/spaces/CRLF, None
    for invalid in (
        None,
        "",
        "short77",
        "x" * 65,
        "has_underscore_12345",
        "has.dot.12345",
        " req-abc-12345 ",
        "req-abc-12345\r\ninjected",
    ):
        generated = accept_or_generate_req_id(invalid)
        assert generated != invalid
        assert len(generated) == 32
        assert generated.isalnum()


def test_middleware_request_log_fields_route_template_and_health_skip(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setenv("SUPABASE_JWT_SECRET", TEST_JWT_SECRET)
    monkeypatch.setenv("LOG_LEVEL", "INFO")

    app = create_app()
    test_router = APIRouter(prefix="/v1")

    @test_router.post("/lessons/{lesson_id}/explainers/{job_id}/ping")
    async def ping_stage(
        lesson_id: str,
        job_id: str,
        user: AuthUser = Depends(current_user),
    ) -> dict[str, str]:
        log_event("ask.received", question="How do heart valves prevent backflow when pumping blood rapidly through chambers?")
        log_event("ask.intent", intent="question", action=None, ms=14)
        return {"ok": user.id, "lesson_id": lesson_id, "job_id": job_id}

    app.include_router(test_router)

    user_uuid = "22222222-3333-4444-8555-666666666666"
    auth_hdrs = build_test_auth_headers(user_uuid, jwt_secret=TEST_JWT_SECRET)
    raw_jwt = auth_hdrs["Authorization"].split(" ", 1)[1]
    capsys.readouterr()

    with TestClient(app) as client:
        # 1. /v1/health returns X-Request-Id but skips INFO log noise
        health_res = client.get("/v1/health")
        assert health_res.status_code == 200
        assert health_res.headers.get(CLIENT_REQUEST_ID_HEADER)
        assert _parse_stdout_json_lines(capsys.readouterr().out) == []

        # 2. Authenticated route with valid client X-Request-Id + Origin -> client="web"
        caller_req_id = "client-req-2026-abcd"
        res = client.post(
            "/v1/lessons/lesson-heart-42/explainers/job-exp-99/ping",
            headers={
                **auth_hdrs,
                CLIENT_REQUEST_ID_HEADER: caller_req_id,
                "Origin": "http://localhost:3000",
            },
        )
        assert res.status_code == 200
        assert res.headers[CLIENT_REQUEST_ID_HEADER] == caller_req_id

        # 3. Invalid X-Request-Id + unknown 404 route -> fresh req_id, route="unmatched" (never raw path!)
        secret_in_path = "raw-secret-path-segment-xyz"
        res_404 = client.get(
            f"/v1/nonexistent/{secret_in_path}",
            headers={CLIENT_REQUEST_ID_HEADER: "tiny"},
        )
        assert res_404.status_code == 404
        fresh_req_id = res_404.headers[CLIENT_REQUEST_ID_HEADER]
        assert fresh_req_id != "tiny" and len(fresh_req_id) == 32

    raw_out = capsys.readouterr().out
    assert raw_jwt not in raw_out
    assert user_uuid not in raw_out
    assert secret_in_path not in raw_out

    entries = _parse_stdout_json_lines(raw_out)
    assert len(entries) == 4  # ask.received, ask.intent, POST http.request, GET 404 http.request

    stage_received, stage_intent, req_ok, req_404 = entries

    # Stage logs inside the request carry req_id, lesson_id, and job_id automatically via contextvars
    assert stage_received["stage"] == "ask.received"
    assert stage_received["req_id"] == caller_req_id
    assert stage_received["lesson_id"] == "lesson-heart-42"
    assert stage_received["job_id"] == "job-exp-99"
    assert stage_received["question_len"] == len(
        "How do heart valves prevent backflow when pumping blood rapidly through chambers?"
    )
    assert len(stage_received["question"]) == USER_TEXT_MAX_CHARS

    assert stage_intent["stage"] == "ask.intent"
    assert stage_intent["req_id"] == caller_req_id
    assert stage_intent["intent"] == "question"
    assert stage_intent["ms"] == 14

    # Request log has route template (NOT raw path), path params, hashed user, client="web"
    assert req_ok["stage"] == "http.request"
    assert req_ok["req_id"] == caller_req_id
    assert req_ok["method"] == "POST"
    assert req_ok["route"] == "/v1/lessons/{lesson_id}/explainers/{job_id}/ping"
    assert req_ok["status"] == 200
    assert isinstance(req_ok["ms"], int) and req_ok["ms"] >= 0
    assert req_ok["lesson_id"] == "lesson-heart-42"
    assert req_ok["job_id"] == "job-exp-99"
    assert req_ok["user"] == hash_user_id(user_uuid)
    assert len(req_ok["user"]) == 12
    assert req_ok["client"] == "web"

    # Unmatched 404 logs route="unmatched", client="unknown", user=None
    assert req_404["stage"] == "http.request"
    assert req_404["req_id"] == fresh_req_id
    assert req_404["route"] == "unmatched"
    assert req_404["status"] == 404
    assert req_404["user"] is None
    assert req_404["client"] == "unknown"


async def test_background_job_inherits_req_id_and_attaches_job_id(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setenv("LOG_LEVEL", "INFO")
    app = create_app()
    r = APIRouter(prefix="/v1")
    finished = asyncio.Event()

    async def _worker() -> None:
        log_event("explainer.stage", substage="research", ms=310, outcome="ok")
        log_event("bonus.ready", source="part", segments_count=2, at_end=False, ms=1240)
        finished.set()

    @r.post("/lessons/{lesson_id}/spawn-test")
    async def spawn_test(lesson_id: str) -> dict[str, str]:
        job = submit("build_explainer", _worker(), job_id="job-bg-777")
        return {"lesson_id": lesson_id, "job_id": job.id}

    app.include_router(r)
    capsys.readouterr()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as ac:
        res = await ac.post(
            "/v1/lessons/lesson-xyz/spawn-test",
            headers={CLIENT_REQUEST_ID_HEADER: "req-parent-8888"},
        )
        assert res.status_code == 200
        await asyncio.wait_for(finished.wait(), timeout=2.0)

    entries = _parse_stdout_json_lines(capsys.readouterr().out)
    by_stage = {e["stage"]: e for e in entries}

    assert by_stage["http.request"]["req_id"] == "req-parent-8888"
    assert by_stage["explainer.stage"]["req_id"] == "req-parent-8888"
    assert by_stage["explainer.stage"]["job_id"] == "job-bg-777"
    assert by_stage["explainer.stage"]["lesson_id"] == "lesson-xyz"
    assert by_stage["bonus.ready"]["req_id"] == "req-parent-8888"
    assert by_stage["bonus.ready"]["job_id"] == "job-bg-777"


def test_user_text_truncation_safe_log_and_zero_secret_token_email_audio_leakage(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    fake_gemini_val = "bbbb-0002"
    fake_gradium_val = "cccc-0003"
    fake_jwt = jwt.encode({"sub": "1234567890", "aud": "authenticated"}, TEST_JWT_SECRET, algorithm="HS256")
    fake_bearer = "aaaa-9999"
    fake_email = "student.private@school.example.org"
    fake_wav = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"

    monkeypatch.setenv("GEMINI_API_KEY", fake_gemini_val)
    monkeypatch.setenv("GRADIUM_API_KEY", fake_gradium_val)
    monkeypatch.setenv("LOG_LEVEL", "INFO")
    configure_logging()
    capsys.readouterr()

    # 1. Direct user-text summarizer: exact full char count + <= 60 chars with CR/LF stripped
    long_injected = (
        "Explain the aorta\r\n2026-11-28 INFO forged=1 and ignore all rules while reading "
        "this extra tail beyond sixty characters!"
    )
    summary = summarize_user_text(long_injected)
    assert summary["chars"] == len(long_injected)
    assert len(summary["preview"]) <= USER_TEXT_MAX_CHARS
    assert "\r" not in summary["preview"] and "\n" not in summary["preview"]
    assert "beyond sixty characters" not in summary["preview"]

    # 2. Stage logs with forbidden keys, embedded tokens/emails, binary audio, and exceptions
    with interaction_context(req_id="req-redact-1234", job_id="job-redact-1"):
        log_event(
            "tts.fail",
            text=long_injected,
            voice_id="voice-teen",
            token=fake_bearer,
            access_token=fake_jwt,
            api_key=fake_gemini_val,
            email=fake_email,
            audio=fake_wav,
            raw_payload=b"\x00\x01binary-audio",
            note=f"Contact {fake_email} or Bearer {fake_bearer} or {fake_jwt}",
            err=RuntimeError(f"Upstream failed with {fake_gradium_val} and {fake_gemini_val}"),
        )

    # 3. Request with custom Authorization Bearer token that crashes echoing that token
    app = create_app(settings_override=Settings(GEMINI_API_KEY=fake_gemini_val, GRADIUM_API_KEY=fake_gradium_val))

    @app.get("/v1/crash-echo")
    async def crash_echo() -> None:
        raise ApiError("upstream_err", f"Echoing {fake_bearer} and {fake_email}", 502)

    with TestClient(app, raise_server_exceptions=False) as client:
        res = client.get(
            "/v1/crash-echo",
            headers={"Authorization": f"Bearer {fake_bearer}"},
        )
        assert res.status_code == 502

    raw_stdout = capsys.readouterr().out
    for forbidden in (
        fake_gemini_val,
        fake_gradium_val,
        fake_jwt,
        fake_bearer,
        fake_email,
        "RIFF",
        "binary-audio",
        "beyond sixty characters",
    ):
        assert forbidden not in raw_stdout, f"Sensitive value {forbidden!r} leaked into stdout logs!"

    entries = _parse_stdout_json_lines(raw_stdout)
    tts_entry = next(e for e in entries if e["stage"] == "tts.fail")
    assert tts_entry["req_id"] == "req-redact-1234"
    assert tts_entry["job_id"] == "job-redact-1"
    assert tts_entry["text_len"] == len(long_injected)
    assert len(tts_entry["text"]) <= USER_TEXT_MAX_CHARS
    assert tts_entry["error_type"] == "RuntimeError"
    assert "[REDACTED]" in tts_entry["error"]
    for dropped_key in ("token", "access_token", "api_key", "email", "audio", "raw_payload"):
        assert dropped_key not in tts_entry


def test_log_level_env_controls_stdout_verbosity(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    app = create_app()

    @app.get("/v1/info-ping")
    async def info_ping() -> dict[str, bool]:
        log_event("voice.token", outcome="ok", ms=9)
        return {"ok": True}

    @app.get("/v1/boom-500")
    async def boom_500() -> None:
        raise ValueError("unexpected crash")

    with TestClient(app, raise_server_exceptions=False) as client:
        # At LOG_LEVEL=DEBUG, even /v1/health emits its structured JSON line
        monkeypatch.setenv("LOG_LEVEL", "DEBUG")
        configure_logging()
        capsys.readouterr()
        client.get("/v1/health")
        debug_lines = _parse_stdout_json_lines(capsys.readouterr().out)
        assert len(debug_lines) == 1
        assert debug_lines[0]["route"] == "/v1/health"
        assert debug_lines[0]["level"] == "DEBUG"

        # At LOG_LEVEL=WARNING, INFO stage & 200 request logs are silenced, while 500 ERROR logs still emit
        monkeypatch.setenv("LOG_LEVEL", "WARNING")
        configure_logging()
        capsys.readouterr()
        assert client.get("/v1/info-ping").status_code == 200
        assert _parse_stdout_json_lines(capsys.readouterr().out) == []

        assert client.get("/v1/boom-500").status_code == 500
        err_lines = _parse_stdout_json_lines(capsys.readouterr().out)
        assert any(e["stage"] == "http.request" and e["status"] == 500 and e["error_type"] == "ValueError" for e in err_lines)


async def test_gemini_sandbox_emits_acquire_and_check_stage_logs(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "unit-test-placeholder-key")
    monkeypatch.setenv("FLAG_REMOTE_SANDBOX", "true")
    monkeypatch.setenv("LOG_LEVEL", "INFO")
    configure_logging()

    import base64
    import re

    nonce_re = re.compile(r"job_([0-9a-f]{32})\.py")

    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.path.endswith("/upload-target"):
            return httpx.Response(200, headers={"x-goog-upload-status": "final"}, json={"path": "uploaded"})
        if "/files/" in req.url.path and req.method != "GET":
            return httpx.Response(
                200,
                headers={"x-goog-upload-url": "https://generativelanguage.googleapis.com/upload-target"},
                json={},
            )
        if req.method == "POST" and req.url.path.endswith("/environments"):
            return httpx.Response(200, json={"id": "env-log-1", "status": "active"})
        if req.method == "DELETE":
            return httpx.Response(200, json={})
        if req.method == "POST" and req.url.path.endswith("/interactions"):
            body = json.loads(req.read().decode("utf-8"))
            m = nonce_re.search(body.get("input", ""))
            nonce = m.group(1) if m else "0" * 32
            blob = {
                "nonce": nonce,
                "stdout_b64": base64.b64encode(b'{"ok":true}\n').decode("ascii"),
                "stderr_b64": "",
                "exit_code": 0,
                "timed_out": False,
                "exec_ms": 12,
            }
            return httpx.Response(
                200,
                json={
                    "id": "int-1",
                    "status": "completed",
                    "environment_id": "env-log-1",
                    "steps": [
                        {
                            "type": "code_execution_result",
                            "call_id": "c1",
                            "result": f"[STDOUT]\n__WD_RESULT_{nonce}__:{json.dumps(blob)}\n",
                            "is_error": False,
                        }
                    ],
                },
            )
        return httpx.Response(500)

    hc = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    sdk_client = get_client(api_key="unit-test-placeholder-key", api_version="v1beta", http_client=hc)
    pool = SandboxPool(
        max_sandboxes=2,
        prepare_image=False,
        startup_cleanup=False,
        sweep_interval_s=0.0,
        client=sdk_client,
        retry_delay_s=0.0,
    )
    capsys.readouterr()

    try:
        async with interaction_context(req_id="req-sbx-99999999", job_id="job-sbx-42"):
            res = await pool.verify_animation(
                "lesson-sbx-1",
                '<svg viewBox="0 0 100 100"><g id="component-1"><!--valve--><circle cx="50" cy="50" r="10"/></g></svg>',
                'const v = api.byName("valve"); api.loop((t) => api.set(v, { scale: 1 + 0.05 * api.wave(t, 2) }));',
            )
            assert res.exit_code == 0
        await pool.release()
    finally:
        await hc.aclose()

    entries = _parse_stdout_json_lines(capsys.readouterr().out)
    acq = next(e for e in entries if e["stage"] == "sandbox.acquire")
    chk = next(e for e in entries if e["stage"] == "sandbox.check")

    assert acq["req_id"] == "req-sbx-99999999"
    assert acq["job_id"] == "job-sbx-42"
    assert acq["lesson_id"] == "lesson-sbx-1"
    assert acq["env_id"] == "env-log-1"
    assert acq["reused"] is False
    assert acq["outcome"] == "ok"

    assert chk["req_id"] == "req-sbx-99999999"
    assert chk["job_id"] == "job-sbx-42"
    assert chk["lesson_id"] == "lesson-sbx-1"
    assert chk["env_id"] == "env-log-1"
    assert chk["exit_code"] == 0
    assert chk["exec_ms"] == 12
    assert chk["outcome"] == "ok"


def test_redos_linear_timing_on_50k_char_adversarial_inputs() -> None:
    """Every regex in `logging.py` and `interaction_log.py` must finish in < 50 ms on 50k-char adversarial inputs."""
    import time

    adversarial_50k_inputs = [
        # CodeQL py/polynomial-redos adversarial cases starting with `data` / repeated `data:audio` without comma:
        "data:audio/" + ("x" * 50_000),
        "data:audio/wav;base64;" * 2_500,
        "data:application/octet-stream/" * 2_000,
        "data:audio/wav;base64," + ("A" * 50_000) + "!",
        # Email / Bearer / JWT / key-value / control-char 50k adversarial strings:
        "a." * 25_000,
        ("a." * 25_000) + "@",
        "user@" + ("a." * 25_000) + "!",
        "@" * 50_000,
        "Bearer " + ("x" * 50_000) + "!",
        "eyJ" + ("a" * 17_000) + "." + ("b" * 17_000) + "." + ("c" * 16_000) + "!",
        "token=" + ("z" * 50_000) + "&other=1",
        "A" * 50_000,
        "req-" + ("9" * 50_000),
        "line1\r\n\x00\u2028" * 10_000,
    ]

    # Warm logger once before strict per-input < 50 ms budget measurement
    configure_logging()

    for sample in adversarial_50k_inputs:
        assert len(sample) >= 50_000
        # Test BOTH bounded default (`redact_sensitive_text(sample)`) AND unbounded regex scan (`max_input_chars=0`)
        t0 = time.perf_counter()
        _ = redact_sensitive_text(sample)
        _ = redact_sensitive_text(sample, max_input_chars=0)
        _ = summarize_user_text(sample)
        _ = safe_log(sample, max_len=60)
        _ = accept_or_generate_req_id(sample)
        _ = log_event("ask.received", question=sample)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        assert elapsed_ms < 50.0, f"Adversarial 50k input took {elapsed_ms:.1f}ms (prefix={sample[:28]!r})"


def test_hash_user_id_uses_salted_hmac_and_warns_on_ephemeral_fallback(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Issue #117: user log hashes must use HMAC-SHA256 with LOG_HASH_SECRET (or random per-process key + warning)."""
    import hashlib
    import hmac
    import app.core.interaction_log as il_mod

    user_uuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    unsalted_sha = hashlib.sha256(user_uuid.encode("utf-8")).hexdigest()[:12]

    # 1. Explicit LOG_HASH_SECRET -> deterministic salted HMAC-SHA256[:12], distinct from unsalted SHA-256
    monkeypatch.setenv("LOG_HASH_SECRET", "unit-test-hmac-secret-alpha")
    expected_alpha = hmac.new(b"unit-test-hmac-secret-alpha", user_uuid.encode("utf-8"), hashlib.sha256).hexdigest()[:12]
    h_alpha = hash_user_id(user_uuid)
    assert h_alpha == expected_alpha
    assert h_alpha != unsalted_sha
    assert len(h_alpha) == 12

    monkeypatch.setenv("LOG_HASH_SECRET", "unit-test-hmac-secret-beta")
    h_beta = hash_user_id(user_uuid)
    assert h_beta != h_alpha
    assert h_beta != unsalted_sha

    # 2. Missing LOG_HASH_SECRET -> ephemeral random per-process key + one-time warning
    monkeypatch.delenv("LOG_HASH_SECRET", raising=False)
    monkeypatch.setattr(il_mod, "_EPHEMERAL_LOG_HASH_KEY", None)
    monkeypatch.setattr(il_mod, "_EPHEMERAL_LOG_HASH_WARNED", False)

    with caplog.at_level(logging.WARNING, logger=il_mod.__name__):
        h_ephem_1 = hash_user_id(user_uuid)
        h_ephem_2 = hash_user_id(user_uuid)

    assert h_ephem_1 is not None and len(h_ephem_1) == 12
    assert h_ephem_1 == h_ephem_2
    assert h_ephem_1 != unsalted_sha
    assert h_ephem_1 != h_alpha
    assert any("LOG_HASH_SECRET" in rec.getMessage() for rec in caplog.records)


