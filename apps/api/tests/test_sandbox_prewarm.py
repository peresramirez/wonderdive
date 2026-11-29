"""Unit and live integration tests for Google DeepMind sandbox startup pre-warming (#81).

Covers:
1. Non-blocking FastAPI lifespan startup + `/v1/health` `sandbox: {base_ready: bool, spare: n}` (booleans/counts only).
2. Lessons and bonus levels fork from the prepared base (~3 s live) or claim the warm spare (0 ms) and never
   prepare the base image inline (~69 s cold start).
3. Background refresh of both base image and spare warm sandbox before expiry (make-before-break).
4. `WARNING` logs with exception type and duration (`TimeoutError after 30.0s`) on warm-start failures in
   `build_lesson`, `build_explainer`, and background pre-warm, with secret redaction.
5. Stable per-instance `GEMINI_SANDBOX_WORKER_ID` for orphan cleanup without deleting active base/spare.
6. Live acceptance (`test_live_startup_prewarm_lesson_and_bonus_level_animations`): API startup -> `base_ready: true`
   -> lesson animation verified in sandbox (fork < 5 s) -> bonus level reports `animated: true`.
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import re
import time
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.core.config import Settings
from app.jobs.build_explainer import build_explainer, reset_explainer_state
from app.jobs.build_lesson import BatchAnimItem, SvgMetadata, WarmSandboxAdapter, extract_svg_metadata
from app.main import create_app
from app.services.f13 import DrawResult
from app.services.gemini import (
    SandboxPool,
    get_client,
    reset_clients,
    sandbox,
)
from app.services.gradium import SynthesizedSpeech, WordTiming

FAKE_KEY = "unit-test-placeholder-not-a-real-key"
_NONCE_RE = re.compile(r"job_([0-9a-f]{32})\.py")

# Auto-load root `.env` ONLY for `test_live_*` discovery when `GEMINI_API_KEY` is not already in env,
# never printing or logging any secret value.
_ROOT_ENV = Path(__file__).resolve().parents[3] / ".env"
_LIVE_ENV_CACHE: dict[str, str] = {}
try:
    if _ROOT_ENV.is_file():
        for _raw_line in _ROOT_ENV.read_text(encoding="utf-8").splitlines():
            _s = _raw_line.strip()
            if _s and not _s.startswith("#") and "=" in _s:
                _k, _v = _s.split("=", 1)
                _LIVE_ENV_CACHE[_k.strip()] = _v.strip().strip("\"'")
except OSError:
    pass

_HAS_LIVE_GEMINI_KEY = bool(os.environ.get("GEMINI_API_KEY") or _LIVE_ENV_CACHE.get("GEMINI_API_KEY"))

SAMPLE_HEART_SVG = """\
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 480" width="640" height="480">
  <rect data-role="background" width="640" height="480" fill="#ffffff"/>
  <g id="component-1" data-part="left-ventricle"><!--left ventricle--><circle cx="320" cy="260" r="70" fill="#ff6b6b"/></g>
  <g id="component-2" data-part="aorta"><!--aorta--><rect x="295" y="100" width="50" height="90" fill="#f06595"/></g>
  <g data-label="left-ventricle"><text data-role="label" x="420" y="260">Left ventricle</text></g>
  <g data-label="aorta"><text data-role="label" x="420" y="130">Aorta</text></g>
