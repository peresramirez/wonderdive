"""Tests for Issue #108: Three 2+ min demos, prepared dive-ins, per-user live dive-in overlays, and ReDoS/log safety."""
from __future__ import annotations

import asyncio
from collections.abc import Callable, Iterator
import logging
from pathlib import Path
import time
from typing import Any
import uuid

from fastapi.testclient import TestClient
import pytest

from app.core.config import REPO_ROOT, Settings
from app.core.jobs import get_job
import app.jobs.build_explainer as build_explainer_module
from app.jobs.build_explainer import ExplainerBuildResult, reset_explainer_state
from app.jobs.build_lesson import LESSON_STORE
from app.main import create_app
from app.models.common import SourceRef
from app.models.events import ExplainerPlacement, ExplainerReadyEvent
from app.models.lessons import CameraSpec, CaptionWord, Lesson, SegmentManifest
from app.routers import demo as demo_module


@pytest.fixture(autouse=True)
def _reset_demo_and_explainer_stores() -> Iterator[None]:
    demo_module.clear_demo_state()
    reset_explainer_state()
    yield
    demo_module.clear_demo_state()
    reset_explainer_state()


def test_three_demo_bundles_routes_assets_prepared_dives_and_heart_alias(
    monkeypatch: pytest.MonkeyPatch,
    make_auth_headers: Callable[..., dict[str, str]],
) -> None:
    """Verify all 3 showcase demos (`solar-system`, `dinosaurs`, `heart`) + reachable legacy demos meet every contract."""
    monkeypatch.setenv("AUTH_DEV_FALLBACK", "false")
    monkeypatch.setenv("FLAG_DEMO_CACHE", "on")
    monkeypatch.setenv("GEMINI_API_KEY", "")
    monkeypatch.setenv("ESPRESSO_API_KEY", "")

    user_headers = make_auth_headers(str(uuid.uuid4()), is_anonymous=True)
    demo_root = REPO_ROOT / "apps" / "web" / "fixtures" / "demo"
    total_bytes = sum(p.stat().st_size for p in demo_root.rglob("*") if p.is_file())
    assert total_bytes < 25 * 1024 * 1024, f"Expected demo dir < 25 MB, got {total_bytes} B"

    with TestClient(create_app()) as client:
        status_res = client.get("/v1/demo/status")
        assert status_res.status_code == 200
        status_json = status_res.json()
        assert status_json["enabled"] is True
        assert status_json["ready"] is True
        demo_names = [d["demo"] for d in status_json["demos"]]
        assert demo_names == ["solar-system", "dinosaurs", "heart", "volcano", "photosynthesis"]

        # Invalid demo name rejected cleanly with 422
        bad_start = client.post("/v1/demo/start", json={"demo": "blackhole"}, headers=user_headers)
        assert bad_start.status_code == 422

        # Unauthenticated write rejected with 401
        assert client.post("/v1/demo/start", json={"demo": "solar-system"}).status_code == 401

        featured = {"solar-system", "dinosaurs", "heart"}
        for dname in ("solar-system", "dinosaurs", "heart", "volcano", "photosynthesis"):
            demo_headers = make_auth_headers(str(uuid.uuid4()), is_anonymous=True)
            start_res = client.post(
                "/v1/demo/start",
                json={"demo": dname, "reset_leaderboard": True},
                headers=demo_headers,
            )
            assert start_res.status_code == 202, (dname, start_res.text)
            expected_id = f"demo-{dname}"
            assert start_res.json()["lesson_id"] == expected_id
            assert start_res.json()["status"] == "ready"

            lesson_res = client.get(f"/v1/lessons/{expected_id}", headers=demo_headers)
            assert lesson_res.status_code == 200, (dname, lesson_res.text)
            lesson = Lesson.model_validate(lesson_res.json())
            assert lesson.id == expected_id
            min_scenes = 8 if dname in featured else 5
            assert min_scenes <= len(lesson.scenes) <= 10, (dname, len(lesson.scenes))
            assert len(lesson.segments) >= 14
            total_dur_ms = sum(seg.duration_ms for seg in lesson.segments)
            assert total_dur_ms >= 120_000, f"{dname} duration {total_dur_ms} ms < 120,000 ms"
            assert len(lesson.checkpoints) >= 3
            assert len(lesson.sources) >= 1

            # Every block has real audio + verified animation + content-appropriate camera transition
            for sc in lesson.scenes:
                assert sc.transition in ("zoom_dive", "step_reveal", "morph", "pan", "fade")
                if sc.dive_into is None:
                    assert sc.transition != "zoom_dive"
            for seg in lesson.segments:
                assert seg.audio is not None
                assert seg.animation is not None
                assert seg.animation_code and "api.loop" in seg.animation_code
                assert seg.camera.transition in ("zoom_dive", "step_reveal", "morph", "pan", "fade")
                if seg.camera.transition == "zoom_dive":
                    assert seg.camera.push_to and seg.camera.push_to.startswith("part:")
                svg_name = seg.svg.rsplit("/", 1)[-1]
                svg_r = client.get(f"/v1/lessons/{expected_id}/assets/{svg_name}")
                assert svg_r.status_code == 200
                assert "image/svg+xml" in svg_r.headers["content-type"]

            # >= 3 prepared dive-ins attached to distinct parts (`has_explainer=True`), instant from cache
            prepared_parts = list({pt.part_key: pt for pt in lesson.parts if pt.has_explainer}.values())
            assert len(prepared_parts) >= 3, (dname, prepared_parts)

            seen_job_ids: set[str] = set()
            for pt in prepared_parts[:3]:
                exp_create = client.post(
                    f"/v1/lessons/{expected_id}/parts/{pt.part_key}/explainer",
                    headers=demo_headers,
                )
                assert exp_create.status_code == 202, exp_create.text
                jid = exp_create.json()["job_id"]
                seen_job_ids.add(jid)
                exp_status = client.get(
                    f"/v1/lessons/{expected_id}/explainers/{jid}",
                    headers=demo_headers,
                )
                assert exp_status.status_code == 200
                st_body = exp_status.json()
                assert st_body["status"] == "ready"
                assert st_body["timings"].get("cached") is True
                assert len(st_body["segments"]) >= 2
            assert len(seen_job_ids) >= 3

            # Share + Join + Quiz per demo
            share_res = client.post(f"/v1/lessons/{expected_id}/share", headers=demo_headers)
            assert share_res.status_code == 200
            slug = share_res.json()["slug"]
            assert slug == f"{dname}-demo"

            join_res = client.post(
                f"/v1/play/{slug}/join",
                json={"display_name": f"Player_{dname[:6]}"},
                headers=demo_headers,
            )
            assert join_res.status_code == 200

        # Heart alias remains intact and legacy /v1/demo/assets/* resolves strictly to heart (never solar-system)
        heart_alias = client.get("/v1/lessons/heart", headers=user_headers)
        assert heart_alias.status_code == 200
        assert heart_alias.json()["id"] == "heart"
        legacy_heart_svg = client.get("/v1/demo/assets/scenes-1.svg")
        solar_svg = client.get("/v1/demo/solar-system/assets/scenes-1.svg")
        assert legacy_heart_svg.status_code == 200 and solar_svg.status_code == 200
        assert legacy_heart_svg.content != solar_svg.content
        assert b"ventricle" in legacy_heart_svg.content.lower() or b"heart" in legacy_heart_svg.content.lower()


