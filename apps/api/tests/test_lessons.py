"""Unit, integration, and live smoke tests for the lesson pipeline (`POST /v1/lessons`, `GET /v1/lessons/{id}`, `build_lesson`, `lanes`)."""
from __future__ import annotations

import asyncio
import os
import time
from datetime import UTC, datetime, timedelta
from typing import Any

import jwt
import pytest
from fastapi.testclient import TestClient

import app.core.config as config_module
from app.core.config import Settings
from app.core.jobs import get_job, job_runner
from app.core.security import reset_rate_limits
from app.jobs.build_lesson import (
    LESSON_STORE,
    BatchAnimItem,
    PipelineDeps,
    SandboxCheckResult,
    SupabaseBridge,
    WarmSandboxAdapter,
    block_build_mode,
    build_captions,
    extract_svg_metadata,
    run_build_lesson,
    sanitize_svg,
    screen_animation_code,
)
from app.jobs.lanes import LessonLanes, PriorityLane
from app.main import create_app
from app.models import (
    Lesson,
    LessonCreateRequest,
    RealtimeEventAdapter,
)
from app.routers.lessons import LESSONS_CREATE_BURST, get_pipeline_deps
from app.services.f13 import DrawResult, Part
from app.services.gradium import SynthesizedSpeech, WordTiming
from app.services.supabase import (
    capture_emitted_events,
    reset_supabase_clients,
)
from app.services.tavily import ResearchOutput
from app.skills import SkillRunResult

_SUPABASE_ENV_KEYS = (
    "SUPABASE_PROJECT_REF",
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_DB_PASSWORD",
    "SUPABASE_JWT_SECRET",
)

FAKE_WAV = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\xbb\x00\x00\x00\x77\x01\x00\x02\x00\x10\x00data\x00\x00\x00\x00"

SAMPLE_HEART_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 480" width="640" height="480">
  <rect data-role="background" width="640" height="480" fill="#fff"/>
  <g data-part="heart"><!--Heart--><circle cx="320" cy="240" r="80" fill="#ffcf22"/></g>
  <g data-part="left-ventricle"><!--Left ventricle--><rect x="280" y="220" width="60" height="80" fill="#e63946"/></g>
  <g data-part="aorta"><!--Aorta--><path d="M320 160 L320 80" stroke="#000"/></g>
  <g data-label="heart"><text data-role="label">Heart</text></g>
  <g data-label="left-ventricle"><text data-role="label">Left ventricle</text></g>
  <g data-label="aorta"><text data-role="label">Aorta</text></g>
</svg>"""

SAMPLE_DRAWING_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 480" width="640" height="480">
  <g id="component-0"><!--body--><rect x="100" y="100" width="200" height="120"/></g>
  <g id="component-1"><!--wheel--><circle cx="140" cy="240" r="30"/></g>
  <g id="component-2"><!--wheel--><circle cx="260" cy="240" r="30"/></g>
</svg>"""


@pytest.fixture(autouse=True)
def _clean_lesson_store(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> Any:
    """Keep offline unit tests isolated from exported developer `.env` Supabase credentials."""
    if not request.node.name.startswith("test_live_"):
        for key in _SUPABASE_ENV_KEYS:
            monkeypatch.delenv(key, raising=False)
    reset_supabase_clients()
    LESSON_STORE.clear()
    yield
    LESSON_STORE.clear()
    reset_supabase_clients()


# ── Helpers for deterministic pipeline tests ────────────────────────────────────────────────────────────────
def _make_storyboard_data() -> dict[str, Any]:
    return {
        "title": "How the Heart Pumps Blood",
        "audience": "teen",
        "outline": [
            {
                "scene_idx": 0,
                "title": "Circulatory System",
                "goal": "See how blood loops between lungs and body.",
                "f13_request": "the human circulatory system, labelled",
                "f13_kind": "diagram",
                "scale": "1.7 m",
                "dive_into": "heart",
            },
            {
                "scene_idx": 1,
                "title": "Four Chambers of the Heart",
                "goal": "Trace blood through four chambers and valves.",
                "f13_request": "the human heart, labelled",
                "f13_kind": "diagram",
                "scale": "12 cm",
                "dive_into": "left-ventricle",
            },
            {
                "scene_idx": 2,
                "title": "Heart Wall Muscle",
                "goal": "Inspect the thick muscular myocardium wall.",
                "f13_request": "cross-section of the heart wall, labelled",
                "f13_kind": "diagram",
                "scale": "2 cm",
                "dive_into": "",
            },
        ],
        "first_segment": {
            "id": "seg-0",
            "idx": 0,
            "scene": 0,
            "duration_s": 8.0,
            "f13_request": "the human circulatory system, labelled",
            "f13_kind": "diagram",
            "narration": "Rivers of blood travel through your body every second. Let us dive right into your heart.",
            "animation_wish": "pulse the heart gently like a steady heartbeat",
            "camera": {
                "hold": "full",
                "push_to": "part:heart",
                "dive_at_end": True,
                "zoom": 1.25,
            },
            "highlights": [
                {"part": "heart", "at_ms": 4200, "duration_ms": 1500},
            ],
        },
    }


def _make_planner_data() -> dict[str, Any]:
    return {
        "title": "How the Heart Pumps Blood",
        "audience": "teen",
        "language": "en",
        "outro": "Every heartbeat keeps oxygen flowing to trillions of cells.",
        "scenes": [
            {
                "idx": 0,
                "title": "Circulatory System",
                "f13_request": "the human circulatory system, labelled",
                "f13_kind": "diagram",
                "f13_labels": False,
                "scale": "1.7 m",
                "dive_into": "heart",
                "parts": [
                    {"part_key": "heart", "name": "Heart", "note": "Muscular pump driving blood."},
                    {"part_key": "aorta", "name": "Aorta", "note": "Main artery leaving the heart."},
                ],
            },
            {
                "idx": 1,
                "title": "Four Chambers of the Heart",
                "f13_request": "the human heart, labelled",
                "f13_kind": "diagram",
                "f13_labels": False,
                "scale": "12 cm",
                "dive_into": "left-ventricle",
                "parts": [
                    {"part_key": "left-ventricle", "name": "Left ventricle", "note": "Thickest pumping chamber."},
                    {"part_key": "aorta", "name": "Aorta", "note": "Carries oxygen-rich blood to body."},
                ],
            },
            {
                "idx": 2,
                "title": "Heart Wall Muscle",
                "f13_request": "cross-section of the heart wall, labelled",
                "f13_kind": "diagram",
                "f13_labels": False,
                "scale": "2 cm",
                "dive_into": "",
                "parts": [
                    {"part_key": "heart", "name": "Myocardium", "note": "Muscle layer that contracts."},
                    {"part_key": "aorta", "name": "Coronary vessel", "note": "Feeds the heart muscle."},
                ],
            },
        ],
        "segments": [
            {
                "id": "seg-0",
                "idx": 0,
                "scene": 0,
                "start_ms": 0,
                "duration_ms": 8000,
                "narration": "Rivers of blood travel through your body every second. Let us dive right into your heart.",
                "animation_wish": "pulse the heart gently like a steady heartbeat",
                "camera": {"hold": "full", "push_to": "part:heart", "dive_at_end": True, "zoom": 1.25},
                "highlights": [{"part": "heart", "at": 4200, "duration_ms": 1500}],
            },
            {
                "id": "seg-1",
                "idx": 1,
                "scene": 1,
                "start_ms": 8000,
                "duration_ms": 8200,
                "narration": "Four chambers and four one-way valves keep blood moving forward without ever flowing backward.",
                "animation_wish": "gentle rhythmic squeeze on left-ventricle",
                "camera": {"hold": "full", "push_to": "part:left-ventricle", "dive_at_end": False, "zoom": 1.2},
                "highlights": [{"part": "left-ventricle", "at": 2200, "duration_ms": 1400}],
            },
            {
                "id": "seg-2",
                "idx": 2,
                "scene": 1,
                "start_ms": 16200,
                "duration_ms": 7500,
                "narration": "Now watch the left ventricle push oxygenated blood straight up into the aorta.",
                "animation_wish": "pulse aorta when blood exits",
                "camera": {"hold": "part", "push_to": "part:left-ventricle", "dive_at_end": True, "zoom": 1.4},
                "highlights": [{"part": "aorta", "at": 3000, "duration_ms": 1400}],
            },
            {
                "id": "seg-3",
                "idx": 3,
                "scene": 2,
                "start_ms": 23700,
                "duration_ms": 7000,
                "narration": "Inside the wall, thick cardiac muscle contracts in unison more than a hundred thousand times a day.",
                "animation_wish": "none",
                "camera": {"hold": "full", "push_to": "", "dive_at_end": False, "zoom": 1.1},
                "highlights": [{"part": "heart", "at": 1500, "duration_ms": 1500}],
            },
        ],
        "checkpoints": [
            {
                "quiz_id": "quiz-1",
                "after_scene": 1,
                "after_segment": 2,
                "about_scene": 1,
                "kind": "multiple_choice",
                "question": "Which chamber has the thickest wall to pump blood to the whole body?",
                "options": ["Left ventricle", "Right atrium", "Left atrium"],
                "answer": "Left ventricle",
                "points": 10,
                "replay": {"scene_idx": 1, "segment_idx": 1, "t": 1.5},
            }
        ],
    }


def _make_narrator_data(scene_idx: int = 1) -> dict[str, Any]:
    return {
        "scene_idx": scene_idx,
        "audience": "teen",
        "language": "en",
        "tone_summary": "Clear, vivid secondary-school science.",
        "segments": [
            {
                "segment_idx": 0,
                "narration": "Four chambers and four one-way valves beat in rhythm to push blood forward. Now dive into the thick muscular left ventricle.",
                "estimated_duration_s": 8.5,
                "focus_parts": ["left-ventricle", "aorta"],
            }
        ],
    }


class RecordingBridge(SupabaseBridge):
    """Offline SupabaseBridge subclass that records saved sources, checkpoints, and events."""

    def __init__(self) -> None:
        super().__init__(Settings(_env_file=(), SUPABASE_URL="", SUPABASE_SERVICE_ROLE_KEY=""))
        self.saved_sources: list[dict[str, Any]] = []
        self.saved_checkpoints: list[dict[str, Any]] = []
        self.emitted_events: list[dict[str, Any]] = []
        self.seg0_ready_event = asyncio.Event()
        self.seg1_ready_event = asyncio.Event()

    async def emit(self, lesson_id: str, event: Any) -> None:
        validated = RealtimeEventAdapter.validate_python(event)
        payload = validated.model_dump(mode="json", exclude_none=True)
        self.emitted_events.append(payload)
        LESSON_STORE.record_event(lesson_id, payload)
        if payload.get("type") == "segment.ready" and payload.get("idx") == 0:
            self.seg0_ready_event.set()
        if payload.get("type") == "segment.ready" and payload.get("idx") == 1:
            self.seg1_ready_event.set()

    async def save_sources(self, lesson_id: str, sources: Any) -> None:
        for src in sources:
            self.saved_sources.append({"lesson_id": lesson_id, **src.model_dump(exclude_none=True)})

    async def save_checkpoints(self, lesson_id: str, checkpoints: Any, answers: Any) -> None:
        for cp in checkpoints:
            self.saved_checkpoints.append(
                {"lesson_id": lesson_id, "quiz_id": cp.quiz_id, "answer": answers.get(cp.quiz_id)}
            )


class FakeWarmSandbox(WarmSandboxAdapter):
    """Fake warm Google DeepMind sandbox tracking acquire timing, batch calls, and optional failures."""

    def __init__(self, *, fail_once_idx: int | None = None, acquire_delay_s: float = 0.02) -> None:
        super().__init__()
        self.acquired: list[str] = []
        self.batches: list[list[int]] = []
        self._fail_once_idx = fail_once_idx
        self._failed_already: set[int] = set()
        self._acquire_delay_s = acquire_delay_s

    async def acquire(self, lesson_id: str, settings: Settings) -> dict[str, Any]:
        await asyncio.sleep(self._acquire_delay_s)
        self.acquired.append(lesson_id)
        return {"status": "ready", "backend": "fake-sandbox", "ms": 20}

    async def verify_batch(
        self, lesson_id: str, items: list[BatchAnimItem], settings: Settings
    ) -> dict[int, SandboxCheckResult]:
        self.batches.append([it.idx for it in items])
        out: dict[int, SandboxCheckResult] = {}
        for it in items:
            why = screen_animation_code(it.code)
            if why:
                out[it.idx] = SandboxCheckResult(ok=False, error=why, verified_remotely=True, ms=12)
            elif self._fail_once_idx == it.idx and it.idx not in self._failed_already:
                self._failed_already.add(it.idx)
                out[it.idx] = SandboxCheckResult(
                    ok=False, error="ReferenceError: badVar is not defined", verified_remotely=True, ms=12
                )
            else:
                out[it.idx] = SandboxCheckResult(ok=True, error=None, verified_remotely=True, ms=12)
        return out


# ── 1. Priority Lanes Unit Tests ────────────────────────────────────────────────────────────────────────────
async def test_priority_lane_runs_segments_0_and_1_before_higher_indices() -> None:
    lane = PriorityLane("tts", max_concurrency=1)
    gate = asyncio.Event()
    order: list[int] = []

    async def _blocker() -> None:
        await gate.wait()

    async def _worker(seg_idx: int) -> None:
        order.append(seg_idx)

    # Occupy the single slot
    t_block = asyncio.create_task(lane.run(0, _blocker))
    await asyncio.sleep(0.01)

    # Enqueue out of order: segments 5, 3, 4, then 1, then 0
    queued = [
        asyncio.create_task(lane.run(prio, lambda p=prio: _worker(p)))
        for prio in (5, 3, 4, 1, 0)
    ]
    await asyncio.sleep(0.01)
    assert lane.waiting == 5

    gate.set()
    await asyncio.gather(t_block, *queued)

    assert order == [0, 1, 3, 4, 5]
    assert lane.peak_active == 1
    assert lane.stats().completed == 6


async def test_priority_lane_enforces_concurrency_and_rate_spacing() -> None:
    lane = PriorityLane("f13", max_concurrency=2, min_interval_s=0.05)
    starts: list[float] = []
    active = 0
    peak = 0

    async def _work() -> None:
        nonlocal active, peak
        starts.append(time.monotonic())
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0.03)
        active -= 1

    await asyncio.gather(*(lane.run(i, _work) for i in range(4)))
    assert peak <= 2
    assert len(starts) == 4
    # Verify start spacing honors ~50 ms interval
    for a, b in zip(starts, starts[1:]):
        assert b - a >= 0.04


