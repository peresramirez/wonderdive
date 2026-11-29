"""Security regression tests for Issue #126 (findings 1, 3, 4, 5, 6)."""
from __future__ import annotations

import asyncio
from collections.abc import Callable, Iterator
import logging
import time
from types import SimpleNamespace
from typing import Any
import uuid

from fastapi.testclient import TestClient
import pytest

from app.agents.lesson_assistant.tools import TurnRuntimeContext, bind_turn_context, create_dive_in
from app.core.config import Settings
from app.core.interaction_log import hash_user_id
from app.core.jobs import get_job
from app.core.security import AuthUser
import app.jobs.build_explainer as build_explainer_module
from app.jobs.build_explainer import ExplainerBuildResult, build_explainer, reset_explainer_state
from app.jobs.build_lesson import LESSON_STORE, MAX_RECORDED_EVENTS_PER_LESSON
from app.jobs.verify_animation import AnimationVerifyResult
from app.main import create_app
from app.models.common import SourceRef
from app.models.events import ExplainerPlacement, ExplainerReadyEvent
from app.models.lessons import (
    AnimationProvenance,
    CameraSpec,
    CaptionWord,
    Lesson,
    Scene,
    ScenePart,
    SegmentManifest,
)
from app.routers import demo as demo_module
from app.routers import voice as voice_router
from app.services.f13 import DrawResult
from app.services.gradium import GradiumService, SynthesizedSpeech, VoiceToken
from app.services.gradium import client as gradium_client_module
from app.services.supabase import realtime as sb_realtime_module


@pytest.fixture(autouse=True)
def _reset_stores() -> Iterator[None]:
    demo_module.clear_demo_state()
    reset_explainer_state()
    LESSON_STORE.clear()
    yield
    demo_module.clear_demo_state()
    reset_explainer_state()
    LESSON_STORE.clear()


def _offline_live_demo_settings() -> Settings:
    return Settings(
        _env_file=None,  # type: ignore[arg-type]
        SUPABASE_URL="https://example.supabase.co",
        SUPABASE_ANON_KEY="stub-anon-key",
        SUPABASE_SERVICE_ROLE_KEY="stub-service-role-key",
        SUPABASE_JWT_SECRET="wonderdive-offline-pytest-jwt-secret-32b",
        GEMINI_API_KEY="stub-gemini-key",
        ESPRESSO_API_KEY="stub-f13-key",
        GRADIUM_API_KEY="",
        TAVILY_API_KEY="",
        FLAG_REMOTE_SANDBOX=False,
    )


def _make_fake_build_explainer(captured: list[dict[str, Any]]) -> Any:
    async def _fake_build(**kwargs: Any) -> ExplainerBuildResult:
        captured.append(dict(kwargs))
        lid = str(kwargs["lesson_id"])
        jid = str(kwargs["job_id"])
        emit_fn = kwargs.get("emit_fn")
        seg = SegmentManifest(
            id=f"{jid}-seg-0",
            idx=0,
            scene=0,
            start_ms=0,
            duration_ms=6500,
            status="ready",
            narration="Private live demo dive-in for creator only.",
            svg="/v1/demo/assets/scenes-0.svg",
            audio="/v1/demo/assets/audio-seg-0.mp3",
            captions=[CaptionWord(w="Private", t=0, d=300)],
            camera=CameraSpec(hold="full", dive_at_end=False, zoom=1.1),
            animation=AnimationProvenance(
                status="verified",
                model="gemini-4-carbon",
                sandbox_ms=110,
                checks_passed=["ast_screen", "sandbox_run"],
                url="/v1/demo/assets/anim-seg-0.txt",
            ),
            animation_code="api.loop((t) => api.set(api.root, { scale: 1 + 0.02 * api.wave(t, 2.0) }));",
        )
        placement = ExplainerPlacement(
            after_segment_id="seg-2",
            at_end=False,
            reason="Placed at chapter boundary.",
        )
        ready_ev = ExplainerReadyEvent(
            lesson_id=lid,
            job_id=jid,
            source=kwargs.get("source") or "question",
            part_key=kwargs.get("part_key"),
            title="Creator Private Dive",
            segments=[seg],
            placement=placement,
            sources=[
                SourceRef(
                    title="Reference",
                    url="https://example.org/ref",
                    domain="example.org",
                    used_for=f"explainer:{jid}",
                )
            ],
        )
        if callable(emit_fn):
            await emit_fn(lid, ready_ev)
        return ExplainerBuildResult(
            lesson_id=lid,
            job_id=jid,
            source=kwargs.get("source") or "question",
            part_key=kwargs.get("part_key"),
            title=ready_ev.title,
            summary="Private dive summary.",
            segments=[seg],
            placement=placement,
            sources=ready_ev.sources,
            timings={"total_ms": 15},
        )

    return _fake_build