def test_live_dive_in_inside_demo_creates_isolated_per_user_overlay_and_rate_limits(
    monkeypatch: pytest.MonkeyPatch,
    make_auth_headers: Callable[..., dict[str, str]],
) -> None:
    """Verify typed/spoken new questions in a demo run live `build_explainer` in an isolated per-user overlay."""
    monkeypatch.setenv("AUTH_DEV_FALLBACK", "false")
    monkeypatch.setenv("FLAG_DEMO_CACHE", "on")

    user_a_id = str(uuid.uuid4())
    user_b_id = str(uuid.uuid4())
    user_a_headers = make_auth_headers(user_a_id, is_anonymous=True)
    user_b_headers = make_auth_headers(user_b_id, is_anonymous=True)

    captured_calls: list[dict[str, Any]] = []

    async def _fake_live_build_explainer(**kwargs: Any) -> ExplainerBuildResult:
        captured_calls.append(dict(kwargs))
        lid = str(kwargs["lesson_id"])
        jid = str(kwargs["job_id"])
        q = str(kwargs.get("question") or "Live volcanic glass")
        seg = SegmentManifest(
            id=f"{jid}-seg-0",
            idx=0,
            scene=0,
            start_ms=0,
            duration_ms=7200,
            status="ready",
            narration=f"Live generated dive-in answering: {q}",
            svg="/v1/demo/volcano/assets/scenes-0.svg",
            audio="/v1/demo/volcano/assets/audio-seg-0.mp3",
            captions=[CaptionWord(w="Live", t=0, d=300)],
            camera=CameraSpec(hold="full", dive_at_end=False, zoom=1.1),
            animation_code="api.loop((t) => api.set(api.root, { scale: 1 + 0.03 * api.wave(t, 2.0) }));",
        )
        return ExplainerBuildResult(
            lesson_id=lid,
            job_id=jid,
            source="question",
            part_key=kwargs.get("part_key"),
            title="Volcanic Lightning Live Dive",
            summary="How colliding ash grains generate lightning bolts.",
            segments=[seg],
            placement=ExplainerPlacement(
                after_segment_id="seg-2",
                at_end=False,
                reason="Slotted cleanly at the chapter boundary right ahead of your playhead.",
            ),
            sources=[
                SourceRef(
                    title="USGS Volcanic Lightning",
                    url="https://www.usgs.gov/volcanoes",
                    domain="www.usgs.gov",
                    used_for=f"explainer:{jid}",
                )
            ],
            timings={"total_ms": 42},
        )

    monkeypatch.setattr(build_explainer_module, "build_explainer", _fake_live_build_explainer)

    app = create_app(
        settings_override=Settings(
            _env_file=None,  # type: ignore[arg-type]
            SUPABASE_URL="",
            SUPABASE_ANON_KEY="",
            SUPABASE_SERVICE_ROLE_KEY="",
            SUPABASE_JWT_SECRET="wonderdive-offline-pytest-jwt-secret-32b",
            GEMINI_API_KEY="stub-gemini-key",
            ESPRESSO_API_KEY="stub-f13-key",
            GRADIUM_API_KEY="",
            TAVILY_API_KEY="",
            FLAG_REMOTE_SANDBOX=False,
        )
    )

    with TestClient(app) as client:
        baseline_b = client.get("/v1/lessons/demo-volcano", headers=user_b_headers)
        assert baseline_b.status_code == 200
        base_seg_count = len(baseline_b.json()["segments"])

        # User A types a brand-new question that is NOT a prepared dive-in
        ask_live = client.post(
            "/v1/lessons/demo-volcano/ask",
            json={
                "question": "How do hydrothermal black smoker vents support deep-sea tube worms without sunlight?",
                "scene_idx": 0,
                "t": 4.2,
            },
            headers=user_a_headers,
        )
        assert ask_live.status_code == 200, ask_live.text
        ask_json = ask_live.json()
        assert ask_json["kind"] == "render_offer"
        live_job_id = ask_json["job_id"]
        assert live_job_id.startswith("job-exp-")
        assert len(captured_calls) == 1

        # Wait briefly for background job completion callback to populate User A's overlay
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            job_obj = get_job(live_job_id)
            if job_obj is not None and job_obj.status == "ready":
                break
            time.sleep(0.02)

        # User A sees `status == "ready"` on `/explainers/{job_id}` AND slotted segment in `/lessons/demo-volcano`
        st_a = client.get(
            f"/v1/lessons/demo-volcano/explainers/{live_job_id}",
            headers=user_a_headers,
        )
        assert st_a.status_code == 200, st_a.text
        assert st_a.json()["status"] == "ready"
        assert st_a.json()["title"] == "Volcanic Lightning Live Dive"
        assert st_a.json()["placement"]["after_segment_id"] == "seg-2"

        lesson_a = client.get("/v1/lessons/demo-volcano", headers=user_a_headers).json()
        assert len(lesson_a["segments"]) == base_seg_count + 1
        assert any("Live generated dive-in" in s["narration"] for s in lesson_a["segments"])

        # User B NEVER sees User A's private live dive-in, and cached LESSON_STORE bundle is untouched!
        st_b = client.get(
            f"/v1/lessons/demo-volcano/explainers/{live_job_id}",
            headers=user_b_headers,
        )
        assert st_b.status_code == 404

        lesson_b = client.get("/v1/lessons/demo-volcano", headers=user_b_headers).json()
        assert len(lesson_b["segments"]) == base_seg_count
        assert not any("Live generated dive-in" in s["narration"] for s in lesson_b["segments"])
        assert len(LESSON_STORE.get("demo-volcano").lesson.segments) == base_seg_count  # type: ignore[union-attr]

        # Per-user burst rate limit triggers 429 on rapid repeated live dive-ins for User A, while User B still succeeds
        hit_429 = False
        for i in range(6):
            r = client.post(
                "/v1/lessons/demo-volcano/ask",
                json={"question": f"Brand new live question number {i} about extraterrestrial cryovolcanoes?"},
                headers=user_a_headers,
            )
            if r.status_code == 429:
                hit_429 = True
                assert r.json()["error"]["code"] == "rate_limited"
                break
        assert hit_429, "Expected per-user live dive-in rate limit to return 429"

        r_user_b = client.post(
            "/v1/lessons/demo-volcano/ask",
            json={"question": "How do cryovolcanoes erupt liquid water and ammonia on Enceladus?"},
            headers=user_b_headers,
        )
        assert r_user_b.status_code == 200
        assert r_user_b.json()["kind"] == "render_offer"