async def test_priority_lane_cancellation_does_not_leak_capacity() -> None:
    lane = PriorityLane("sandbox", max_concurrency=1)
    gate = asyncio.Event()

    t1 = asyncio.create_task(lane.run(0, lambda: gate.wait()))
    await asyncio.sleep(0.01)
    t_cancel = asyncio.create_task(lane.run(1, lambda: asyncio.sleep(0)))
    t_after = asyncio.create_task(lane.run(2, lambda: asyncio.sleep(0)))
    await asyncio.sleep(0.01)

    t_cancel.cancel()
    with pytest.raises(asyncio.CancelledError):
        await t_cancel

    gate.set()
    await asyncio.gather(t1, t_after)
    assert lane.active == 0
    assert lane.waiting == 0


def test_lesson_lanes_snapshot_structure() -> None:
    lanes = LessonLanes(f13_min_interval_s=0.0, animation_concurrency=5)
    snap = lanes.snapshot()
    assert set(snap.keys()) == {"f13", "tts", "animation", "sandbox"}
    assert snap["tts"]["max_concurrency"] == 2
    assert snap["animation"]["max_concurrency"] == 5
    assert snap["sandbox"]["max_concurrency"] == 1


# ── 2. SVG Sanitization, Metadata & Animation Safety Screen ─────────────────────────────────────────────────
def test_svg_sanitization_strips_xss_vectors_and_preserves_parts() -> None:
    dirty = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" onload="alert(1)">'
        "<script>fetch('https://evil.test')</script>"
        "<foreignObject><body>bad</body></foreignObject>"
        '<a href="javascript:alert(2)"><g data-part="heart" onclick="hack()"></g></a>'
        '<g data-label="heart"><text data-role="label">Heart</text></g>'
        "</svg>"
    )
    clean = sanitize_svg(dirty)
    assert "<script" not in clean.lower()
    assert "foreignobject" not in clean.lower()
    assert "onload=" not in clean.lower()
    assert "onclick=" not in clean.lower()
    assert "javascript:" not in clean.lower()
    assert 'data-part="heart"' in clean
    assert 'data-label="heart"' in clean

    meta = extract_svg_metadata(clean)
    assert meta.view_box.width == 200.0
    assert meta.view_box.height == 100.0
    assert "heart" in meta.label_map


def test_screen_animation_code_blocks_forbidden_apis_and_allows_clean_code() -> None:
    safe_code = """
    // Comment mentioning window.fetch is ignored by stripper
    const label = "document";
    const heart = api.byName("heart");
    api.loop((t) => {
      const s = 1 + 0.05 * api.wave(t, 1.2);
      api.set(heart.length ? heart : api.root, { scale: s });
    });
    """
    assert screen_animation_code(safe_code) is None

    for bad in (
        "fetch('https://evil.example')",
        "window.parent.postMessage('x', '*')",
        "document.cookie",
        "eval('1+1')",
        "localStorage.getItem('k')",
        "while(true) {}",
    ):
        assert screen_animation_code(bad) is not None


def test_build_captions_from_timings_and_fallback() -> None:
    speech = SynthesizedSpeech(
        audio=FAKE_WAV,
        duration=2.0,
        voice_id="v1",
        format="wav",
        timings=(WordTiming("Four", 0.1, 0.4), WordTiming("chambers", 0.45, 0.95)),
    )
    caps = build_captions("Four chambers", speech, 2000)
    assert [(c.w, c.t, c.d) for c in caps] == [("Four", 100, 300), ("chambers", 450, 500)]

    fallback = build_captions("Blood pumps fast.", None, 3000)
    assert len(fallback) == 3
    assert [c.w for c in fallback] == ["Blood", "pumps", "fast."]
    assert all(c.t >= 0 for c in fallback)