# ── Finding 1: Demo live dive-in isolation & ADK create_dive_in routing ─────────────────────────────────────


def test_finding1_demo_live_dive_never_broadcasts_or_leaks_to_other_viewers(
    monkeypatch: pytest.MonkeyPatch,
    make_auth_headers: Callable[..., dict[str, str]],
) -> None:
    """User A's live demo dive-in must use a private emit_fn (zero shared broadcast, zero shared events, zero user B visibility)."""
    monkeypatch.setenv("AUTH_DEV_FALLBACK", "false")
    monkeypatch.setenv("FLAG_DEMO_CACHE", "on")

    user_a = str(uuid.uuid4())
    user_b = str(uuid.uuid4())
    headers_a = make_auth_headers(user_a, is_anonymous=True)
    headers_b = make_auth_headers(user_b, is_anonymous=True)

    broadcast_calls: list[tuple[str, Any]] = []

    async def _spy_emit(lid: str, ev: Any, **_kw: Any) -> dict[str, Any]:
        broadcast_calls.append((lid, ev))
        return {"type": "spy"}

    monkeypatch.setattr(sb_realtime_module, "emit", _spy_emit)
    monkeypatch.setattr(build_explainer_module, "default_emit", _spy_emit)
    monkeypatch.setattr(demo_module, "sb_emit", _spy_emit)

    captured_builds: list[dict[str, Any]] = []
    monkeypatch.setattr(
        build_explainer_module, "build_explainer", _make_fake_build_explainer(captured_builds)
    )

    app = create_app(settings_override=_offline_live_demo_settings())
    with TestClient(app) as client:
        base_b = client.get("/v1/lessons/demo-heart", headers=headers_b).json()
        base_seg_count = len(base_b["segments"])
        # Clear any prepared-on-open broadcast calls so we strictly observe the live dive-in
        broadcast_calls.clear()

        res_a = client.post(
            "/v1/lessons/demo-heart/ask",
            json={
                "question": "How do Purkinje fibers conduct electrical waves faster than ordinary cardiac muscle?",
                "scene_idx": 1,
                "t": 12.0,
            },
            headers=headers_a,
        )
        assert res_a.status_code == 200, res_a.text
        live_job_id = res_a.json()["job_id"]
        assert len(captured_builds) == 1
        assert callable(captured_builds[0].get("emit_fn")), "_start_live_demo_dive_in must pass a private emit_fn"

        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            j = get_job(live_job_id)
            if j is not None and j.status == "ready":
                break
            time.sleep(0.02)

        # 1. Zero broadcasts on the shared `lesson:demo-heart` channel for User A's live dive-in
        leaked_live = [
            (lid, ev)
            for lid, ev in broadcast_calls
            if getattr(ev, "job_id", None) == live_job_id
            or "Creator Private Dive" in str(ev)
        ]
        assert leaked_live == [], f"Live demo dive-in leaked to shared broadcast: {leaked_live}"

        # 2. Zero events leaked onto the shared LESSON_STORE record
        shared_rec = LESSON_STORE.get("demo-heart")
        assert shared_rec is not None
        assert shared_rec.events == []

        # 3. User A sees their own private dive-in via GET explainer, GET lesson, and overlay state
        st_a = client.get(f"/v1/lessons/demo-heart/explainers/{live_job_id}", headers=headers_a)
        assert st_a.status_code == 200
        assert st_a.json()["status"] == "ready"
        assert st_a.json()["title"] == "Creator Private Dive"

        lesson_a = client.get("/v1/lessons/demo-heart", headers=headers_a).json()
        assert len(lesson_a["segments"]) == base_seg_count + 1
        assert len(demo_module._DEMO_STATE.get_user_overlay_explainers(user_a, "heart")) == 1
        assert len(demo_module._DEMO_STATE.get_user_overlay_events(user_a, "heart")) >= 1

        # 4. User B NEVER sees User A's dive-in (explainer GET, lesson GET, overlay list, private events)
        st_b = client.get(f"/v1/lessons/demo-heart/explainers/{live_job_id}", headers=headers_b)
        assert st_b.status_code == 404

        lesson_b = client.get("/v1/lessons/demo-heart", headers=headers_b).json()
        assert len(lesson_b["segments"]) == base_seg_count
        assert not any("Creator Private Dive" in str(s) or "Private live demo" in str(s) for s in lesson_b["segments"])
        assert demo_module._DEMO_STATE.get_user_overlay_explainers(user_b, "heart") == []
        assert demo_module._DEMO_STATE.get_user_overlay_events(user_b, "heart") == []