def test_10k_char_redos_timing_and_safe_log_sanitization(caplog: pytest.LogCaptureFixture) -> None:
    """Security check: 10,000-char pathological inputs run in < 25 ms (no ReDoS) and logs strip CR/LF."""
    bundle = demo_module._DEMO_STATE.load_bundle("heart")
    assert bundle is not None

    adversarial_inputs = [
        "a" * 10_000 + "!",
        "dive into " + ("d1 " * 3_500) + "!",
        ("what is " * 1_250) + "?",
        ("red   blood   " * 800) + "x",
        "../" * 3_400 + "scenes-0.svg",
    ]

    t0 = time.perf_counter()
    for payload in adversarial_inputs:
        norm = demo_module._bounded_words_text(payload)
        _ = demo_module._contains_phrase(norm, "red blood cell")
        _ = demo_module._match_nav_utterance(payload)
        _ = demo_module._extract_badge_dive_target(payload)
        _ = demo_module._SAFE_ASSET_NAME_RE.match(payload[:200])
        req = demo_module.AskRequest(question=payload[:500])
        _ = demo_module._match_cached_ask(bundle, req, "http://testserver")
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    assert elapsed_ms < 25.0, f"10k-char matcher suite took {elapsed_ms:.2f} ms (>= 25 ms)"

    # Verify log injection sequences in untrusted IDs are sanitized via `safe_log()`
    caplog.set_level(logging.WARNING, logger="app.routers.demo")
    malicious_lesson_id = "demo-heart\r\nFAKE_LOG_LINE: admin=true"

    async def _run_log_test() -> None:
        settings = Settings(
            _env_file=None,  # type: ignore[arg-type]
            SUPABASE_URL="https://example.supabase.co",
            SUPABASE_SERVICE_ROLE_KEY="service-role-test-secret",
        )

        async def _boom(*_a: Any, **_kw: Any) -> dict[str, Any]:
            raise RuntimeError("boom\r\ninjected")

        orig_emit = demo_module.sb_emit
        demo_module.sb_emit = _boom  # type: ignore[assignment]
        try:
            await demo_module._emit_demo_event_safely(
                malicious_lesson_id,
                {"type": "lesson.ready"},
                settings=settings,
            )
        finally:
            demo_module.sb_emit = orig_emit  # type: ignore[assignment]

    asyncio.run(_run_log_test())
    assert caplog.records
    for rec in caplog.records:
        rendered = rec.getMessage()
        assert "\r" not in rendered and "\n" not in rendered