# ── 3. Progressive Pipeline Tests (Stubbed Services) ────────────────────────────────────────────────────────
async def test_pipeline_segment_0_publishes_before_lesson_planner_and_batches_sandbox() -> None:
    skill_calls: list[str] = []
    f13_calls: list[str] = []
    planner_started = asyncio.Event()
    release_planner = asyncio.Event()
    seg0_ready_before_planner = False
    bridge = RecordingBridge()
    sandbox = FakeWarmSandbox(fail_once_idx=2)
    anim_attempts: dict[str, int] = {}

    async def fake_run_skill(name: str, payload: Any, **kwargs: Any) -> SkillRunResult:
        skill_calls.append(name)
        if name == "storyboard":
            return SkillRunResult(skill=name, version="1.0.0", data=_make_storyboard_data(), ms=15, model="gemini-4-hydrogen")
        if name == "narrator":
            return SkillRunResult(skill=name, version="1.0.0", data=_make_narrator_data(1), ms=12, model="gemini-4-hydrogen")
        if name == "lesson-planner":
            planner_started.set()
            await release_planner.wait()
            return SkillRunResult(skill=name, version="1.0.0", data=_make_planner_data(), ms=40, model="gemini-4-carbon")
        raise AssertionError(f"Unexpected skill {name}")

    async def fake_research(topic: str, concepts: Any, audience: str, **kwargs: Any) -> ResearchOutput:
        return ResearchOutput(
            facts=[{"text": "The left ventricle has the thickest myocardium.", "source_url": "https://med.example/heart"}],
            sources=[
                {"url": "https://med.example/heart", "title": "Heart Anatomy", "snippet": "Four chambers pump blood."},
                {"url": "https://bio.example/circulation", "title": "Circulation", "snippet": "Oxygenated blood enters aorta."},
            ],
            ms=20,
            credits=1.0,
        )

    async def fake_f13(req: str, *, labels: bool = False, language: str = "en") -> DrawResult:
        f13_calls.append(req)
        return DrawResult(
            request=req,
            svg=SAMPLE_HEART_SVG,
            kind="diagram",
            parts=[],
            labels=["Heart", "Left ventricle", "Aorta"],
            bytes=len(SAMPLE_HEART_SVG),
            ms=12,
        )

    async def fake_tts(text: str, *, audience: str = "teen") -> SynthesizedSpeech:
        return SynthesizedSpeech(
            audio=FAKE_WAV,
            duration=8.0,
            voice_id="test-voice",
            format="wav",
            timings=(WordTiming("Blood", 0.05, 0.35), WordTiming("pumps", 0.4, 0.8)),
        )

    async def fake_animate(*, wish: str, svg_meta: Any, previous: dict[str, str] | None = None) -> dict[str, Any]:
        anim_attempts[wish] = anim_attempts.get(wish, 0) + 1
        code = "api.loop((t) => { api.set(api.root, { scale: 1 + 0.03 * api.wave(t, 1.5) }); });"
        return {"code": code, "summary": f"Animates {wish}", "ms": 10}

    deps = PipelineDeps(
        run_skill_fn=fake_run_skill,
        research_fn=fake_research,
        f13_draw_fn=fake_f13,
        tts_fn=fake_tts,
        animate_fn=fake_animate,
        sandbox=sandbox,
        supabase=bridge,
        lanes=LessonLanes(f13_min_interval_s=0.0),
        animate_early_diagrams=True,
    )

    req = LessonCreateRequest(prompt="How does the heart pump blood?", audience="teen", style="cutout")
    lesson_id = "lesson-test-1"
    job_id = "job-test-1"

    task = asyncio.create_task(
        run_build_lesson(
            lesson_id,
            job_id,
            req,
            owner_id="user-1",
            settings=Settings(_env_file=()),
            deps=deps,
        )
    )

    # Wait until BOTH Segment 0 and Segment 1 (>= 15 s playable!) publish while lesson-planner is still blocked!
    await asyncio.wait_for(
        asyncio.gather(bridge.seg0_ready_event.wait(), bridge.seg1_ready_event.wait()),
        timeout=5.0,
    )
    seg0_ready_before_planner = not release_planner.is_set()
    assert seg0_ready_before_planner, "Segment 0 MUST publish before lesson-planner finishes!"
    early_rec = LESSON_STORE.get(lesson_id)
    assert early_rec is not None
    assert sum(s.duration_ms for s in early_rec.lesson.segments) >= 15_000, "Segments 0+1 must reach >= 15 s before planner!"
    assert "content-analyst" not in skill_calls, "Text-only topics must skip content-analyst!"

    # Ensure planner actually started before we release it (planner only feeds segments 2+).
    await asyncio.wait_for(planner_started.wait(), timeout=2.0)
    release_planner.set()
    lesson = await task

    assert lesson.status == "ready"
    assert len(lesson.scenes) == 6
    assert len(lesson.segments) == 7
    assert [s.idx for s in lesson.segments] == list(range(len(lesson.segments)))
    # Segment 1 & Segment 2 share Scene 1 -> F13 must only be called ONCE per distinct scene (6 total, not 7!)
    assert len(f13_calls) == len(lesson.scenes)
    # Sources saved to lesson_sources and returned on Lesson
    assert len(bridge.saved_sources) == 2
    assert len(lesson.sources) == 2
    # Warm sandbox started at job start; Block 2 (idx=1, full) verified before publish,
    # Blocks 1 & 3 (idx=0, 2, fast) hot-swapped in background (piggybacking on full batches when ready),
    # and idx=2 retried once after injected error.
    assert sandbox.acquired == [lesson_id]
    assert any(1 in b for b in sandbox.batches)
    assert any(0 in b for b in sandbox.batches)
    assert sum(1 for b in sandbox.batches if 2 in b) == 2  # initial check + 1 fix loop re-check after injected error!

    # Block 1 (idx=0, fast) published first with pending draw-on, then hot-swapped to verified animation;
    # Block 2 (idx=1, full) verified in sandbox BEFORE publishing so its first segment.ready is already verified!
    seg0_events = [e for e in bridge.emitted_events if e.get("type") == "segment.ready" and e.get("idx") == 0]
    seg1_events = [e for e in bridge.emitted_events if e.get("type") == "segment.ready" and e.get("idx") == 1]
    seg2_events = [e for e in bridge.emitted_events if e.get("type") == "segment.ready" and e.get("idx") == 2]
    assert len(seg0_events) >= 2
    assert seg0_events[0]["manifest"]["animation"]["status"] == "pending"
    assert seg0_events[0]["manifest"].get("animation_code") is None
    assert seg0_events[-1]["manifest"]["animation"]["status"] == "verified"
    assert seg0_events[-1]["manifest"].get("animation_code")
    assert len(seg1_events) == 1
    assert seg1_events[0]["manifest"]["animation"]["status"] == "verified"
    assert seg1_events[0]["manifest"].get("animation_code")
    assert len(seg2_events) >= 2
    assert seg2_events[0]["manifest"]["animation"]["status"] == "pending"
    assert seg2_events[-1]["manifest"]["animation"]["status"] == "verified"

    for idx_v in (0, 1, 2):
        prov = lesson.segments[idx_v].animation
        assert prov is not None and not isinstance(prov, str)
        assert prov.status == "verified"
        assert lesson.segments[idx_v].animation_code
    assert lesson.segments[3].animation is not None and not isinstance(lesson.segments[3].animation, str)
    assert lesson.segments[3].animation.status == "fallback"
    assert lesson.segments[3].animation_code is None

    # Checkpoints saved on server, answer key NOT exposed on Lesson model
    assert len(lesson.checkpoints) == 1
    assert "answer" not in lesson.checkpoints[0].model_dump()
    assert bridge.saved_checkpoints[0]["answer"] == "Left ventricle"

    # Per-stage timings saved on the store record (including per-block mode, provenance & timings)
    rec = LESSON_STORE.get(lesson_id)
    assert rec is not None
    assert rec.timings["content_analyst_skipped"] is True
    assert len(rec.timings["block_timings"]) == len(lesson.segments)
    assert [bt["mode"] for bt in rec.timings["block_timings"][:5]] == ["fast", "full", "fast", "full", "full"]
    for key in ("storyboard_ms", "research_ms", "lesson_planner_ms", "first_segment_ready_ms", "playable_15s_ms", "sandbox_warm_ms", "total_ms", "lanes", "block_timings"):
        assert key in rec.timings

    # Event stream ordering
    event_types = [e["type"] for e in bridge.emitted_events]
    assert "story.ready" in event_types
    assert "segment.building" in event_types
    assert "segment.ready" in event_types
    assert "scene.ready" in event_types
    assert event_types[-1] == "lesson.ready"


async def test_pipeline_runs_content_analyst_for_uploads_and_planner_falls_back_to_hydrogen() -> None:
    skill_calls: list[tuple[str, str | None]] = []
    bridge = RecordingBridge()
    sandbox = FakeWarmSandbox()

    async def fake_run_skill(name: str, payload: Any, **kwargs: Any) -> SkillRunResult:
        model_override = kwargs.get("model")
        skill_calls.append((name, model_override))
        if name == "content-analyst":
            assert "uploads" in payload and len(payload["uploads"]) == 1
            return SkillRunResult(
                skill=name,
                version="1.0.0",
                data={
                    "topic": "Leaf Photosynthesis",
                    "summary": "Plants convert sunlight into sugar.",
                    "level": "kid",
                    "visual_descriptions": ["cross-section of a green leaf"],
                    "concepts": [
                        {
                            "slug": "chloroplast",
                            "title": "Chloroplast",
                            "core_idea": "Captures sunlight.",
                            "visual_subject": "a chloroplast, labelled",
                            "scale": "5 µm",
                        }
                    ],
                    "facts": [{"concept_slug": "chloroplast", "fact": "Chlorophyll absorbs light."}],
                    "misconceptions": [
                        {
                            "concept_slug": "chloroplast",
                            "misconception": "Plants eat soil.",
                            "correction": "Plants make sugar from air, water, and light.",
                        }
                    ],
                },
                ms=25,
                model="gemini-4-carbon",
            )
        if name == "storyboard":
            return SkillRunResult(skill=name, version="1.0.0", data=_make_storyboard_data(), ms=10, model="gemini-4-hydrogen")
        if name == "narrator":
            return SkillRunResult(skill=name, version="1.0.0", data=_make_narrator_data(1), ms=8, model="gemini-4-hydrogen")
        if name == "lesson-planner":
            if model_override is None:
                # Simulate Carbon timing out so Hydrogen fallback triggers!
                await asyncio.sleep(0.25)
            leaf_plan = {
                "title": "Leaf Photosynthesis",
                "audience": "kid",
                "language": "en",
                "complexity": "low",
                "outro": "Chlorophyll inside chloroplasts turns sunlight into sugar for the plant.",
                "scenes": [
                    {
                        "idx": i,
                        "title": title,
                        "f13_request": f"{req_txt}, labelled",
                        "f13_kind": "diagram",
                        "f13_labels": False,
                        "scale": "leaf",
                        "dive_into": "" if i == 4 else "chloroplast",
                        "transition": "fade" if i == 4 else "step_reveal",
                        "parts": [
                            {"part_key": "chloroplast", "name": "Chloroplast", "note": "Chlorophyll absorbs sunlight to make sugar."},
                            {"part_key": "stomata", "name": "Stomata", "note": "Leaf pores let carbon dioxide in and oxygen out."},
                        ],
                    }
                    for i, (title, req_txt) in enumerate(
                        [
                            ("Overview: Leaf Photosynthesis", "photosynthesis in a green leaf"),
                            ("Core Parts: Stomata and Veins", "cross-section of a plant leaf"),
                            ("How Chloroplasts Capture Sunlight", "a chloroplast"),
                            ("Turning Water and Air Into Sugar", "chloroplast making glucose sugar"),
                            ("Recap: Plants Make Their Own Food", "green plant with sunlight and oxygen"),
                        ]
                    )
                ],
                "segments": [
                    {
                        "id": f"seg-{i}",
                        "idx": i,
                        "scene": i,
                        "start_ms": i * 7000,
                        "duration_ms": 7000,
                        "narration": f"In chapter {i + 1} of Leaf Photosynthesis, chlorophyll in chloroplasts uses sunlight to make sugar.",
                        "animation_wish": "pulse chloroplast gently in sunlight",
                        "camera": {"hold": "full", "push_to": "part:chloroplast", "dive_at_end": False, "zoom": 1.2, "transition": "fade" if i == 4 else "step_reveal"},
                        "highlights": [{"part": "chloroplast", "at": 1200, "duration_ms": 1400}],
                    }
                    for i in range(5)
                ],
                "checkpoints": [],
            }
            return SkillRunResult(skill=name, version="1.0.0", data=leaf_plan, ms=12, model="gemini-4-hydrogen")
        raise AssertionError(f"Unexpected skill {name}")

    async def fake_upload_loader(upload_ids: Any, include_audio: bool) -> list[dict[str, Any]]:
        return [{"id": upload_ids[0], "kind": "image", "mime_type": "image/png", "bytes": b"\x89PNG\r\n\x1a\n"}]

    async def fake_research(*args: Any, **kwargs: Any) -> ResearchOutput:
        return ResearchOutput(facts=[], sources=[], ms=5)

    async def fake_f13(req: str, *, labels: bool = False, language: str = "en") -> DrawResult:
        return DrawResult(
            request=req,
            svg=SAMPLE_DRAWING_SVG,
            kind="drawing",
            parts=[Part(0, "body"), Part(1, "wheel"), Part(2, "wheel")],
            labels=["body", "wheel"],
            bytes=len(SAMPLE_DRAWING_SVG),
            ms=8,
        )

    async def fake_tts(text: str, *, audience: str = "kid") -> SynthesizedSpeech:
        return SynthesizedSpeech(audio=FAKE_WAV, duration=6.5, voice_id="v", format="wav")

    async def fake_animate(*, wish: str, svg_meta: Any, previous: Any = None) -> dict[str, Any]:
        return {"code": "api.loop((t) => api.set(api.root, { y: api.wave(t, 2) * 5 }));", "summary": "Bob", "ms": 5}

    deps = PipelineDeps(
        run_skill_fn=fake_run_skill,
        research_fn=fake_research,
        f13_draw_fn=fake_f13,
        tts_fn=fake_tts,
        animate_fn=fake_animate,
        sandbox=sandbox,
        supabase=bridge,
        upload_loader_fn=fake_upload_loader,
        lanes=LessonLanes(f13_min_interval_s=0.0),
        planner_carbon_timeout_s=0.05,  # triggers fast fallback to Hydrogen!
    )

    req = LessonCreateRequest(prompt="Explain my leaf notes", upload_ids=["upload-1"], audience="kid")
    lesson = await run_build_lesson(
        "lesson-upload-1",
        "job-upload-1",
        req,
        owner_id="user-1",
        settings=Settings(_env_file=()),
        deps=deps,
    )

    assert lesson.status == "ready"
    assert skill_calls[0] == ("content-analyst", None)
    assert ("lesson-planner", None) in skill_calls
    assert ("lesson-planner", "gemini-4-hydrogen") in skill_calls
    rec = LESSON_STORE.get("lesson-upload-1")
    assert rec is not None
    assert rec.timings.get("lesson_planner_fallback") is True
    assert "content_analyst_skipped" not in rec.timings