def test_finding1_adk_create_dive_in_routes_demo_lessons_through_private_overlay_and_global_limit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """ADK `create_dive_in` on demo lessons must route via `_start_live_demo_dive_in`, never bypassing isolation/caps."""
    monkeypatch.setenv("FLAG_DEMO_CACHE", "on")

    captured_builds: list[dict[str, Any]] = []
    monkeypatch.setattr(
        build_explainer_module, "build_explainer", _make_fake_build_explainer(captured_builds)
    )
    direct_start_called = False

    def _forbidden_direct_start(**_kw: Any) -> Any:
        nonlocal direct_start_called
        direct_start_called = True
        raise AssertionError("create_dive_in bypassed _start_live_demo_dive_in on a demo lesson!")

    bundle = demo_module._DEMO_STATE.load_bundle("heart")
    assert bundle is not None
    settings = _offline_live_demo_settings()
    user_a = AuthUser(id=str(uuid.uuid4()), is_anonymous=True, is_dev=False)
    user_b = AuthUser(id=str(uuid.uuid4()), is_anonymous=True, is_dev=False)

    class _FakeTC:
        def __init__(self, confirmed: bool) -> None:
            self.tool_confirmation = SimpleNamespace(confirmed=confirmed)
            self.actions = SimpleNamespace(skip_summarization=False)

        def request_confirmation(self, **_kw: Any) -> None:
            pass

    async def _run() -> str:
        ctx = TurnRuntimeContext(
            lesson=bundle.lesson,
            user=user_a,
            settings=settings,
            scene_idx=0,
            t=2.0,
            question="Explain bundle of His conduction",
            start_explainer_fn=_forbidden_direct_start,
        )
        with bind_turn_context(ctx):
            res = create_dive_in("", "Explain bundle of His conduction", _FakeTC(confirmed=True))  # type: ignore[arg-type]
        assert res["ok"] is True
        assert res["status"] == "queued"
        jid = str(res["job_id"])
        job_obj = get_job(jid)
        if job_obj is not None and job_obj._task is not None:
            await job_obj._task
        return jid

    job_id = asyncio.run(_run())
    assert not direct_start_called
    assert len(captured_builds) == 1
    assert callable(captured_builds[0].get("emit_fn"))

    # Owner record exists and belongs strictly to user_a
    rec = demo_module._DEMO_STATE.get_explainer_job("demo-heart", job_id)
    assert rec is not None and rec.is_live and rec.user_id == user_a.id
    assert len(demo_module._DEMO_STATE.get_user_overlay_explainers(user_a.id, "heart")) == 1
    assert demo_module._DEMO_STATE.get_user_overlay_explainers(user_b.id, "heart") == []

    # Global rate limit also enforced on the ADK agent path
    monkeypatch.setattr(demo_module, "LIVE_DIVE_GLOBAL_MAX_PER_MINUTE", 1)
    ctx_b = TurnRuntimeContext(
        lesson=bundle.lesson,
        user=user_b,
        settings=settings,
        scene_idx=0,
        t=2.0,
        question="Another live demo dive",
        start_explainer_fn=_forbidden_direct_start,
    )
    with bind_turn_context(ctx_b):
        limited = create_dive_in("", "Another live demo dive", _FakeTC(confirmed=True))  # type: ignore[arg-type]
    assert limited["ok"] is False
    assert limited["error"] == "rate_limited"