</svg>
"""


@pytest.fixture(autouse=True)
def _clean_prewarm_state(monkeypatch: pytest.MonkeyPatch, request: pytest.FixtureRequest):
    is_live = request.node.name.startswith("test_live_")
    if not is_live:
        monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)
        monkeypatch.delenv("GEMINI_SANDBOX_WORKER_ID", raising=False)
        monkeypatch.delenv("GEMINI_SANDBOX_PREPARE_INLINE", raising=False)
        monkeypatch.delenv("GEMINI_SANDBOX_PREWARM", raising=False)
        monkeypatch.delenv("FLAG_REMOTE_SANDBOX", raising=False)
    reset_clients()
    sandbox.reset_pool()
    reset_explainer_state()
    yield
    reset_clients()
    sandbox.reset_pool()
    reset_explainer_state()


def _extract_nonce(body: dict[str, Any]) -> str:
    raw = body.get("input") or ""
    text = raw if isinstance(raw, str) else json.dumps(raw)
    m = _NONCE_RE.search(text)
    return m.group(1) if m else "0" * 32


def _sentinel_payload(stdout: str = "READY\n", *, nonce: str = "0" * 32, env_id: str = "env-1") -> dict[str, Any]:
    blob = {
        "nonce": nonce,
        "stdout_b64": base64.b64encode(stdout.encode("utf-8")).decode("ascii"),
        "stderr_b64": "",
        "exit_code": 0,
        "timed_out": False,
        "exec_ms": 12,
    }
    return {
        "id": f"int-{env_id}",
        "status": "completed",
        "environment_id": env_id,
        "steps": [
            {
                "type": "code_execution_result",
                "call_id": "c1",
                "result": f"[STDOUT]\n__WD_RESULT_{nonce}__:{json.dumps(blob)}\n[STDERR]\n",
                "is_error": False,
            },
            {"type": "model_output", "content": [{"type": "text", "text": "READY"}]},
        ],
    }


def _make_async_sdk_client(async_handler):
    class _AsyncTransport(httpx.AsyncBaseTransport):
        async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
            return await async_handler(request)

    hc = httpx.AsyncClient(transport=_AsyncTransport())
    sdk_client = get_client(api_key=FAKE_KEY, api_version="v1beta", http_client=hc)
    return sdk_client, hc


# ── 1. Lifespan Non-Blocking Startup & `/v1/health` Contract ────────────────────────────────────────────────
async def test_lifespan_prewarms_in_background_never_blocking_startup_or_health(monkeypatch: pytest.MonkeyPatch):
    """Startup and `/v1/health` respond immediately while base + spare pre-warm in the background."""
    allow_base_finish = asyncio.Event()
    base_started = asyncio.Event()
    spare_ready_event = asyncio.Event()
    created_envs: list[tuple[str, dict[str, Any]]] = []
    deleted_envs: list[str] = []
    seq = 0

    async def handler(req: httpx.Request) -> httpx.Response:
        nonlocal seq
        if req.url.path.endswith("/upload-target"):
            return httpx.Response(200, headers={"x-goog-upload-status": "final"}, json={"path": "ok"})
        if "/files/" in req.url.path and req.method != "GET":
            return httpx.Response(
                200,
                headers={"x-goog-upload-url": "https://generativelanguage.googleapis.com/upload-target"},
                json={},
            )
        if req.method == "GET" and req.url.path.endswith("/environments"):
            return httpx.Response(200, json={"environments": []})
        if req.method == "POST" and req.url.path.endswith("/environments"):
            seq += 1
            body = json.loads(req.read().decode("utf-8") or "{}")
            eid = f"env-{seq}"
            created_envs.append((eid, body))
            if body.get("from_environment"):
                spare_ready_event.set()
            return httpx.Response(200, json={"id": eid, "status": "active"})
        if req.method == "POST" and req.url.path.endswith("/interactions"):
            base_started.set()
            await allow_base_finish.wait()
            body = json.loads(req.read().decode("utf-8"))
            nonce = _extract_nonce(body)
            return httpx.Response(200, json=_sentinel_payload("v22.0.0\n", nonce=nonce, env_id=body["environment"]))
        if req.method == "DELETE" and "/environments/" in req.url.path:
            deleted_envs.append(req.url.path.rsplit("/", 1)[-1])
            return httpx.Response(200, json={})
        return httpx.Response(500)

    sdk_client, hc = _make_async_sdk_client(handler)
    custom_pool = SandboxPool(
        max_sandboxes=4,
        worker_id="worker-lifespan-test",
        prewarm_check_interval_s=0.05,
        sweep_interval_s=0.0,
        client=sdk_client,
        retry_delay_s=0.0,
    )
    monkeypatch.setattr(sandbox, "_default_pool", custom_pool)

    cfg = Settings(_env_file=(), GEMINI_API_KEY=FAKE_KEY, FLAG_REMOTE_SANDBOX=True)
    application = create_app(settings_override=cfg)

    try:
        t0 = time.perf_counter()
        async with application.router.lifespan_context(application):
            startup_ms = (time.perf_counter() - t0) * 1000
            assert startup_ms < 250, f"Lifespan blocked startup ({startup_ms:.1f} ms)!"

            transport = httpx.ASGITransport(app=application)
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as ac:
                await asyncio.wait_for(base_started.wait(), timeout=2.0)

                # While base image is still preparing, `/v1/health` responds immediately with booleans/counts ONLY
                t_h = time.perf_counter()
                h_initial = (await ac.get("/v1/health")).json()
                assert (time.perf_counter() - t_h) * 1000 < 100
                assert h_initial["sandbox"] == {"base_ready": False, "spare": 0}
                assert type(h_initial["sandbox"]["base_ready"]) is bool
                assert type(h_initial["sandbox"]["spare"]) is int

                # Unblock base preparation -> base_ready becomes True and 1 spare warm sandbox forks from base
                allow_base_finish.set()
                await asyncio.wait_for(spare_ready_event.wait(), timeout=2.0)
                for _ in range(40):
                    h_warm = (await ac.get("/v1/health")).json()
                    if h_warm["sandbox"] == {"base_ready": True, "spare": 1}:
                        break
                    await asyncio.sleep(0.02)

                assert h_warm["sandbox"] == {"base_ready": True, "spare": 1}
                assert set(h_warm["sandbox"].keys()) == {"base_ready", "spare"}
                assert FAKE_KEY not in json.dumps(h_warm)
                assert created_envs[0][0] == "env-1"
                assert "from_environment" not in created_envs[0][1]
                assert created_envs[1] == ("env-2", {"from_environment": "env-1"})

        # Lifespan exit stops prewarm and cleans up both spare and base environments
        assert "env-1" in deleted_envs and "env-2" in deleted_envs
    finally:
        await hc.aclose()


async def test_health_reports_disabled_when_remote_sandbox_flag_off():
    cfg = Settings(_env_file=(), GEMINI_API_KEY=FAKE_KEY, FLAG_REMOTE_SANDBOX=False)
    application = create_app(settings_override=cfg)
    async with application.router.lifespan_context(application):
        transport = httpx.ASGITransport(app=application)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as ac:
            body = (await ac.get("/v1/health")).json()
            assert body["flags"]["FLAG_REMOTE_SANDBOX"] is False
            assert body["sandbox"] == {"base_ready": False, "spare": 0}


# ── 2. Fork From Prepared Base, Claim Spare & Auto-Refill, Never Prepare Inline ─────────────────────────────
async def test_lessons_and_bonus_pools_fork_from_prepared_base_and_never_prepare_inline(
    monkeypatch: pytest.MonkeyPatch,
):
    created: list[tuple[str, dict[str, Any]]] = []
    agent_calls = 0
    seq = 0

    async def handler(req: httpx.Request) -> httpx.Response:
        nonlocal seq, agent_calls
        if req.url.path.endswith("/upload-target"):
            return httpx.Response(200, headers={"x-goog-upload-status": "final"}, json={"path": "ok"})
        if "/files/" in req.url.path and req.method != "GET":
            return httpx.Response(
                200,
                headers={"x-goog-upload-url": "https://generativelanguage.googleapis.com/upload-target"},
                json={},
            )
        if req.method == "GET" and req.url.path.endswith("/environments"):
            return httpx.Response(200, json={"environments": []})
        if req.method == "POST" and req.url.path.endswith("/environments"):
            seq += 1
            body = json.loads(req.read().decode("utf-8") or "{}")
            eid = f"env-{seq}"
            created.append((eid, body))
            return httpx.Response(200, json={"id": eid, "status": "active"})
        if req.method == "POST" and req.url.path.endswith("/interactions"):
            agent_calls += 1
            body = json.loads(req.read().decode("utf-8"))
            return httpx.Response(200, json=_sentinel_payload("READY\n", nonce=_extract_nonce(body), env_id=body["environment"]))
        if req.method == "DELETE":
            return httpx.Response(200, json={})
        return httpx.Response(500)

    sdk_client, hc = _make_async_sdk_client(handler)
    try:
        # 1. Cold pool with default settings (`prepare_image=None` -> False): `acquire()` MUST NOT prepare base inline!
        unwarmed_pool = SandboxPool(
            max_sandboxes=4,
            worker_id="worker-no-inline",
            startup_cleanup=False,
            sweep_interval_s=0.0,
            client=sdk_client,
            retry_delay_s=0.0,
        )
        cold_lease = await unwarmed_pool.acquire("lesson-before-prewarm")
        assert cold_lease.environment_id == "env-1"
        assert unwarmed_pool.base_environment_id is None
        assert agent_calls == 0, "acquire() must NEVER run slow inline prepare_base_image() agent probe!"
        await unwarmed_pool.release()

        # 2. Pre-warmed default pool: prepares base (`env-2`) + 1 spare (`env-3` forked from `env-2`)
        main_pool = SandboxPool(
            max_sandboxes=4,
            worker_id="worker-fork-test",
            startup_cleanup=False,
            sweep_interval_s=0.0,
            client=sdk_client,
            retry_delay_s=0.0,
        )
        monkeypatch.setattr(sandbox, "_default_pool", main_pool)
        pre = await main_pool.prewarm_once()
        assert pre["base_ready"] is True and pre["spare"] == 1
        assert main_pool.base_environment_id == "env-2"
        assert main_pool.spare_environment_id == "env-3"
        assert agent_calls == 1  # Base image prepared strictly ONCE!

        # 3. Lesson 1 claims the warm spare (`env-3`, ms == 0) and schedules a background spare refill (`env-4`)
        lease_1 = await main_pool.acquire("lesson-1")
        assert lease_1.environment_id == "env-3"
        assert lease_1.ms == 0
        assert lease_1.timings["claimed_spare"] is True
        assert lease_1.timings["forked_from_base"] is True

        # Wait for background spare refill task to finish
        if main_pool._spare_refill_task is not None:
            await asyncio.wait_for(main_pool._spare_refill_task, timeout=2.0)
        assert main_pool.health_snapshot() == {"base_ready": True, "spare": 1}
        assert main_pool.spare_environment_id == "env-4"
        assert created[-1][1].get("from_environment") == "env-2"

        # 4. If spare is absent (e.g. two lessons arrive back-to-back), lesson forks directly from `env-2`
        main_pool._keep_spare = False
        _ = await main_pool.acquire("lesson-2")  # claims env-4 without refilling
        lease_3 = await main_pool.acquire("lesson-3")  # forks env-5 from env-2!
        assert lease_3.environment_id == "env-5"
        assert lease_3.timings["forked_from_base"] is True
        assert created[-1][1].get("from_environment") == "env-2"
        assert agent_calls == 1  # Still only 1 base preparation ever!

        # 5. Bonus-level fast pool (`prepare_image=False`) shares default pool's prepared base when using default client
        fast_bonus_pool = SandboxPool(
            max_sandboxes=4,
            prepare_image=False,
            startup_cleanup=False,
            keep_spare=False,
            sweep_interval_s=0.0,
            retry_delay_s=0.0,
        )
        assert fast_bonus_pool._resolve_prepared_base_id(None) == "env-2"
        bonus_lease = await fast_bonus_pool.acquire("bonus-lesson", client=sdk_client)
        # Note: explicit `client=sdk_client` isolates unit-test mocks unless pool also has base_id; verify default-client resolution:
        monkeypatch.setattr(sandbox, "get_client", lambda **kw: sdk_client)
        bonus_lease_shared = await fast_bonus_pool.acquire("bonus-shared-lesson")
        assert bonus_lease_shared.timings["forked_from_base"] is True
        assert created[-1][1].get("from_environment") == "env-2"

        await fast_bonus_pool.release(client=sdk_client)
        await main_pool.release()
    finally:
        await hc.aclose()


# ── 3. Refresh Base Image & Spare Warm Sandbox Before Expiry (Make-Before-Break) ────────────────────────────
async def test_prewarm_refreshes_spare_and_base_before_expiry():
    now = [1000.0]
    created: list[tuple[str, dict[str, Any]]] = []
    deleted: list[str] = []
    seq = 0

    async def handler(req: httpx.Request) -> httpx.Response:
        nonlocal seq
        if req.url.path.endswith("/upload-target"):
            return httpx.Response(200, headers={"x-goog-upload-status": "final"}, json={"path": "ok"})
        if "/files/" in req.url.path and req.method != "GET":
            return httpx.Response(
                200,
                headers={"x-goog-upload-url": "https://generativelanguage.googleapis.com/upload-target"},
                json={},
            )
        if req.method == "GET" and req.url.path.endswith("/environments"):
            return httpx.Response(200, json={"environments": []})
        if req.method == "POST" and req.url.path.endswith("/environments"):
            seq += 1
            body = json.loads(req.read().decode("utf-8") or "{}")
            eid = f"env-{seq}"
            created.append((eid, body))
            return httpx.Response(200, json={"id": eid, "status": "active"})
        if req.method == "POST" and req.url.path.endswith("/interactions"):
            body = json.loads(req.read().decode("utf-8"))
            return httpx.Response(200, json=_sentinel_payload("READY\n", nonce=_extract_nonce(body), env_id=body["environment"]))
        if req.method == "DELETE" and "/environments/" in req.url.path:
            deleted.append(req.url.path.rsplit("/", 1)[-1])
            return httpx.Response(200, json={})
        return httpx.Response(500)

    sdk_client, hc = _make_async_sdk_client(handler)
    pool = SandboxPool(
        max_sandboxes=4,
        idle_timeout_s=600.0,
        base_refresh_s=300.0,
        spare_refresh_s=120.0,
        prewarm_check_interval_s=0.03,
        startup_cleanup=False,
        worker_id="worker-refresh-test",
        sweep_interval_s=0.0,
        client=sdk_client,
        clock=lambda: now[0],
        retry_delay_s=0.0,
    )
    try:
        pool.start_prewarm()
        for _ in range(50):
            if pool.health_snapshot() == {"base_ready": True, "spare": 1}:
                break
            await asyncio.sleep(0.02)

        assert pool.base_environment_id == "env-1"
        assert pool.spare_environment_id == "env-2"

        # 1. Advance clock past `spare_refresh_s` (120 s) -> spare refreshes onto `env-3`, old `env-2` deleted!
        now[0] += 130.0
        for _ in range(50):
            if pool.spare_environment_id == "env-3" and "env-2" in deleted:
                break
            await asyncio.sleep(0.02)
        assert pool.base_environment_id == "env-1"
        assert pool.spare_environment_id == "env-3"
        assert "env-2" in deleted
        assert pool.health_snapshot() == {"base_ready": True, "spare": 1}

        # 2. Advance clock past `base_refresh_s` (300 s total) -> base refreshes (`env-4`) AND spare refreshes onto `env-4` (`env-5`)!
        now[0] += 180.0
        for _ in range(50):
            if (
                pool.base_environment_id == "env-4"
                and pool.spare_environment_id == "env-5"
                and "env-1" in deleted
                and "env-3" in deleted
            ):
                break
            await asyncio.sleep(0.02)
        assert pool.base_environment_id == "env-4"
        assert pool.spare_environment_id == "env-5"
        assert created[-1][1].get("from_environment") == "env-4"
        assert "env-1" in deleted and "env-3" in deleted
        assert pool.health_snapshot() == {"base_ready": True, "spare": 1}

        await pool.stop_prewarm()
    finally:
        await hc.aclose()


# ── 4. WARNING Logs With Exception Type & Duration (`TimeoutError after 30.0s`) ─────────────────────────────
async def test_warm_start_failure_logs_exception_type_and_duration_at_warning(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    import app.jobs.build_lesson as bl_mod

    # 1. Direct formatter check matching exact issue format (`TimeoutError after 30.0s`)
    assert sandbox.format_warm_start_error(TimeoutError(), 30.0) == "TimeoutError after 30.0s"

    # 2. Real `run_build_lesson` warm-start timeout with empty `TimeoutError()` logs `TimeoutError after ...s` at WARNING
    from app.jobs.build_lesson import PipelineDeps, SupabaseBridge, run_build_lesson
    from app.jobs.lanes import LessonLanes
    from app.models.lessons import LessonCreateRequest
    from app.services.tavily import ResearchOutput
    from app.skills import SkillRunResult

    monkeypatch.setattr(bl_mod, "SANDBOX_ACQUIRE_TIMEOUT_S", 0.05)

    async def slow_acquire(_lid: str) -> Any:
        await asyncio.sleep(1.0)

    monkeypatch.setattr(sandbox, "acquire", slow_acquire)
    cfg = Settings(_env_file=(), GEMINI_API_KEY=FAKE_KEY, FLAG_REMOTE_SANDBOX=True, FLAG_RESEARCH=False)

    async def _fake_skill(name: str, _payload: Any, **_kw: Any) -> SkillRunResult:
        if name == "storyboard":
            return SkillRunResult(
                skill=name,
                version="1.0.0",
                data={
                    "title": "Heart Pump",
                    "outline": [{"idx": 0, "title": "Heart", "f13_request": "the human heart, labelled", "f13_kind": "diagram", "goal": "Pumps blood"}],
                    "first_segment": {
                        "id": "seg-0",
                        "narration": "The heart pumps blood continuously.",
                        "f13_request": "the human heart, labelled",
                        "f13_kind": "diagram",
                        "duration_s": 5.0,
                        "animation_wish": "none",
                    },
                },
                ms=5,
                model="gemini-4-hydrogen",
            )
        return SkillRunResult(
            skill=name,
            version="1.0.0",
            data={
                "title": "Heart Pump",
                "outro": "Great job!",
                "scenes": [{"idx": 0, "title": "Heart", "f13_request": "the human heart, labelled", "f13_kind": "diagram", "parts": []}],
                "segments": [{"id": "seg-0", "idx": 0, "scene": 0, "narration": "The heart pumps blood continuously.", "animation_wish": "none"}],
                "checkpoints": [],
            },
            ms=5,
            model="gemini-4-carbon",
        )

    async def _fake_f13_draw(req: str, **_kw: Any) -> DrawResult:
        return DrawResult(request=req, svg=SAMPLE_HEART_SVG, kind="diagram", labels=["Left ventricle"], bytes=len(SAMPLE_HEART_SVG), ms=5)

    async def _fake_lesson_tts(_text: str, **_kw: Any) -> SynthesizedSpeech:
        return SynthesizedSpeech(audio=b"RIFF\x24\x00\x00\x00WAVEfmt ", duration=5.0, voice_id="v", format="wav")

    deps = PipelineDeps(
        run_skill_fn=_fake_skill,
        research_fn=lambda *a, **k: asyncio.sleep(0, result=ResearchOutput(facts=[], sources=[], ms=0)),
        f13_draw_fn=_fake_f13_draw,
        tts_fn=_fake_lesson_tts,
        sandbox=WarmSandboxAdapter(),
        supabase=SupabaseBridge(Settings(_env_file=())),
        lanes=LessonLanes(f13_min_interval_s=0.0),
    )

    caplog.set_level(logging.WARNING)
    await run_build_lesson(
        "lesson-timeout",
        "job-lesson-timeout",
        LessonCreateRequest(prompt="How does the heart pump?", audience="teen", style="cutout"),
        owner_id="11111111-1111-4111-8111-111111111101",
        settings=cfg,
        deps=deps,
    )

    lesson_warnings = [
        r.getMessage()
        for r in caplog.records
        if r.levelno == logging.WARNING and "Warm sandbox start failed for lesson-timeout:" in r.getMessage()
    ]
    assert lesson_warnings
    assert re.search(r"TimeoutError after \d+\.\ds$", lesson_warnings[-1]), lesson_warnings[-1]

    # 3. `build_explainer` warm-start failure with empty `TimeoutError()` logs `TimeoutError after ...s` at WARNING
    caplog.clear()

    class _TimeoutPool:
        async def acquire(self, lesson_id: str) -> Any:
            _ = lesson_id
            await asyncio.sleep(0.05)
            raise TimeoutError()

        async def run(self, *args: Any, **kwargs: Any) -> Any:
            _ = (args, kwargs)
            raise TimeoutError()

    class _FastF13:
        async def draw(self, req: str, **kwargs: Any) -> DrawResult:
            _ = kwargs
            return DrawResult(request=req, svg=SAMPLE_HEART_SVG, kind="diagram", labels=["Left ventricle", "Aorta"], bytes=len(SAMPLE_HEART_SVG), ms=5)

        async def aclose(self) -> None:
            return None

    async def _fast_tts(text: str, **kwargs: Any) -> SynthesizedSpeech:
        _ = (text, kwargs)
        return SynthesizedSpeech(
            audio=b"RIFF\x24\x00\x00\x00WAVEfmt ",
            duration=4.0,
            voice_id="v",
            format="wav",
            timings=[WordTiming(text="Beat", start_s=0.1, stop_s=0.5)],
        )

    async def _fast_role(name: str, payload: Any, **kwargs: Any) -> dict[str, Any]:
        _ = (payload, kwargs)
        if name == "explainer-planner":
            return {
                "data": {
                    "title": "Ventricle Pump",
                    "summary": "Pumps oxygenated blood.",
                    "scenes": [
                        {
                            "title": "Left Ventricle",
                            "f13_request": "the left ventricle, labelled",
                            "narration": "Thick muscular walls squeeze blood into the aorta.",
                            "animation_wish": "Pulse gently.",
                            "camera_hold": "full",
                            "focus_part": "left-ventricle",
                            "zoom": 1.15,
                            "highlights": [],
                        }
                    ],
                },
                "ms": 5,
            }
        return {"data": {"summary": "Pulse", "code": 'api.loop((t) => api.set(api.root, { scale: 1 + 0.05 * api.wave(t, 2) }));'}, "ms": 5}

    async def _fast_skill(_name: str, _payload: dict[str, Any]) -> dict[str, Any]:
        return {"data": {"after_segment_id": None, "at_end": True, "reason": "At end."}}

    async def _noop_emit(_lid: str, ev: Any) -> dict[str, Any]:
        return ev.model_dump(mode="json") if hasattr(ev, "model_dump") else dict(ev)

    exp_res = await build_explainer(
        lesson_id="heart",
        source="part",
        part_key="left-ventricle",
        job_id="job-exp-timeout-fmt",
        f13_client=_FastF13(),  # type: ignore[arg-type]
        tts_fn=_fast_tts,
        research_fn=lambda *a, **k: asyncio.sleep(0, result={"facts": [], "sources": []}),
        role_runner=_fast_role,
        skill_runner=_fast_skill,
        emit_fn=_noop_emit,
        sandbox_pool=_TimeoutPool(),  # type: ignore[arg-type]
        settings=cfg,
    )
    assert exp_res.sandbox_error is not None
    assert re.match(r"^TimeoutError after \d+\.\ds$", exp_res.sandbox_error), exp_res.sandbox_error
    exp_warnings = [
        r.getMessage()
        for r in caplog.records
        if r.levelno == logging.WARNING and "Warm sandbox start failed" in r.getMessage()
    ]
    assert exp_warnings
    assert re.search(r"TimeoutError after \d+\.\ds", exp_warnings[0]), exp_warnings[0]
    assert all(FAKE_KEY not in r.getMessage() for r in caplog.records)


# ── 5. Stable `GEMINI_SANDBOX_WORKER_ID` Per Instance & Safe Orphan Cleanup ─────────────────────────────────
async def test_stable_worker_id_per_instance_and_orphan_cleanup_preserves_base_and_spare(
    monkeypatch: pytest.MonkeyPatch,
):
    # 1. Explicit env var is respected
    monkeypatch.setenv("GEMINI_SANDBOX_WORKER_ID", "fastapi-cloud-worker-01")
    p_explicit = SandboxPool(prepare_image=False, startup_cleanup=False, sweep_interval_s=0.0)
    assert p_explicit.worker_id == "fastapi-cloud-worker-01"

    # 2. Without `GEMINI_SANDBOX_WORKER_ID`, instance metadata produces an identical stable worker ID across restarts
    monkeypatch.delenv("GEMINI_SANDBOX_WORKER_ID", raising=False)
    monkeypatch.setenv("FASTAPI_CLOUD_INSTANCE_ID", "worker-1")
    p_restart_1 = SandboxPool(prepare_image=False, startup_cleanup=False, sweep_interval_s=0.0)
    p_restart_2 = SandboxPool(prepare_image=False, startup_cleanup=False, sweep_interval_s=0.0)
    assert p_restart_1.worker_id == p_restart_2.worker_id
    assert p_restart_1.worker_id.startswith("w-inst-")

    # 3. `cleanup_orphans()` deletes stale orphans of THIS worker while keeping `base` AND `spare` untouched
    stable_wid = p_restart_1.worker_id
    deleted: list[str] = []
    seq = 0

    async def handler(req: httpx.Request) -> httpx.Response:
        nonlocal seq
        if req.url.path.endswith("/upload-target"):
            return httpx.Response(200, headers={"x-goog-upload-status": "final"}, json={"path": "ok"})
        if "/files/" in req.url.path and req.method != "GET":
            return httpx.Response(
                200,
                headers={"x-goog-upload-url": "https://generativelanguage.googleapis.com/upload-target"},
                json={},
            )
        if req.method == "POST" and req.url.path.endswith("/environments"):
            seq += 1
            return httpx.Response(200, json={"id": f"env-live-{seq}", "status": "active"})
        if req.method == "POST" and req.url.path.endswith("/interactions"):
            body = json.loads(req.read().decode("utf-8"))
            return httpx.Response(200, json=_sentinel_payload("READY\n", nonce=_extract_nonce(body), env_id=body["environment"]))
        if req.method == "GET" and req.url.path.endswith("/environments"):
            return httpx.Response(
                200,
                json={
                    "environments": [
                        {"id": "env-live-1", "status": "active", "created": "2020-01-01T00:00:00Z", "labels": {"wonderdive_worker": stable_wid}},
                        {"id": "env-live-2", "status": "active", "created": "2020-01-01T00:00:00Z", "labels": {"wonderdive_worker": stable_wid}},
                        {"id": "env-crashed-prev", "status": "expired", "created": "2020-01-01T00:00:00Z", "labels": {"wonderdive_worker": stable_wid}},
                        {"id": "env-other-instance", "status": "expired", "created": "2020-01-01T00:00:00Z", "labels": {"wonderdive_worker": "w-inst-other999"}},
                    ]
                },
            )
        if req.method == "DELETE" and "/environments/" in req.url.path:
            deleted.append(req.url.path.rsplit("/", 1)[-1])
            return httpx.Response(200, json={})
        return httpx.Response(500)

    sdk_client, hc = _make_async_sdk_client(handler)
    pool = SandboxPool(max_sandboxes=4, sweep_interval_s=0.0, client=sdk_client, retry_delay_s=0.0)
    assert pool.worker_id == stable_wid
    try:
        info = await pool.prewarm_once()
        assert info["base_environment_id"] == "env-live-1"
        assert info["spare_environment_id"] == "env-live-2"
        assert deleted == ["env-crashed-prev"]
        assert "env-live-1" not in deleted
        assert "env-live-2" not in deleted
        assert "env-other-instance" not in deleted
        await pool.release()
    finally:
        await hc.aclose()


# ── 6. Live Acceptance: Startup Pre-Warm -> Lesson Animation (< 5s fork) -> Bonus Level `animated: true` ────
@pytest.mark.skipif(not _HAS_LIVE_GEMINI_KEY, reason="GEMINI_API_KEY not set")
async def test_live_startup_prewarm_lesson_and_bonus_level_animations(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    """Live E2E acceptance test against Google DeepMind `v1beta` Managed-Agent Sandbox:
    1) Start FastAPI app lifespan -> `/v1/health` responds immediately (`base_ready: false`), then
       reaches `sandbox: {base_ready: true, spare: 1}`.
    2) Verify a new lesson's first animation in the pre-warmed sandbox (fork < 5 s) and confirm
       `verified_remotely is True`.
    3) Build a bonus level (`build_explainer`) and confirm its generated animation is verified in
       the sandbox (`animated: true` / non-empty `animation_code`, `sandbox_error is None`).
    """
    for k, v in _LIVE_ENV_CACHE.items():
        if k == "GEMINI_API_KEY" or k.startswith("GEMINI_"):
            monkeypatch.setenv(k, v)
    reset_clients()
    sandbox.reset_pool()
    caplog.set_level(logging.INFO)

    live_key = os.environ["GEMINI_API_KEY"]
    cfg = Settings(_env_file=(), GEMINI_API_KEY=live_key, FLAG_REMOTE_SANDBOX=True, FLAG_RESEARCH=False)
    application = create_app(settings_override=cfg)

    t_boot = time.perf_counter()
    async with application.router.lifespan_context(application):
        boot_ms = round((time.perf_counter() - t_boot) * 1000)
        assert boot_ms < 500, f"API startup blocked ({boot_ms} ms)!"

        transport = httpx.ASGITransport(app=application)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as ac:
            # Immediate health check right after startup must never block
            h0 = (await ac.get("/v1/health")).json()
            assert "sandbox" in h0
            assert set(h0["sandbox"].keys()) == {"base_ready", "spare"}

            # Poll `/v1/health` until `base_ready: True` (and `spare >= 1`)
            base_ready_s: float | None = None
            spare_ready_s: float | None = None
            deadline = time.perf_counter() + 95.0
            last_health = h0
            while time.perf_counter() < deadline:
                last_health = (await ac.get("/v1/health")).json()
                sb = last_health["sandbox"]
                elapsed = time.perf_counter() - t_boot
                if sb["base_ready"] and base_ready_s is None:
                    base_ready_s = elapsed
                if sb["base_ready"] and sb["spare"] >= 1:
                    spare_ready_s = elapsed
                    break
                await asyncio.sleep(1.0)

            assert last_health["sandbox"]["base_ready"] is True, f"Base never became ready: {last_health}"
            assert last_health["sandbox"]["spare"] >= 1, f"Spare never became ready: {last_health}"
            assert base_ready_s is not None and spare_ready_s is not None

            # 2. New lesson acquires warm sandbox (spare claim / fork < 5 s) & verifies its first animation!
            lesson_id = f"live-prewarm-lesson-{int(time.time())}"
            adapter = WarmSandboxAdapter()
            t_acq = time.perf_counter()
            acq_info = await adapter.acquire(lesson_id, cfg)
            acq_ms = round((time.perf_counter() - t_acq) * 1000)
            fork_ms = int(acq_info.get("fork_ms") or acq_ms)
            assert fork_ms < 5000, f"Expected fork_ms < 5000 ms, got {fork_ms} ms"
            assert acq_ms < 5000, f"Expected acquire_ms < 5000 ms, got {acq_ms} ms"

            svg_meta: SvgMetadata = extract_svg_metadata(SAMPLE_HEART_SVG)
            anim_code = (
                'const lv = api.byName("left ventricle");\n'
                "const target = lv.length ? lv : api.root;\n"
                "api.loop((t) => {\n"
                "  api.set(target, { scale: 1 + 0.06 * api.wave(t, 1.8), y: 4 * api.wave(t, 2.4) });\n"
                "});"
            )
            verdicts = await adapter.verify_batch(
                lesson_id,
                [
                    BatchAnimItem(
                        idx=0,
                        scene_idx=0,
                        wish="pulse the left ventricle rhythmically",
                        code=anim_code,
                        summary="Left ventricle pulses rhythmically.",
                        view_box=svg_meta.view_box,
                        parts=svg_meta.anim_parts,
                    )
                ],
                cfg,
            )
            assert verdicts[0].ok is True, f"Lesson animation verification failed: {verdicts[0]}"
            assert verdicts[0].verified_remotely is True

            # Also verify a direct fresh-fork lesson (< 5 s fork time in logs!) when spare is refilling or on a 2nd lesson
            lesson_id_2 = f"live-fork-lesson-{int(time.time())}"
            lease_2 = await sandbox.acquire(lesson_id_2)
            assert lease_2.timings["fork_ms"] < 5000, f"Expected direct fork < 5000 ms, got {lease_2.timings}"

            # 3. Bonus level (`build_explainer`) generates & verifies real animations in the Google DeepMind sandbox!
            class _LiveStubF13:
                async def draw(self, req: str, **kwargs: Any) -> DrawResult:
                    _ = kwargs
                    return DrawResult(
                        request=req,
                        svg=SAMPLE_HEART_SVG,
                        kind="diagram",
                        labels=["Left ventricle", "Aorta"],
                        bytes=len(SAMPLE_HEART_SVG),
                        ms=10,
                    )

                async def aclose(self) -> None:
                    return None

            async def _stub_tts(text: str, **kwargs: Any) -> SynthesizedSpeech:
                _ = (text, kwargs)
                return SynthesizedSpeech(
                    audio=b"RIFF\x24\x00\x00\x00WAVEfmt ",
                    duration=5.0,
                    voice_id="v",
                    format="wav",
                    timings=[WordTiming(text="Pulse", start_s=0.1, stop_s=0.6)],
                )

            async def _stub_placement(_name: str, _payload: dict[str, Any]) -> dict[str, Any]:
                return {"data": {"after_segment_id": None, "at_end": True, "reason": "Plays right at the end."}}

            async def _noop_emit(_lid: str, ev: Any) -> dict[str, Any]:
                return ev.model_dump(mode="json") if hasattr(ev, "model_dump") else dict(ev)

            exp_res = await build_explainer(
                lesson_id=lesson_id,
                source="part",
                part_key="left-ventricle",
                question="How does the left ventricle generate systemic pressure?",
                job_id=f"job-exp-live-{int(time.time())}",
                f13_client=_LiveStubF13(),  # type: ignore[arg-type]
                tts_fn=_stub_tts,
                skill_runner=_stub_placement,
                emit_fn=_noop_emit,
                settings=cfg,
            )
            animated_segments = [s for s in exp_res.segments if s.animation_code]
            animated_ok = len(animated_segments) > 0 and exp_res.sandbox_error is None
            assert animated_ok is True, (
                f"Expected bonus level animated=True, got animated={len(animated_segments)}/{len(exp_res.segments)}, "
                f"sandbox_error={exp_res.sandbox_error!r}"
            )

            log_lines = [r.getMessage() for r in caplog.records]
            assert all(live_key not in line for line in log_lines)
            assert any("fork_ms=" in line for line in log_lines)

            print(
                "\n[live #81 evidence] "
                + json.dumps(
                    {
                        "startup_ms": boot_ms,
                        "base_ready_s": round(base_ready_s, 2),
                        "spare_ready_s": round(spare_ready_s, 2),
                        "health_sandbox": last_health["sandbox"],
                        "lesson_acquire_ms": acq_ms,
                        "lesson_spare_fork_ms": fork_ms,
                        "second_lesson_direct_fork_ms": lease_2.timings["fork_ms"],
                        "lesson_first_anim_verified_remotely": verdicts[0].verified_remotely,
                        "lesson_first_anim_verify_ms": verdicts[0].ms,
                        "bonus_segments": len(exp_res.segments),
                        "bonus_animated_segments": len(animated_segments),
                        "bonus_animated": animated_ok,
                        "bonus_sandbox_error": exp_res.sandbox_error,
                    }
                )
            )