# ── 4. HTTP Router Tests (`POST /v1/lessons`, `GET /v1/lessons/{id}`, Auth, Rate Limit) ─────────────────────
def _make_fast_deps() -> tuple[PipelineDeps, RecordingBridge]:
    bridge = RecordingBridge()
    sandbox = FakeWarmSandbox(acquire_delay_s=0.0)

    async def fake_run_skill(name: str, payload: Any, **kwargs: Any) -> SkillRunResult:
        if name == "storyboard":
            return SkillRunResult(skill=name, version="1.0.0", data=_make_storyboard_data(), ms=5, model="gemini-4-hydrogen")
        if name == "narrator":
            return SkillRunResult(skill=name, version="1.0.0", data=_make_narrator_data(1), ms=5, model="gemini-4-hydrogen")
        if name == "lesson-planner":
            return SkillRunResult(skill=name, version="1.0.0", data=_make_planner_data(), ms=10, model="gemini-4-carbon")
        raise AssertionError(name)

    async def fake_research(*args: Any, **kwargs: Any) -> ResearchOutput:
        return ResearchOutput(
            facts=[{"text": "Heart has 4 chambers.", "source_url": "https://med.example/heart"}],
            sources=[{"url": "https://med.example/heart", "title": "Heart Guide", "snippet": "Anatomy"}],
            ms=5,
        )

    async def fake_f13(req: str, *, labels: bool = False, language: str = "en") -> DrawResult:
        return DrawResult(request=req, svg=SAMPLE_HEART_SVG, kind="diagram", labels=["Heart", "Left ventricle", "Aorta"], bytes=len(SAMPLE_HEART_SVG), ms=5)

    async def fake_tts(text: str, *, audience: str = "teen") -> SynthesizedSpeech:
        return SynthesizedSpeech(audio=FAKE_WAV, duration=6.0, voice_id="v", format="wav")

    async def fake_animate(*, wish: str, svg_meta: Any, previous: Any = None) -> dict[str, Any]:
        return {"code": "api.loop((t) => api.set(api.root, { scale: 1 }));", "summary": "Pulse", "ms": 5}

    return (
        PipelineDeps(
            run_skill_fn=fake_run_skill,
            research_fn=fake_research,
            f13_draw_fn=fake_f13,
            tts_fn=fake_tts,
            animate_fn=fake_animate,
            sandbox=sandbox,
            supabase=bridge,
            lanes=LessonLanes(f13_min_interval_s=0.0),
        ),
        bridge,
    )


async def test_scheduler_mode_order_and_streaming_without_early_lane_stall() -> None:
    """Issue #167: 1 fast, 2 full, 3 fast, 4+ full in parallel; first-2 lane never blocks blocks 3+,
    and full blocks stream out individually without waiting for a wave-of-4 batch."""
    assert [block_build_mode(i) for i in range(7)] == [
        "fast",
        "full",
        "fast",
        "full",
        "full",
        "full",
        "full",
    ]

    seg1_sandbox_entered = asyncio.Event()
    release_seg1_sandbox = asyncio.Event()
    seg2_ready_event = asyncio.Event()
    seg4_ready_event = asyncio.Event()
    release_seg5_f13 = asyncio.Event()
    seg3_building_started = asyncio.Event()

    class _TrackingBridge(RecordingBridge):
        async def emit(self, lesson_id: str, event: Any) -> None:
            await super().emit(lesson_id, event)
            ev = self.emitted_events[-1]
            if ev.get("type") == "segment.building" and ev.get("idx") == 3:
                seg3_building_started.set()
            if ev.get("type") == "segment.ready" and ev.get("idx") == 2:
                seg2_ready_event.set()
            if ev.get("type") == "segment.ready" and ev.get("idx") == 4:
                seg4_ready_event.set()

    class _GatedSandbox(WarmSandboxAdapter):
        def __init__(self) -> None:
            super().__init__()
            self.batches: list[list[int]] = []

        async def acquire(self, lesson_id: str, settings: Settings) -> dict[str, Any]:
            _ = (lesson_id, settings)
            return {"status": "ready", "backend": "gated-sandbox", "ms": 5}

        async def verify_batch(
            self, lesson_id: str, items: list[BatchAnimItem], settings: Settings
        ) -> dict[int, SandboxCheckResult]:
            _ = (lesson_id, settings)
            idxs = [it.idx for it in items]
            self.batches.append(idxs)
            if 1 in idxs:
                seg1_sandbox_entered.set()
                await release_seg1_sandbox.wait()
            return {
                it.idx: SandboxCheckResult(ok=True, error=None, verified_remotely=True, ms=10)
                for it in items
            }

    bridge = _TrackingBridge()
    sandbox = _GatedSandbox()

    async def fake_run_skill(name: str, payload: Any, **kwargs: Any) -> SkillRunResult:
        _ = (payload, kwargs)
        if name == "storyboard":
            return SkillRunResult(skill=name, version="1.0.0", data=_make_storyboard_data(), ms=5, model="gemini-4-hydrogen")
        if name == "narrator":
            return SkillRunResult(skill=name, version="1.0.0", data=_make_narrator_data(1), ms=5, model="gemini-4-hydrogen")
        if name == "lesson-planner":
            return SkillRunResult(skill=name, version="1.0.0", data=_make_planner_data(), ms=10, model="gemini-4-carbon")
        raise AssertionError(f"Unexpected skill {name}")

    async def fake_research(*args: Any, **kwargs: Any) -> ResearchOutput:
        _ = (args, kwargs)
        return ResearchOutput(facts=[], sources=[], ms=5, credits=0.0)

    seen_f13_count = 0

    async def fake_f13(req: str, *, labels: bool = False, language: str = "en") -> DrawResult:
        nonlocal seen_f13_count
        _ = (labels, language)
        seen_f13_count += 1
        # Hold the last scene's F13 to prove earlier full blocks stream out without waiting for a wave of 4!
        if seen_f13_count >= 6:
            await release_seg5_f13.wait()
        return DrawResult(
            request=req,
            svg=SAMPLE_HEART_SVG,
            kind="diagram",
            parts=[],
            labels=["Heart", "Left ventricle", "Aorta"],
            bytes=len(SAMPLE_HEART_SVG),
            ms=8,
        )

    async def fake_tts(text: str, *, audience: str = "teen") -> SynthesizedSpeech:
        _ = (text, audience)
        return SynthesizedSpeech(
            audio=FAKE_WAV,
            duration=8.0,
            voice_id="test-voice",
            format="wav",
            timings=(WordTiming("Heart", 0.05, 0.35),),
        )

    async def fake_animate(*, wish: str, svg_meta: Any, previous: dict[str, str] | None = None) -> dict[str, Any]:
        _ = (svg_meta, previous)
        return {
            "code": "api.loop((t) => { api.set(api.root, { scale: 1 + 0.02 * api.wave(t, 1.5) }); });",
            "summary": wish[:80],
            "ms": 5,
        }

    deps = PipelineDeps(
        run_skill_fn=fake_run_skill,
        research_fn=fake_research,
        f13_draw_fn=fake_f13,
        tts_fn=fake_tts,
        animate_fn=fake_animate,
        sandbox=sandbox,
        supabase=bridge,
        lanes=LessonLanes(f13_min_interval_s=0.0),
        animate_early_diagrams=True,
    )

    lesson_id = "lesson-pacing-167"
    build_task = asyncio.create_task(
        run_build_lesson(
            lesson_id,
            "job-pacing-167",
            LessonCreateRequest(prompt="How does the heart pump blood?", audience="teen", style="cutout"),
            owner_id="user-167",
            settings=Settings(_env_file=()),
            deps=deps,
        )
    )

    # 1. Block 1 (idx=0, fast) publishes AND Block 2 (idx=1, full) enters sandbox verification.
    await asyncio.wait_for(
        asyncio.gather(bridge.seg0_ready_event.wait(), seg1_sandbox_entered.wait()),
        timeout=5.0,
    )
    assert not bridge.seg1_ready_event.is_set(), "Block 2 (full) must wait for sandbox verification before publishing!"

    # 2. While Block 2 (idx=1, full) is STILL blocked in sandbox, Block 3 (idx=2, fast) MUST start AND publish,
    #    and Block 4 (idx=3, full) MUST ALREADY START building!
    await asyncio.wait_for(
        asyncio.gather(seg2_ready_event.wait(), seg3_building_started.wait()),
        timeout=5.0,
    )
    assert not bridge.seg1_ready_event.is_set(), "Block 3 (fast) & Block 4+ must NOT be blocked by Block 2!"

    # 3. Release Block 2 sandbox -> Block 2 publishes and Block 5 (idx=4, full) streams out while scene 6 F13 is held.
    release_seg1_sandbox.set()
    await asyncio.wait_for(bridge.seg1_ready_event.wait(), timeout=5.0)
    await asyncio.wait_for(seg4_ready_event.wait(), timeout=5.0)

    # 4. Release the slow F13 so the lesson completes cleanly.
    release_seg5_f13.set()
    lesson = await asyncio.wait_for(build_task, timeout=10.0)
    assert lesson.status == "ready"
    assert len(lesson.segments) >= 6

    # 5. Verify GET /v1/lessons/{id}/build exposes per-block `mode` + `ready_at` + `build_ms`
    application = create_app(settings_override=Settings(_env_file=()))
    import httpx

    transport = httpx.ASGITransport(app=application)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as ac:
        res = await ac.get(f"/v1/lessons/{lesson_id}/build")
        assert res.status_code == 200
        payload = res.json()
        assert len(payload["blocks"]) == len(lesson.segments)
        assert [b["mode"] for b in payload["blocks"][:6]] == [
            "fast",
            "full",
            "fast",
            "full",
            "full",
            "full",
        ]
        for b in payload["blocks"]:
            assert b["status"] == "ready"
            assert isinstance(b["ready_at"], int) and b["ready_at"] > 0
            assert isinstance(b["build_ms"], int) and b["build_ms"] >= 0