# ── Finding 3: Global cap (per-min + max running), TTL pruning, and rec.events cap ──────────────────────────


def test_finding3_global_live_demo_cap_and_max_running_across_anonymous_sessions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Process-wide per-minute bucket and max-running cap block Sybil sessions."""
    monkeypatch.setattr(demo_module, "LIVE_DIVE_GLOBAL_MAX_PER_MINUTE", 5)
    monkeypatch.setattr(demo_module, "LIVE_DIVE_GLOBAL_MAX_RUNNING", 4)

    # 1. Global per-minute bucket across 6 distinct anonymous user IDs
    for idx in range(5):
        demo_module._DEMO_STATE.enforce_live_dive_rate_limit(f"anon-user-{idx}")

    with pytest.raises(demo_module.ApiError) as exc_info:
        demo_module._DEMO_STATE.enforce_live_dive_rate_limit("anon-user-999")
    assert exc_info.value.status == 429
    assert exc_info.value.code == "rate_limited"

    # 2. Global max-running cap (4 active jobs blocks a 5th even when per-min quota has room)
    demo_module.clear_demo_state()
    monkeypatch.setattr(demo_module, "LIVE_DIVE_GLOBAL_MAX_PER_MINUTE", 20)
    monkeypatch.setattr(demo_module, "LIVE_DIVE_GLOBAL_MAX_RUNNING", 4)

    for idx in range(4):
        demo_module._DEMO_STATE.track_active_live_dive(f"job-running-{idx}")

    with pytest.raises(demo_module.ApiError) as exc_running:
        demo_module._DEMO_STATE.enforce_live_dive_rate_limit("fresh-anon-user")
    assert exc_running.value.status == 429
    assert exc_running.value.code == "rate_limited"

    # Releasing one running slot allows the next request
    demo_module._DEMO_STATE.release_active_live_dive("job-running-0")
    demo_module._DEMO_STATE.enforce_live_dive_rate_limit("fresh-anon-user")


def test_finding3_demo_state_ttl_pruning_and_lesson_store_events_cap() -> None:
    """Demo runtime dicts prune after 30 min TTL and LESSON_STORE.record_event caps rec.events."""
    state = demo_module._DEMO_STATE
    uid = "user-ttl-test"
    state.enforce_live_dive_rate_limit(uid)
    state.record_explainer_job(
        demo_name="heart",
        lesson_id="demo-heart",
        job_id="job-ttl-1",
        user_id=uid,
        source="question",
        is_live=True,
    )
    ttl_seg = SegmentManifest(
        id="seg-ttl-0",
        idx=0,
        scene=0,
        start_ms=0,
        duration_ms=5000,
        status="ready",
        narration="TTL check segment.",
        svg="/v1/demo/assets/scenes-0.svg",
        audio="/v1/demo/assets/audio-seg-0.mp3",
    )
    ev = ExplainerReadyEvent(
        lesson_id="demo-heart",
        job_id="job-ttl-1",
        source="question",
        title="TTL Test",
        segments=[ttl_seg],
        placement=ExplainerPlacement(after_segment_id=None, at_end=True, reason="end"),
    )
    state.store_user_overlay_explainer(uid, "heart", ev)
    state.record_user_overlay_event(uid, "heart", {"type": "job.progress", "pct": 10})

    assert len(state._live_dive_windows) == 1
    assert len(state._explainer_jobs) == 1
    assert len(state._user_overlays) == 1
    assert len(state._user_overlay_events) == 1

    # Advance past 30-min TTL
    future = time.monotonic() + demo_module.DEMO_STATE_TTL_SECONDS + 5.0
    state.prune_stale(now=future)

    assert state._live_dive_windows == {}
    assert state._explainer_jobs == {}
    assert state._user_overlays == {}
    assert state._user_overlay_events == {}

    # LESSON_STORE.record_event cap
    sample_lesson = Lesson(
        id="lesson-events-cap",
        title="Cap Test",
        prompt="Test event cap",
        scenes=[],
        segments=[],
    )
    rec = LESSON_STORE.create(sample_lesson, owner_id="u1", job_id="j1")
    total_pushed = MAX_RECORDED_EVENTS_PER_LESSON + 150
    for i in range(total_pushed):
        LESSON_STORE.record_event("lesson-events-cap", {"type": "job.progress", "seq": i})

    assert len(rec.events) == MAX_RECORDED_EVENTS_PER_LESSON
    assert rec.events[0]["seq"] == 150
    assert rec.events[-1]["seq"] == total_pushed - 1


# ── Finding 4: Provenance object on explainer segments and demo bundles ─────────────────────────────────────


def test_finding4_build_explainer_emits_verified_and_fallback_provenance(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """`build_explainer` must emit AnimationProvenance objects (never plain URL strings) and fail-closed on unverified code."""
    sample_svg = '<svg viewBox="0 0 800 600"><g id="component-0"><!--cell--><circle cx="400" cy="300" r="80"/></g></svg>'
    sample_lesson = Lesson(
        id="lesson-prov-test",
        title="Cell Biology",
        prompt="Explain cells",
        scenes=[
            Scene(
                idx=0,
                title="Cell",
                f13_request="animal cell, labelled",
                svg_url="/v1/lessons/lesson-prov-test/assets/scenes/0.svg",
                parts=[ScenePart(part_key="nucleus", scene_idx=0, name="Nucleus", note="Control center.")],
            )
        ],
        segments=[
            SegmentManifest(
                id="seg-0",
                idx=0,
                scene=0,
                start_ms=0,
                duration_ms=6000,
                status="ready",
                narration="Inside the cell.",
                svg="/v1/lessons/lesson-prov-test/assets/scenes/0.svg",
                audio="/v1/lessons/lesson-prov-test/assets/audio/0.wav",
            )
        ],
    )

    class _FakeF13:
        async def draw(self, _req: str, **_kw: Any) -> DrawResult:
            return DrawResult(svg=sample_svg, kind="diagram", request=_req, ms=12)

    async def _fake_tts(_text: str, **_kw: Any) -> SynthesizedSpeech:
        return SynthesizedSpeech(
            audio=b"RIFF\x24\x00\x00\x00WAVEfmt " + b"\x00" * 64,
            duration=6.0,
            voice_id="v1",
            format="wav",
        )

    async def _fake_role_runner(role: str, _prompt: Any, **_kw: Any) -> Any:
        _ = role
        return {
            "data": {
                "title": "Nucleus Deep Dive",
                "summary": "How DNA is packed.",
                "scenes": [
                    {
                        "title": "DNA Coils",
                        "f13_request": "cell nucleus chromatin, labelled",
                        "narration": "Tightly coiled chromatin stores genetic instructions inside the nucleus.",
                        "focus_part": "cell",
                        "camera_hold": "full",
                        "zoom": 1.15,
                        "animation_wish": "Gently pulse the cell nucleus.",
                    },
                    {
                        "title": "Nuclear Pores",
                        "f13_request": "nuclear pore complex, labelled",
                        "narration": "Nuclear pores shuttle RNA messages out to ribosomes in the cytoplasm.",
                        "focus_part": "cell",
                        "camera_hold": "part",
                        "zoom": 1.25,
                        "animation_wish": "Drift vesicles smoothly across pores.",
                    },
                ],
            },
            "ms": 15,
        }

    async def _fake_plan_skill(skill: str, _inp: Any, **_kw: Any) -> Any:
        _ = skill
        return {
            "data": {"after_segment_id": "seg-0", "at_end": False, "reason": "After intro."}
        }

    async def _fake_verify(_lid: str, specs: Any, **_kw: Any) -> list[AnimationVerifyResult]:
        assert len(specs) == 2
        return [
            AnimationVerifyResult(
                code="api.loop((t) => api.set(api.root, { scale: 1 + 0.03 * api.wave(t, 2) }));",
                summary="Verified pulse",
                verified=True,
                attempts=1,
                model="gemini-4-carbon",
                sandbox_ms=145,
                checks_passed=("ast_screen", "sandbox_run", "visual_diff"),
            ),
            AnimationVerifyResult(
                code="api.loop((t) => api.set(api.root, { y: 10 }));",  # unverified! must be dropped!
                summary="Unverified",
                verified=False,
                attempts=2,
                fallback_no_animation=True,
                error="sandbox_timeout",
                model="gemini-4-carbon",
                sandbox_ms=0,
            ),
        ]

    monkeypatch.setattr(build_explainer_module, "write_and_verify_animations", _fake_verify)

    emitted: list[Any] = []

    async def _capture_emit(_lid: str, ev: Any) -> dict[str, Any]:
        emitted.append(ev)
        return {}

    cfg = Settings(
        _env_file=None,  # type: ignore[arg-type]
        SUPABASE_URL="",
        SUPABASE_ANON_KEY="",
        SUPABASE_SERVICE_ROLE_KEY="",
        FLAG_RESEARCH=False,
        FLAG_REMOTE_SANDBOX=False,
    )

    result = asyncio.run(
        build_explainer(
            lesson_id="lesson-prov-test",
            source="part",
            part_key="nucleus",
            lesson=sample_lesson,
            f13_client=_FakeF13(),  # type: ignore[arg-type]
            tts_fn=_fake_tts,
            role_runner=_fake_role_runner,
            skill_runner=_fake_plan_skill,
            emit_fn=_capture_emit,
            settings=cfg,
        )
    )

    assert len(result.segments) == 2
    seg_verified, seg_fallback = result.segments

    assert isinstance(seg_verified.animation, AnimationProvenance)
    assert seg_verified.animation.status == "verified"
    assert seg_verified.animation.model == "gemini-4-carbon"
    assert seg_verified.animation.sandbox_ms == 145
    assert seg_verified.animation.url is not None
    assert seg_verified.animation_code is not None and "api.loop" in seg_verified.animation_code

    # Unverified animation is fail-closed: fallback provenance + animation_code=None
    assert isinstance(seg_fallback.animation, AnimationProvenance)
    assert seg_fallback.animation.status == "fallback"
    assert seg_fallback.animation.url is None
    assert seg_fallback.animation_code is None


def test_finding4_all_three_demo_bundles_serve_verified_provenance(
    monkeypatch: pytest.MonkeyPatch,
    make_auth_headers: Callable[..., dict[str, str]],
) -> None:
    """Every segment in all 3 demo bundles + prepared explainers must carry status='verified' AnimationProvenance."""
    monkeypatch.setenv("AUTH_DEV_FALLBACK", "false")
    monkeypatch.setenv("FLAG_DEMO_CACHE", "on")
    headers = make_auth_headers(str(uuid.uuid4()), is_anonymous=True)

    with TestClient(create_app()) as client:
        for dname in ("heart", "volcano", "photosynthesis"):
            lid = f"demo-{dname}"
            res = client.get(f"/v1/lessons/{lid}", headers=headers)
            assert res.status_code == 200
            lesson = Lesson.model_validate(res.json())
            assert len(lesson.segments) >= 14
            for seg in lesson.segments:
                assert isinstance(seg.animation, AnimationProvenance), f"{lid} {seg.id} missing AnimationProvenance"
                assert seg.animation.status == "verified"
                assert seg.animation.url and seg.animation.url.startswith("http://testserver/v1/demo/")
                assert seg.animation_code

            bundle = demo_module._DEMO_STATE.load_bundle(dname)  # type: ignore[arg-type]
            assert bundle is not None
            for exp in bundle.prepared_explainers:
                exp_res = client.get(f"/v1/lessons/{lid}/explainers/{exp.job_id}", headers=headers)
                assert exp_res.status_code == 200
                for bseg in exp_res.json()["segments"]:
                    assert isinstance(bseg["animation"], dict)
                    assert bseg["animation"]["status"] == "verified"
                    assert bseg["animation"]["url"].startswith("http://testserver/v1/demo/")
                    assert bseg["animation_code"]


# ── Finding 5: Raw user IDs never appear in voice.token_issued or demo.live_dive_started logs ───────────────


def test_finding5_user_ids_are_hashed_in_voice_and_demo_logs(
    monkeypatch: pytest.MonkeyPatch,
    make_auth_headers: Callable[..., dict[str, str]],
    caplog: pytest.LogCaptureFixture,
) -> None:
    """`voice.token_issued` and `demo.live_dive_started` must log `hash_user_id(user.id)`, never raw user UUID."""
    monkeypatch.setenv("AUTH_DEV_FALLBACK", "false")
    monkeypatch.setenv("FLAG_DEMO_CACHE", "on")

    raw_uid = "11111111-2222-3333-4444-555555559999"
    expected_hash = hash_user_id(raw_uid)
    assert expected_hash and expected_hash != raw_uid
    headers = make_auth_headers(raw_uid, is_anonymous=True)

    class _FakeGradium:
        async def issue_voice_token(self) -> VoiceToken:
            return VoiceToken(token="tok-ephemeral", expires_at="2026-11-29T12:00:00Z")

    captured: list[dict[str, Any]] = []
    monkeypatch.setattr(build_explainer_module, "build_explainer", _make_fake_build_explainer(captured))

    app = create_app(settings_override=_offline_live_demo_settings())
    app.dependency_overrides[voice_router.get_gradium_service] = lambda: _FakeGradium()

    caplog.set_level(logging.INFO)
    with TestClient(app) as client:
        r_tok = client.post("/v1/voice/token", json={"lesson_id": "demo-heart"}, headers=headers)
        assert r_tok.status_code == 200, r_tok.text

        r_live = client.post(
            "/v1/lessons/demo-heart/ask",
            json={"question": "Explain the sinoatrial pacemaker potential in detail", "scene_idx": 1, "t": 5.0},
            headers=headers,
        )
        assert r_live.status_code == 200, r_live.text

    voice_logs = [rec.getMessage() for rec in caplog.records if "voice.token_issued" in rec.getMessage()]
    demo_logs = [rec.getMessage() for rec in caplog.records if "demo.live_dive_started" in rec.getMessage()]

    assert voice_logs, "Expected voice.token_issued log record"
    assert demo_logs, "Expected demo.live_dive_started log record"

    for line in voice_logs + demo_logs:
        assert raw_uid not in line, f"Raw user ID leaked in log line: {line}"
        assert expected_hash in line, f"Expected hashed user ID in log line: {line}"


# ── Finding 6: ffmpeg subprocess killed & reaped on timeout ─────────────────────────────────────────────────


def test_finding6_ffmpeg_process_is_killed_and_awaited_on_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """`_encode_mp3_bytes` must kill and await the ffmpeg subprocess when `wait_for` times out."""
    killed = False
    waited = False

    class _HangingProc:
        returncode: int | None = None

        async def communicate(self, _data: bytes) -> tuple[bytes, bytes]:
            await asyncio.sleep(30.0)
            return b"", b""

        def kill(self) -> None:
            nonlocal killed
            killed = True
            self.returncode = -9

        async def wait(self) -> int:
            nonlocal waited
            waited = True
            return -9

    fake_proc = _HangingProc()

    async def _fake_exec(*_args: Any, **_kwargs: Any) -> _HangingProc:
        return fake_proc

    async def _fast_wait_for(coro: Any, timeout: float) -> Any:
        _ = timeout
        coro.close()
        raise asyncio.TimeoutError()

    monkeypatch.setattr(gradium_client_module.shutil, "which", lambda _name: "/usr/bin/ffmpeg")
    monkeypatch.setattr(gradium_client_module.asyncio, "create_subprocess_exec", _fake_exec)
    monkeypatch.setattr(gradium_client_module.asyncio, "wait_for", _fast_wait_for)

    with pytest.raises(asyncio.TimeoutError):
        asyncio.run(gradium_client_module._encode_mp3_bytes(b"RIFF\x24\x00\x00\x00WAVE" + b"\x00" * 40))

    assert killed is True, "Expected ffmpeg proc.kill() on timeout"
    assert waited is True, "Expected await proc.wait() on timeout"