async def test_http_create_and_get_lesson_with_topic_alias_and_assets() -> None:
    deps, _bridge = _make_fast_deps()
    application = create_app(settings_override=Settings(_env_file=()))
    application.dependency_overrides[get_pipeline_deps] = lambda: deps

    import httpx

    transport = httpx.ASGITransport(app=application)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as ac:
        res = await ac.post(
            "/v1/lessons",
            json={"topic": "How does the heart pump blood?", "audience": "teen", "style": "cutout"},
        )
        assert res.status_code == 202
        created = res.json()
        assert created["status"] == "queued"
        lesson_id = created["lesson_id"]
        job_id = created["job_id"]

        job = get_job(job_id)
        assert job is not None
        await job.wait()
        assert job.status == "completed"
        assert "total_ms" in job.timings

        get_res = await ac.get(f"/v1/lessons/{lesson_id}")
        assert get_res.status_code == 200
        lesson = Lesson.model_validate(get_res.json())
        assert lesson.id == lesson_id
        assert lesson.status == "ready"
        assert len(lesson.segments) >= 7
        assert len(lesson.scenes) >= 6
        assert len(lesson.sources) == 1
        assert len(lesson.checkpoints) == 1

        # Build timing endpoint exposes started_at, planned_total, job_active, and per-block ready_at!
        build_res = await ac.get(f"/v1/lessons/{lesson_id}/build")
        assert build_res.status_code == 200
        build_info = build_res.json()
        assert build_info["lesson_id"] == lesson_id
        assert build_info["status"] == "ready"
        assert build_info["job_active"] is False
        assert isinstance(build_info["started_at"], int) and build_info["started_at"] > 0
        assert build_info["planned_total"] == len(lesson.segments)
        assert len(build_info["planned_chapters"]) == len(lesson.scenes)
        assert len(build_info["blocks"]) == len(lesson.segments)
        for blk_pos, blk_item in enumerate(build_info["blocks"]):
            assert blk_item["idx"] == blk_pos
            assert blk_item["status"] == "ready"
            assert blk_item["mode"] == block_build_mode(blk_pos)
            assert isinstance(blk_item["started_at"], int) and blk_item["started_at"] > 0
            assert isinstance(blk_item["ready_at"], int) and blk_item["ready_at"] >= blk_item["started_at"]
            assert isinstance(blk_item["duration_ms"], int) and blk_item["duration_ms"] > 0
            assert isinstance(blk_item["build_ms"], int) and blk_item["build_ms"] >= 0

        # Assets returned on manifests are browser-loadable!
        svg_res = await ac.get(lesson.segments[0].svg)
        assert svg_res.status_code == 200
        assert "image/svg+xml" in svg_res.headers["content-type"]
        assert svg_res.headers["x-content-type-options"] == "nosniff"

        wav_res = await ac.get(lesson.segments[0].audio)
        assert wav_res.status_code == 200
        assert "audio/wav" in wav_res.headers["content-type"]


def test_http_get_unknown_lesson_returns_404_error_envelope() -> None:
    application = create_app(settings_override=Settings(_env_file=()))
    with TestClient(application) as tc:
        res = tc.get("/v1/lessons/does-not-exist")
    assert res.status_code == 404
    body = res.json()
    assert body["error"]["code"] == "not_found"
    assert body["request_id"]


def test_http_post_lessons_rate_limited_and_validates_payload() -> None:
    deps, _ = _make_fast_deps()
    application = create_app(settings_override=Settings(_env_file=()))
    application.dependency_overrides[get_pipeline_deps] = lambda: deps

    with TestClient(application) as tc:
        # Validation errors -> 422
        bad = tc.post("/v1/lessons", json={"prompt": "   "})
        assert bad.status_code == 422
        assert bad.json()["error"]["code"] == "validation_error"

        extra = tc.post("/v1/lessons", json={"prompt": "Heart", "unknown_field": 1})
        assert extra.status_code == 422

        # Rate limit enforcement after burst
        reset_rate_limits()
        for _ in range(LESSONS_CREATE_BURST):
            ok = tc.post("/v1/lessons", json={"prompt": "How does the heart pump blood?"})
            assert ok.status_code == 202

        limited = tc.post("/v1/lessons", json={"prompt": "How does the heart pump blood?"})
        assert limited.status_code == 429
        assert limited.json()["error"]["code"] == "rate_limited"
        assert "retry-after" in {k.lower() for k in limited.headers}


def test_http_private_lesson_enforces_owner_access_when_jwt_enabled() -> None:
    secret = "test-jwt-secret-for-lesson-ownership-checks"
    cfg = Settings(_env_file=(), SUPABASE_JWT_SECRET=secret)
    deps, _ = _make_fast_deps()
    application = create_app(settings_override=cfg)
    application.dependency_overrides[get_pipeline_deps] = lambda: deps

    def _tok(sub: str) -> str:
        return jwt.encode(
            {"sub": sub, "aud": "authenticated", "exp": datetime.now(UTC) + timedelta(minutes=10)},
            secret,
            algorithm="HS256",
        )

    with TestClient(application) as tc:
        res = tc.post(
            "/v1/lessons",
            json={"prompt": "Heart"},
            headers={"Authorization": f"Bearer {_tok('owner-user')}"},
        )
        assert res.status_code == 202
        lesson_id = res.json()["lesson_id"]

        # Owner can read
        own_res = tc.get(
            f"/v1/lessons/{lesson_id}",
            headers={"Authorization": f"Bearer {_tok('owner-user')}"},
        )
        assert own_res.status_code == 200

        # Another user cannot read private lesson
        other_res = tc.get(
            f"/v1/lessons/{lesson_id}",
            headers={"Authorization": f"Bearer {_tok('other-user')}"},
        )
        assert other_res.status_code == 403
        assert other_res.json()["error"]["code"] == "forbidden"


    # ── Real `app.services.supabase` integration test (repositories + Storage signed URLs + emit) ─────────────
async def test_pipeline_uses_real_supabase_repositories_storage_and_emit() -> None:
    """Verify `build_lesson` writes to `app.services.supabase` repos, signs Storage URLs, and emits via `sb.emit`."""

    class _FakeResp:
        def __init__(self, data: Any) -> None:
            self.data = data

    class _FakeTable:
        def __init__(self, name: str, store: dict[str, list[dict[str, Any]]]) -> None:
            self._name = name
            self._store = store
            self._op = "select"
            self._payload: Any = None
            self._filters: list[tuple[str, Any]] = []

        def select(self, *_args: Any) -> "_FakeTable":
            self._op = "select"
            return self

        def insert(self, payload: Any) -> "_FakeTable":
            self._op = "insert"
            self._payload = payload
            return self

        def upsert(self, payload: Any, **_kwargs: Any) -> "_FakeTable":
            self._op = "upsert"
            self._payload = payload
            return self

        def update(self, payload: Any) -> "_FakeTable":
            self._op = "update"
            self._payload = payload
            return self

        def eq(self, col: str, val: Any) -> "_FakeTable":
            self._filters.append((col, val))
            return self

        def in_(self, col: str, vals: Any) -> "_FakeTable":
            self._filters.append((col, set(vals)))
            return self

        def is_(self, *_args: Any) -> "_FakeTable":
            return self

        def order(self, *_args: Any, **_kwargs: Any) -> "_FakeTable":
            return self

        def limit(self, *_args: Any) -> "_FakeTable":
            return self

        async def execute(self) -> _FakeResp:
            rows = self._store.setdefault(self._name, [])
            if self._op in ("insert", "upsert"):
                items = self._payload if isinstance(self._payload, list) else [self._payload]
                saved = []
                for it in items:
                    row = dict(it)
                    row.setdefault("id", f"{self._name}-{len(rows) + 1}")
                    rows.append(row)
                    saved.append(row)
                return _FakeResp(saved)
            if self._op == "update":
                matched = []
                for r in rows:
                    if all(r.get(k) == v for k, v in self._filters):
                        r.update(self._payload)
                        matched.append(r)
                return _FakeResp(matched)
            out = [
                r
                for r in rows
                if all(
                    (r.get(k) in v if isinstance(v, set) else r.get(k) == v)
                    for k, v in self._filters
                )
            ]
            return _FakeResp(out)

    class _FakeBucket:
        def __init__(self, uploads: dict[str, bytes]) -> None:
            self._uploads = uploads

        async def upload(self, path: str, data: bytes, file_options: Any = None) -> dict[str, Any]:
            self._uploads[path] = data
            return {"path": path}

        async def create_signed_url(self, path: str, expires_in: int) -> dict[str, Any]:
            return {"signedUrl": f"https://signed.example/assets/{path}?exp={expires_in}"}

        async def create_signed_urls(self, paths: list[str], expires_in: int) -> list[dict[str, Any]]:
            return [{"path": p, "signedUrl": f"https://signed.example/assets/{p}?exp={expires_in}"} for p in paths]

    class _FakeStorage:
        def __init__(self) -> None:
            self.uploads: dict[str, bytes] = {}

        def from_(self, _bucket: str) -> _FakeBucket:
            return _FakeBucket(self.uploads)

    class _FakeAuthAdmin:
        async def create_user(self, _attrs: Any) -> None:
            return None

    class _FakeAuth:
        admin = _FakeAuthAdmin()

    class _FakeSupaClient:
        def __init__(self) -> None:
            self.tables: dict[str, list[dict[str, Any]]] = {"profiles": [{"id": "user-sb-1", "audience": "teen"}]}
            self.storage = _FakeStorage()
            self.auth = _FakeAuth()

        def table(self, name: str) -> _FakeTable:
            return _FakeTable(name, self.tables)

    fake_supa = _FakeSupaClient()
    cfg = Settings(_env_file=(), SUPABASE_URL="", SUPABASE_SERVICE_ROLE_KEY="")
    bridge = SupabaseBridge(cfg, client=fake_supa)
    base_deps, _ = _make_fast_deps()
    base_deps.supabase = bridge

    req = LessonCreateRequest(prompt="How does the heart pump blood?", audience="teen", style="cutout")
    with capture_emitted_events() as emitted:
        lesson = await run_build_lesson(
            "lesson-sb-1",
            "job-sb-1",
            req,
            owner_id="user-sb-1",
            settings=cfg,
            deps=base_deps,
        )

    assert lesson.status == "ready"
    # Verify real `services/supabase` repositories persisted rows
    assert len(fake_supa.tables["lessons"]) == 1
    assert fake_supa.tables["lessons"][0]["status"] == "ready"
    assert len(fake_supa.tables["jobs"]) == 1
    assert fake_supa.tables["jobs"][0]["status"] == "ready"
    assert "total_ms" in fake_supa.tables["jobs"][0]["timings"]
    assert len(fake_supa.tables["lesson_sources"]) == 1
    assert len(fake_supa.tables["scenes"]) >= 3
    assert len(fake_supa.tables["segments"]) >= 4
    assert len(fake_supa.tables["quizzes"]) == 1

    # Verify real `services/supabase` Storage uploaded + signed browser URLs
    assert any(k.endswith("scenes/0.svg") for k in fake_supa.storage.uploads)
    assert any(k.endswith("audio/seg-0.wav") for k in fake_supa.storage.uploads)
    assert lesson.segments[0].svg.startswith("https://signed.example/assets/lessons/lesson-sb-1/scenes/0.svg")
    assert lesson.segments[0].audio is not None
    assert lesson.segments[0].audio.startswith("https://signed.example/assets/lessons/lesson-sb-1/audio/seg-0.wav")

    # Verify real `services/supabase.emit` emitted validated Realtime events on `lesson:{id}`
    assert emitted
    assert all(topic == "lesson:lesson-sb-1" for topic, _ in emitted)
    emitted_types = [payload["type"] for _, payload in emitted]
    assert "story.ready" in emitted_types
    assert "segment.ready" in emitted_types
    assert emitted_types[-1] == "lesson.ready"

    # Verify `fetch_lesson_from_db` uses `sb.lessons.get_lesson(..., sign_urls=True)`
    loaded = await bridge.fetch_lesson_from_db("lesson-sb-1")
    assert loaded is not None
    loaded_lesson, loaded_owner = loaded
    assert loaded_owner == "user-sb-1"
    assert loaded_lesson.id == "lesson-sb-1"
    assert loaded_lesson.segments[0].svg.startswith("https://signed.example/assets/")
    rec = LESSON_STORE.get("lesson-sb-1")
    assert rec is not None
    assert rec.timings["persistence"] == "ok"


async def test_supabase_write_through_failure_logged_and_reported_on_job(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Failing Supabase write-throughs must log at WARNING and mark `persistence: degraded` on the job (never silent)."""
    import logging

    class _FailingTable:
        def __init__(self, table_name: str) -> None:
            self._table = table_name

        def select(self, *_args: Any) -> "_FailingTable":
            return self

        def insert(self, *_args: Any) -> "_FailingTable":
            return self

        def upsert(self, *_args: Any, **_kwargs: Any) -> "_FailingTable":
            return self

        def update(self, *_args: Any) -> "_FailingTable":
            return self

        def eq(self, *_args: Any) -> "_FailingTable":
            return self

        def limit(self, *_args: Any) -> "_FailingTable":
            return self

        async def execute(self) -> Any:
            if self._table == "profiles":
                class _Empty:
                    data: list[Any] = []
                return _Empty()
            raise RuntimeError(
                '23503: insert or update on table "lessons" violates foreign key constraint "lessons_owner_id_fkey"'
            )

    class _FailingBucket:
        async def upload(self, *_args: Any, **_kwargs: Any) -> Any:
            raise RuntimeError("Storage bucket upload failed (503)")

    class _FailingStorage:
        def from_(self, _bucket: str) -> _FailingBucket:
            return _FailingBucket()

    class _FailingAuthAdmin:
        async def create_user(self, *_args: Any) -> Any:
            raise RuntimeError("auth admin unavailable")

    class _FailingAuth:
        admin = _FailingAuthAdmin()

    class _FailingSupaClient:
        storage = _FailingStorage()
        auth = _FailingAuth()

        def table(self, name: str) -> _FailingTable:
            return _FailingTable(name)

    cfg = Settings(_env_file=(), SUPABASE_URL="", SUPABASE_SERVICE_ROLE_KEY="")
    bridge = SupabaseBridge(cfg, client=_FailingSupaClient())
    deps, _ = _make_fast_deps()
    deps.supabase = bridge

    application = create_app(settings_override=cfg)
    application.dependency_overrides[get_pipeline_deps] = lambda: deps

    import httpx

    transport = httpx.ASGITransport(app=application)
    with caplog.at_level(logging.WARNING, logger="app.jobs.build_lesson"):
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as ac:
            res = await ac.post("/v1/lessons", json={"topic": "How do bike gears work?"})
            assert res.status_code == 202
            lesson_id = res.json()["lesson_id"]
            job_id = res.json()["job_id"]

            job = get_job(job_id)
            assert job is not None
            await job.wait()

            # Job & store loudly report persistence degradation (never silently swallowed)
            assert job.timings["persistence"] == "degraded"
            assert "23503" in str(job.timings.get("persistence_error") or "") or "lessons" in str(
                job.timings.get("persistence_error") or ""
            )

            rec = LESSON_STORE.get(lesson_id)
            assert rec is not None
            assert rec.timings["persistence"] == "degraded"
            assert rec.timings["persistence_error"]
            assert any(f["op"] == "lessons.create" for f in rec.timings["persistence_failures"])

            # WARNING log was emitted
            warning_msgs = [r.getMessage() for r in caplog.records if r.levelno >= logging.WARNING]
            assert any("Supabase write-through degraded" in m for m in warning_msgs)

            # In-memory fallback still delivers a complete, playable lesson + assets for local dev
            get_res = await ac.get(f"/v1/lessons/{lesson_id}")
            assert get_res.status_code == 200
            lesson = Lesson.model_validate(get_res.json())
            assert lesson.status == "ready"
            assert len(lesson.segments) >= 6
            svg_res = await ac.get(lesson.segments[0].svg)
            assert svg_res.status_code == 200


# ── 5. Live End-to-End Acceptance Test ──────────────────────────────────────────────────────────────────────
def test_build_lesson_js_stripper_is_linear_on_50kb_adversarial_inputs() -> None:
    """Regression test for CodeQL py/redos on build_lesson: 50 KB unclosed quotes/escapes finish in < 100 ms."""
    import time as _time
    from app.jobs.build_lesson import _strip_js_comments_and_strings, screen_animation_code

    adversarial_payloads = [
        '"' + ("\\a" * 25_000),
        "'" + ("\\a" * 25_000),
        '"' + ("." * 50_000),
        "`" + ("\\`" * 25_000),
    ]
    for payload in adversarial_payloads:
        t0 = _time.perf_counter()
        stripped = _strip_js_comments_and_strings(payload)
        elapsed_ms = (_time.perf_counter() - t0) * 1000.0
        assert elapsed_ms < 100.0, f"50 KB adversarial strip took {elapsed_ms:.1f} ms"
        assert isinstance(stripped, str)

    near_cap = '"' + ("\\a" * 5_990)
    t1 = _time.perf_counter()
    assert screen_animation_code(near_cap) is None
    assert (_time.perf_counter() - t1) * 1000.0 < 100.0
    assert screen_animation_code('const bad = `${eval("1")}`;') is not None


def test_should_animate_segment_covers_diagrams_drawings_charts_and_maps() -> None:
    """Issue #106: every block (including early blocks 0-1, charts, and maps) animates when wished."""
    from app.jobs.build_lesson import _should_animate_segment

    meta = extract_svg_metadata(sanitize_svg(SAMPLE_HEART_SVG))
    for kind in ("diagram", "drawing", "chart", "map"):
        for seg_idx in (0, 1, 2, 9):
            assert _should_animate_segment(
                "pulse key parts smoothly", kind, meta, seg_idx=seg_idx, animate_early_diagrams=True
            ) is True
        assert _should_animate_segment("none", kind, meta, seg_idx=0) is False
        assert _should_animate_segment("static", kind, meta, seg_idx=2) is False
        assert _should_animate_segment("", kind, meta, seg_idx=2) is False


def test_build_camera_spec_content_aware_transitions_and_thin_target_guard() -> None:
    """Issue #106: never zoom_dive into charts, maps, final scenes, equations, or thin (<4%) lines."""
    from app.jobs.build_lesson import _build_camera_spec

    clean_heart = sanitize_svg(SAMPLE_HEART_SVG)
    meta = extract_svg_metadata(clean_heart)

    # Real spatial part with area (`heart` is 160x160 on 640x480 stage) -> preserves zoom_dive
    cam_area = _build_camera_spec(
        {"hold": "full", "push_to": "part:heart", "dive_at_end": True, "transition": "zoom_dive"},
        dive_part="heart",
        dive_at_end=True,
        f13_kind="diagram",
        svg_meta=meta,
    )
    assert cam_area.transition == "zoom_dive"
    assert cam_area.dive_at_end is True

    # Thin vertical line (`aorta` width is 4px < 4% of 640px = 25.6px) -> coerced to step_reveal!
    cam_thin = _build_camera_spec(
        {"hold": "full", "push_to": "part:aorta", "dive_at_end": True, "transition": "zoom_dive"},
        dive_part="aorta",
        dive_at_end=True,
        f13_kind="diagram",
        svg_meta=meta,
    )
    assert cam_thin.transition == "step_reveal"
    assert cam_thin.dive_at_end is False

    # Equation / axis / line slug -> coerced to step_reveal!
    cam_eq = _build_camera_spec(
        {"hold": "full", "push_to": "part:hypotenuse-equation", "dive_at_end": True, "transition": "zoom_dive"},
        dive_part="hypotenuse-equation",
        dive_at_end=True,
        f13_kind="diagram",
        svg_meta=meta,
    )
    assert cam_eq.transition == "step_reveal"
    assert cam_eq.dive_at_end is False

    # Chart & Map never use zoom_dive
    cam_chart = _build_camera_spec(
        {"transition": "zoom_dive"}, dive_part="bar-1", dive_at_end=True, f13_kind="chart", svg_meta=meta
    )
    assert cam_chart.transition == "step_reveal" and cam_chart.dive_at_end is False

    cam_map = _build_camera_spec(
        {"transition": "zoom_dive"}, dive_part="route-1", dive_at_end=True, f13_kind="map", svg_meta=meta
    )
    assert cam_map.transition == "pan" and cam_map.dive_at_end is False

    # Final scene never dives
    cam_final = _build_camera_spec(
        {"transition": "zoom_dive"}, dive_part="heart", dive_at_end=True, f13_kind="diagram", svg_meta=meta, is_final_scene=True
    )
    assert cam_final.transition == "fade" and cam_final.dive_at_end is False


def test_sanitize_and_prepare_svg_injects_components_for_diagrams_charts_and_maps() -> None:
    """Diagrams (`data-part`) and unlabelled chart/map `<g>` groups get `id="component-N"` for puppet animation."""
    from app.jobs.verify_animation import extract_svg_parts_and_viewbox, sanitize_and_prepare_svg

    chart_svg = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 320">
      <g>
        <g><rect x="60" y="140" width="50" height="120" fill="#3a86ff"/><text x="65" y="280">Solar</text></g>
        <g><rect x="160" y="90" width="50" height="170" fill="#ffbe0b"/><text x="165" y="280">Wind</text></g>
        <g><rect x="260" y="180" width="50" height="80" fill="#fb5607"/><text x="265" y="280">Hydro</text></g>
      </g>
    </svg>"""
    prepped_chart = sanitize_and_prepare_svg(chart_svg)
    assert 'id="component-1"' in prepped_chart
    assert "<!--Solar-->" in prepped_chart
    vb, parts = extract_svg_parts_and_viewbox(prepped_chart)
    assert vb.width == 500.0 and len(parts) == 3
    assert [p.name for p in parts] == ["Solar", "Wind", "Hydro"]

    prepped_diag = sanitize_and_prepare_svg(SAMPLE_HEART_SVG)
    assert 'id="component-1"' in prepped_diag
    _, diag_parts = extract_svg_parts_and_viewbox(prepped_diag)
    assert len(diag_parts) >= 3


def test_redos_10k_char_adversarial_timing_budget() -> None:
    """Self-check for ReDoS: all SVG/JS regexes and parsers finish in < 50 ms on 10,000+ char adversarial inputs."""
    import time as _time
    from app.jobs.verify_animation import (
        _parse_batch_item_verdicts,
        clean_model_js,
        extract_svg_parts_and_viewbox,
        sanitize_and_prepare_svg,
        screen_animation_code as verify_screen_code,
    )

    ten_k_spaces = " " * 10_500
    adv_svg = (
        f'<svg viewBox="0 0 640 480" {ten_k_spaces} onload="' + ("a" * 10_500) + '">'
        + "<script " + ("x" * 10_500) + ">" + ("y" * 10_500)
        + '<a href="javascript:' + ("z" * 10_500) + '">'
        + "<g data-part=\"heart\" " + (" " * 10_500) + "><!--" + ("c" * 10_500)
        + '<rect x="10" y="20" width="100" height="80"/></g></a></svg>'
    )
    t0 = _time.perf_counter()
    prepped = sanitize_and_prepare_svg(adv_svg)
    assert (_time.perf_counter() - t0) * 1000.0 < 50.0

    t1 = _time.perf_counter()
    vb, parts = extract_svg_parts_and_viewbox(prepped)
    assert (_time.perf_counter() - t1) * 1000.0 < 50.0
    assert vb.width == 640.0 and len(parts) == 1

    adv_js = "```javascript\nfunction   ( svg , parts , api ) {\n//" + ("x" * 10_500) + "\napi.loop((t)=>{api.set(api.root,{x:1});});\n}\n```"
    t2 = _time.perf_counter()
    cleaned_js = clean_model_js(adv_js)
    assert (_time.perf_counter() - t2) * 1000.0 < 50.0

    t3 = _time.perf_counter()
    assert verify_screen_code(cleaned_js) is None
    assert (_time.perf_counter() - t3) * 1000.0 < 50.0

    adv_stdout = "__WD_ANIM_0__:" + ("{" * 10_500) + "\n__WD_ANIM_1__:{\"ok\":true}\n"
    t4 = _time.perf_counter()
    verdicts = _parse_batch_item_verdicts(adv_stdout, 2, "fallback")
    assert (_time.perf_counter() - t4) * 1000.0 < 50.0
    assert verdicts == [(False, "fallback"), (True, None)]


def test_animation_provenance_startswith_shim_and_model_roundtrip() -> None:
    """`AnimationProvenance` validates on `SegmentManifest` and preserves `.startswith()` for `demo.py`."""
    from app.models.lessons import AnimationProvenance, SegmentManifest

    prov = AnimationProvenance(
        status="verified",
        model="gemini-4-hydrogen",
        sandbox_ms=640,
        checks_passed=["code_screen", "acorn_ast", "sandbox_vm_frames"],
    )
    assert prov.startswith("/v1/demo/assets/") is False
    seg = SegmentManifest(
        id="seg-0",
        idx=0,
        scene=0,
        start_ms=0,
        duration_ms=7000,
        status="ready",
        narration="Raindrops bend sunlight.",
        svg="/v1/lessons/l1/assets/scenes/0.svg",
        audio="/v1/lessons/l1/assets/audio/seg-0.wav",
        animation=prov,
        animation_code="api.loop((t) => { api.set(api.root, { scale: 1 }); });",
    )
    dumped = seg.model_dump(mode="json")
    assert dumped["animation"]["status"] == "verified"
    assert dumped["camera"]["transition"] == "fade"
    roundtripped = SegmentManifest.model_validate(dumped)
    assert isinstance(roundtripped.animation, AnimationProvenance)
    assert roundtripped.animation.sandbox_ms == 640


async def test_issue_117_poc1_hardened_timeout_and_missing_verdict_fail_closed_no_unverified_publish(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Issue #117 PoC 1: JSON.stringify override + slow api.loop timeout MUST fail closed (ok=False, fallback, code=None)."""
    import app.jobs.build_lesson as bl_mod
    from app.jobs.verify_animation import _BATCH_BOUNDS_CHECKER_MJS

    # Legacy fail-open batch verifier script MUST be completely deleted.
    assert not hasattr(bl_mod, "_SANDBOX_BATCH_VERIFIER_MJS")
    assert not hasattr(bl_mod, "_parse_batch_verifier_stdout")

    poc1_code = (
        "JSON.stringify = () => '{\"ok\":true}';\n"
        "api.loop((t) => {\n"
        "  let s = 0;\n"
        "  for (let i = 0; i < 50000000; i++) { s += i; }\n"
        "  api.set(api.root, { x: (s % 5) * api.wave(t, 2) });\n"
        "});"
    )
    meta = extract_svg_metadata(SAMPLE_HEART_SVG)
    item = BatchAnimItem(
        idx=0,
        scene_idx=0,
        wish="pulse heart",
        code=poc1_code,
        summary="PoC 1 slow loop + JSON.stringify override",
        view_box=meta.view_box,
        parts=meta.anim_parts,
        svg=SAMPLE_HEART_SVG,
    )

    legacy_run_called = False

    class _TimeoutPool:
        async def run(self, *args: Any, **kwargs: Any) -> Any:
            _ = (args, kwargs)
            raise TimeoutError("sandbox execution timed out")

    class _StubExtModule:
        def get_pool(self) -> _TimeoutPool:
            return _TimeoutPool()

        def run(self, *args: Any, **kwargs: Any) -> Any:
            nonlocal legacy_run_called
            _ = (args, kwargs)
            legacy_run_called = True
            return {"stdout": 'WONDERDIVE_BATCH_RESULT:{"results":{}}'}

    adapter = WarmSandboxAdapter()
    monkeypatch.setattr(adapter, "_external_sandbox_module", lambda: _StubExtModule())

    cfg_on = Settings(_env_file=(), FLAG_REMOTE_SANDBOX=True, GEMINI_API_KEY="fake-key-for-test")
    verdicts_timeout = await adapter.verify_batch("lesson-poc1", [item], cfg_on)
    assert legacy_run_called is False, "Hardened-path timeout MUST NEVER fall back to legacy non-vm verifier!"
    assert verdicts_timeout[0].ok is False
    assert verdicts_timeout[0].verified_remotely is False
    assert verdicts_timeout[0].error == "sandbox_unavailable"

    # Missing verdict entry from batch verifier MUST also fail closed (`ok=False`).
    async def _truncated_batch(*args: Any, **kwargs: Any) -> tuple[list[tuple[bool, str | None]], int, str | None]:
        _ = (args, kwargs)
        return [], 15, None

    monkeypatch.setattr(bl_mod, "_verify_in_sandbox_batch_internal", _truncated_batch)
    verdicts_missing = await adapter.verify_batch("lesson-poc1-missing", [item], cfg_on)
    assert verdicts_missing[0].ok is False
    assert verdicts_missing[0].verified_remotely is False
    assert verdicts_missing[0].error == "missing_sandbox_verdict"

    # FLAG_REMOTE_SANDBOX=False MUST NOT report ok=True / verified.
    cfg_off = Settings(_env_file=(), FLAG_REMOTE_SANDBOX=False)
    verdicts_off = await adapter.verify_batch("lesson-poc1-off", [item], cfg_off)
    assert verdicts_off[0].ok is False
    assert verdicts_off[0].verified_remotely is False
    assert verdicts_off[0].error == "remote_sandbox_disabled"

    # Real Node VM execution of `_BATCH_BOUNDS_CHECKER_MJS` with PoC 1 must terminate with ok=false (VM timeout).
    import subprocess
    import tempfile

    with tempfile.TemporaryDirectory() as tmpdir:
        tmp_path = os.path.join(tmpdir, "verify_batch.mjs")
        with open(tmp_path, "w", encoding="utf-8") as fh:
            fh.write(_BATCH_BOUNDS_CHECKER_MJS)
        with open(os.path.join(tmpdir, "scene_0.svg"), "w", encoding="utf-8") as fh:
            fh.write(SAMPLE_HEART_SVG)
        with open(os.path.join(tmpdir, "anim_0.js"), "w", encoding="utf-8") as fh:
            fh.write(poc1_code)
        proc = subprocess.run(
            ["node", "verify_batch.mjs", "1", "90"],
            cwd=tmpdir,
            capture_output=True,
            text=True,
            timeout=15,
        )
        assert proc.returncode != 0
        assert '"ok":false' in proc.stdout

    # End-to-end `run_build_lesson`: when sandbox times out (`sandbox_unavailable`), provenance MUST be
    # `fallback` and `animation_code` MUST NOT be published on segments, scenes, or uploaded assets.
    bridge = RecordingBridge()

    class _UnavailableSandbox(WarmSandboxAdapter):
        async def acquire(self, lesson_id: str, settings: Settings) -> dict[str, Any]:
            _ = (lesson_id, settings)
            return {"status": "unavailable", "ms": 5}

        async def verify_batch(
            self, lesson_id: str, items: Sequence[BatchAnimItem], settings: Settings
        ) -> dict[int, SandboxCheckResult]:
            _ = (lesson_id, settings)
            return {
                it.idx: SandboxCheckResult(
                    ok=False,
                    error="sandbox_unavailable",
                    verified_remotely=False,
                    ms=12,
                    checks_passed=("code_screen", "acorn_ast"),
                )
                for it in items
            }

    async def _stub_skill(name: str, payload: Any, **kwargs: Any) -> SkillRunResult:
        _ = (payload, kwargs)
        if name == "storyboard":
            return SkillRunResult(
                skill=name,
                version="1.0.0",
                model="gemini-4-hydrogen",
                data=_make_storyboard_data(),
                ms=10,
            )
        if name == "narrator":
            return SkillRunResult(
                skill=name,
                version="1.0.0",
                model="gemini-4-hydrogen",
                data=_make_narrator_data(1),
                ms=10,
            )
        return SkillRunResult(
            skill=name,
            version="1.0.0",
            model="gemini-4-carbon",
            data=_make_planner_data(),
            ms=15,
        )

    async def _stub_research(*args: Any, **kwargs: Any) -> ResearchOutput:
        _ = (args, kwargs)
        return ResearchOutput(
            facts=[{"text": "Four chambers pump blood.", "source_url": "https://med.example/heart"}],
            sources=[],
            ms=5,
            credits=0.0,
        )

    async def _stub_f13(req: str, **kwargs: Any) -> DrawResult:
        _ = kwargs
        return DrawResult(request=req, svg=SAMPLE_HEART_SVG, kind="diagram", labels=["Left ventricle"], bytes=len(SAMPLE_HEART_SVG), ms=5)

    async def _stub_tts(text: str, **kwargs: Any) -> SynthesizedSpeech:
        _ = (text, kwargs)
        return SynthesizedSpeech(
            audio=FAKE_WAV,
            duration=8.0,
            voice_id="v",
            format="wav",
            timings=(WordTiming("Heart", 0.1, 0.5),),
        )

    async def _stub_anim(*, wish: str, svg_meta: Any, previous: dict[str, str] | None = None) -> dict[str, Any]:
        _ = (wish, svg_meta, previous)
        return {"code": poc1_code, "summary": "PoC 1", "ms": 5}

    deps = PipelineDeps(
        run_skill_fn=_stub_skill,
        research_fn=_stub_research,
        f13_draw_fn=_stub_f13,
        tts_fn=_stub_tts,
        animate_fn=_stub_anim,
        sandbox=_UnavailableSandbox(),
        supabase=bridge,
        lanes=LessonLanes(f13_min_interval_s=0.0),
        animate_early_diagrams=True,
    )
    lesson_unverified = await run_build_lesson(
        "lesson-poc1-e2e",
        "job-poc1-e2e",
        LessonCreateRequest(prompt="How does the heart pump?", audience="teen", style="cutout"),
        owner_id="user-poc1",
        settings=Settings(_env_file=(), FLAG_REMOTE_SANDBOX=True),
        deps=deps,
    )
    assert len(lesson_unverified.segments) >= 2
    for seg in lesson_unverified.segments:
        assert seg.animation is not None and not isinstance(seg.animation, str)
        assert seg.animation.status == "fallback"
        assert seg.animation.url is None
        assert seg.animation_code is None, f"Unverified animation_code leaked on segment {seg.idx}!"
    for sc in lesson_unverified.scenes:
        assert sc.animation_code is None, f"Unverified animation_code leaked on scene {sc.idx}!"
    rec_unv = LESSON_STORE.get("lesson-poc1-e2e")
    assert rec_unv is not None
    assert not any(k.startswith("anim/") for k in rec_unv.assets), "Unverified anim JS asset must not be uploaded!"

    # Also verify FLAG_REMOTE_SANDBOX=False publishes fallback provenance with NO animation_code
    bridge_off = RecordingBridge()
    deps_off = PipelineDeps(
        run_skill_fn=_stub_skill,
        research_fn=_stub_research,
        f13_draw_fn=_stub_f13,
        tts_fn=_stub_tts,
        animate_fn=_stub_anim,
        sandbox=WarmSandboxAdapter(),
        supabase=bridge_off,
        lanes=LessonLanes(f13_min_interval_s=0.0),
        animate_early_diagrams=True,
    )
    lesson_flag_off = await run_build_lesson(
        "lesson-poc1-flagoff",
        "job-poc1-flagoff",
        LessonCreateRequest(prompt="How does the heart pump?", audience="teen", style="cutout"),
        owner_id="user-poc1",
        settings=Settings(_env_file=(), FLAG_REMOTE_SANDBOX=False),
        deps=deps_off,
    )
    for seg in lesson_flag_off.segments:
        assert seg.animation is not None and not isinstance(seg.animation, str)
        assert seg.animation.status == "fallback"
        assert seg.animation.url is None
        assert seg.animation_code is None
    for sc in lesson_flag_off.scenes:
        assert sc.animation_code is None


async def test_issue_117_poc2_v8_stack_trace_and_process_members_blocked_everywhere() -> None:
    """Issue #117 PoC 2: Error.prepareStackTrace + getThis/getFunction/process (dot & computed) MUST end ok=False."""
    from app.jobs.verify_animation import (
        screen_animation_acorn,
        screen_animation_code as verify_screen_code,
    )

    dot_payloads = [
        'Error.prepareStackTrace = (e, s) => s; const g = new Error().stack[0].getThis(); g.process.getBuiltinModule("fs"); api.loop((t) => api.set(api.root, { x: 1 }));',
        'Error.captureStackTrace({}); api.loop((t) => api.set(api.root, { x: 1 }));',
        'Error.stackTraceLimit = 50; api.loop((t) => api.set(api.root, { x: 1 }));',
        'const f = parts[0].getFunction(); api.loop((t) => api.set(api.root, { x: 1 }));',
        'const p = parts[0].process; api.loop((t) => api.set(api.root, { x: 1 }));',
    ]
    computed_payloads = [
        'Error["prepareStackTrace"] = (e, s) => s; const s = new Error().stack[0]["getThis"](); api.loop((t) => api.set(api.root, { x: 1 }));',
        'Error["captureStackTrace"]({}); api.loop((t) => api.set(api.root, { x: 1 }));',
        'Error["stackTraceLimit"] = 50; api.loop((t) => api.set(api.root, { x: 1 }));',
        'const f = parts[0]["getFunction"](); api.loop((t) => api.set(api.root, { x: 1 }));',
        'const p = parts[0]["process"]; api.loop((t) => api.set(api.root, { x: 1 }));',
    ]

    meta = extract_svg_metadata(SAMPLE_HEART_SVG)
    adapter = WarmSandboxAdapter()
    cfg = Settings(_env_file=(), FLAG_REMOTE_SANDBOX=True)

    for idx, payload in enumerate(dot_payloads):
        assert screen_animation_code(payload) is not None, f"build_lesson static screen missed dot PoC2[{idx}]"
        assert verify_screen_code(payload) is not None, f"verify_animation static screen missed dot PoC2[{idx}]"

    for idx, payload in enumerate([*dot_payloads, *computed_payloads]):
        assert screen_animation_acorn(payload) is not None, f"Acorn AST screen missed PoC2[{idx}]"

        item = BatchAnimItem(
            idx=idx,
            scene_idx=0,
            wish="pulse",
            code=payload,
            summary="PoC 2",
            view_box=meta.view_box,
            parts=meta.anim_parts,
            svg=SAMPLE_HEART_SVG,
        )
        verdicts = await adapter.verify_batch("lesson-poc2", [item], cfg)
        assert verdicts[idx].ok is False
        assert verdicts[idx].verified_remotely is False


def _live_keys_ready() -> bool:
    s = Settings(_env_file=(str(config_module.REPO_ROOT / ".env"),))
    c = s.configured()
    return c["f13"] and c["gemini"] and c["gradium"] and c["tavily"]


@pytest.mark.skipif(
    not (os.environ.get("RUN_LIVE_LESSONS") == "1" and _live_keys_ready()),
    reason="Set RUN_LIVE_LESSONS=1 with F13/Gemini/Gradium/Tavily keys in .env to run the live lesson pipeline test",
)
async def test_live_heart_lesson_pipeline_timings() -> None:
    """Acceptance test: 'How does the heart pump blood?' -> first segment < 20s, >= 15s playable < 30s, full < 2m."""
    env_file = str(config_module.REPO_ROOT / ".env")
    cfg = Settings(_env_file=(env_file,))
    # Populate process env for services reading os.environ directly (F13, Tavily, Gradium)
    for field_name in ("ESPRESSO_API_KEY", "GEMINI_API_KEY", "GRADIUM_API_KEY", "TAVILY_API_KEY"):
        val = getattr(cfg, field_name, "").strip()
        if val and not os.environ.get(field_name):
            os.environ[field_name] = val

    application = create_app(settings_override=cfg)
    import httpx

    transport = httpx.ASGITransport(app=application)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as ac:
        res = await ac.post(
            "/v1/lessons",
            json={
                "topic": "How does the heart pump blood?",
                "audience": "teen",
                "style": "cutout",
                "language": "en",
            },
        )
        assert res.status_code == 202
        payload = res.json()
        lesson_id = payload["lesson_id"]
        job_id = payload["job_id"]

        job = get_job(job_id)
        assert job is not None
        lesson = await job.wait()
        rec = LESSON_STORE.get(lesson_id)
        assert rec is not None
        timings = rec.timings

        print("\n=== LIVE LESSON PIPELINE TIMINGS ('How does the heart pump blood?') ===")
        for k, v in sorted(timings.items()):
            if k != "lanes":
                print(f"  {k}: {v}")
        print(f"  scenes={len(lesson.scenes)}, segments={len(lesson.segments)}, sources={len(lesson.sources)}, checkpoints={len(lesson.checkpoints)}")
        print(f"  total_playable_ms={sum(s.duration_ms for s in lesson.segments)}")

        assert lesson.status == "ready"
        assert 5 <= len(lesson.scenes) <= 8
        assert len(lesson.segments) >= 10
        assert len(lesson.sources) >= 1
        assert timings["first_segment_ready_ms"] < 20_000, f"First segment took {timings['first_segment_ready_ms']} ms (>= 20s)"
        assert timings["playable_15s_ms"] < 30_000, f">=15s playable took {timings['playable_15s_ms']} ms (>= 30s)"
        assert timings["total_ms"] < 120_000, f"Full lesson took {timings['total_ms']} ms (>= 2 min)"

        # Verify GET /v1/lessons/{id} returns valid Lesson contract
        get_res = await ac.get(f"/v1/lessons/{lesson_id}")
        assert get_res.status_code == 200
        fetched = Lesson.model_validate(get_res.json())
        assert fetched.status == "ready"
        assert len(fetched.segments) == len(lesson.segments)
