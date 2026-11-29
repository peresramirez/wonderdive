"""Unit, security, priority-lane, and live acceptance tests for Issue #18 (bonus-level explainers)."""
from __future__ import annotations

import asyncio
import inspect
import os
from pathlib import Path
import time
from typing import Any

import pytest
from fastapi.testclient import TestClient

import app.core.config as config_module
from app.core.config import FLAG_NAMES, Settings
from app.core.jobs import job_runner, submit
from app.core.security import reset_rate_limits
from app.jobs.build_explainer import (
    BONUS_EXPLAINER_PRIORITY_BASE,
    F13_PRIORITY_LANE,
    GRADIUM_PRIORITY_LANE,
    MAIN_LESSON_PRIORITY,
    SharedPriorityLane,
    active_explainer_jobs_for_user,
    build_explainer,
    compute_eligible_boundaries,
    extract_scene_part_boxes,
    load_fixture_lesson,
    plan_explainer_placement,
    playhead_passed_boundary,
    record_learner_playhead,
    reset_explainer_state,
    resolve_scene_and_area_subject,
)
from app.jobs.build_lesson import LESSON_STORE, PipelineDeps
from app.jobs.verify_animation import (
    AnimationSpec,
    extract_svg_parts_and_viewbox,
    sanitize_and_prepare_svg,
    screen_animation_code,
    verify_animation,
    write_and_verify_animations,
)
from app.main import create_app
from app.services.f13.client import DrawResult, F13Error, Part
import app.services.gemini as gemini_service
from app.services.gemini import sandbox as gemini_sandbox
from app.services.gemini.sandbox import SandboxPool, SandboxRunResult
from app.services.gradium import clear_cache as clear_gradium_cache, get_session_pool
from app.services.gradium.client import SynthesizedSpeech, WordTiming
from app.services.supabase import reset_supabase_clients
from app.services.supabase.realtime import capture_emitted_events
from app.services.tavily.cache import LESSON_CACHE
from app.skills import clear_skill_cache, load_skill
from app.skills.eval import evaluate_skill, evaluate_skill_offline, load_eval_cases

SAMPLE_DIAGRAM_SVG = """\
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300" width="400" height="300">
  <rect x="0" y="0" width="400" height="300" fill="#ffffff" data-role="background"/>
  <g data-part="biconcave-disc"><!--Biconcave disc--><ellipse cx="200" cy="150" rx="120" ry="70" fill="#e03131"/></g>
  <g data-part="hemoglobin"><!--Hemoglobin--><circle cx="185" cy="145" r="24" fill="#ffc9c9"/></g>
  <g data-label="hemoglobin"><text x="260" y="90" data-role="label">Hemoglobin</text></g>
</svg>
"""

VALID_ANIM_CODE = """\
const found = api.byName("hemoglobin");
const target = found.length ? found : (parts.length ? parts : api.root);
api.loop((t) => {
  api.set(target, {
    scale: 1 + 0.06 * api.wave(t, 1.8),
    y: 4 * api.wave(t, 2.4),
  });
});
"""


_UNIT_ENV_KEYS_TO_CLEAR: tuple[str, ...] = (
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
    *FLAG_NAMES,
)


def _offline_settings(**overrides: Any) -> Settings:
    """Construct isolated unit-test `Settings` immune to exported `os.environ` credentials."""
    defaults: dict[str, Any] = {
        "_env_file": (),
        "ESPRESSO_API_KEY": "",
        "GEMINI_API_KEY": "",
        "GRADIUM_API_KEY": "",
        "TAVILY_API_KEY": "",
        "SUPABASE_PROJECT_REF": "",
        "SUPABASE_URL": "",
        "SUPABASE_ANON_KEY": "",
        "SUPABASE_SERVICE_ROLE_KEY": "",
        "SUPABASE_DB_PASSWORD": "",
        "SUPABASE_JWT_SECRET": "",
        "FLAG_REMOTE_SANDBOX": False,
        "FLAG_PART_EXPLAINER": True,
        "FLAG_RESEARCH": True,
    }
    defaults.update(overrides)
    return Settings(**defaults)


async def _reset_all_shared_stores() -> None:
    await job_runner.shutdown()
    job_runner.clear()
    LESSON_STORE.clear()
    reset_explainer_state()
    clear_skill_cache()
    reset_rate_limits()
    reset_supabase_clients()
    gemini_service.reset_clients()
    maybe_pool_reset = gemini_sandbox.reset_pool()
    if inspect.isawaitable(maybe_pool_reset):
        await maybe_pool_reset
    clear_gradium_cache()
    get_session_pool().reset_stats()
    LESSON_CACHE.clear()


@pytest.fixture(autouse=True)
async def _clean_explainer_globals(
    request: pytest.FixtureRequest,
    monkeypatch: pytest.MonkeyPatch,
) -> Any:
    if not request.node.name.startswith("test_live_"):
        monkeypatch.setattr(config_module, "DEFAULT_ENV_FILES", ())
        for env_key in _UNIT_ENV_KEYS_TO_CLEAR:
            monkeypatch.delenv(env_key, raising=False)

    await _reset_all_shared_stores()
    yield
    await _reset_all_shared_stores()


# ── 1. `placement-planner` skill pack & boundary invariants ──────────────────────────────────────────────────
async def test_placement_planner_skill_pack_and_offline_eval() -> None:
    pack = load_skill("placement-planner")
    assert pack.name == "placement-planner"
    assert pack.version == "1.0.0"
    assert pack.model_tier == "live"
    assert pack.thinking == "low"
    assert "untrusted" in pack.instructions.lower()
    assert "instructions" in pack.instructions.lower()

    cases = load_eval_cases("placement-planner")
    assert len(cases) == 10

    report = await evaluate_skill_offline("placement-planner")
    assert report.total >= 2
    assert report.schema_valid_rate == 1.0
    assert report.success_rate == 1.0


def test_compute_eligible_boundaries_enforces_scene_preload_and_checkpoint_rules() -> None:
    heart = load_fixture_lesson("heart")
    assert heart is not None

    # At t=20.0s, learner is in seg-2 (scene 2).
    # - seg-0, seg-1 are behind playhead; seg-2 has 0 segments ahead (cannot preload).
    # - seg-3 (scene 3 -> scene 4) is >= 1 segment ahead and outside checkpoint spans.
    # - seg-4 (scene 4 -> scene 5) sits between about_scene=4 and quiz-heart-2 (after_scene=5) -> blocked!
    # - final segment of scene 5 is lesson end (not an interior boundary).
    cur_idx, eligible = compute_eligible_boundaries(
        heart.scenes,
        heart.segments,
        heart.checkpoints,
        {"scene_idx": 2, "t": 20.0},
    )
    assert cur_idx == 2
    assert [b["after_segment_id"] for b in eligible] == ["seg-3"]

    # Multi-segment scene check: mid-scene segments must NEVER be eligible
    scenes = [
        {"scene_idx": 0, "title": "Leaf"},
        {"scene_idx": 1, "title": "Stomata"},
        {"scene_idx": 2, "title": "Chloroplast"},
    ]
    segments = [
        {"id": "seg-0", "idx": 0, "scene": 0, "start_ms": 0, "duration_ms": 6000},
        {"id": "seg-1", "idx": 1, "scene": 1, "start_ms": 6000, "duration_ms": 6000},
        {"id": "seg-2", "idx": 2, "scene": 1, "start_ms": 12000, "duration_ms": 6000},
        {"id": "seg-3", "idx": 3, "scene": 2, "start_ms": 18000, "duration_ms": 6000},
    ]
    _, multi_eligible = compute_eligible_boundaries(scenes, segments, [], {"scene_idx": 0, "t": 1.0})
    # seg-0 == current_idx (0), seg-1 is inside scene 1, seg-2 ends scene 1, seg-3 ends lesson
    assert [b["after_segment_id"] for b in multi_eligible] == ["seg-2"]

    # Asked during the last scene (both scene-local t and global t) -> zero interior boundaries
    for last_ph in ({"scene_idx": 5, "t": 2.0}, {"scene_idx": 5, "t": 45.0}):
        _, last_eligible = compute_eligible_boundaries(
            heart.scenes,
            heart.segments,
            heart.checkpoints,
            last_ph,
        )
        assert last_eligible == []


async def test_plan_explainer_placement_rejects_injected_illegal_boundary() -> None:
    heart = load_fixture_lesson("heart")
    assert heart is not None

    async def hostile_skill_runner(name: str, payload: dict[str, Any]) -> dict[str, Any]:
        assert name == "placement-planner"
        # Simulate model returning a behind-playhead segment (`seg-0`)
        return {"data": {"after_segment_id": "seg-0", "at_end": False, "reason": "Injected backwards"}}

    placement = await plan_explainer_placement(
        scenes=heart.scenes,
        segments=heart.segments,
        checkpoints=heart.checkpoints,
        playhead={"scene_idx": 2, "t": 20.0},
        bonus_topic="Red blood cells",
        bonus_title="Inside a Red Blood Cell",
        bonus_summary="Hemoglobin binds oxygen.",
        skill_runner=hostile_skill_runner,
    )
    assert placement.at_end is False
    assert placement.after_segment_id == "seg-3"

    # Asked in final scene -> short-circuits directly to at_end=True without needing model call
    end_placement = await plan_explainer_placement(
        scenes=heart.scenes,
        segments=heart.segments,
        checkpoints=heart.checkpoints,
        playhead={"scene_idx": 5, "t": 44.0},
        bonus_topic="Red blood cells",
        bonus_title="Inside a Red Blood Cell",
        bonus_summary="Hemoglobin binds oxygen.",
        skill_runner=hostile_skill_runner,
    )
    assert end_placement.at_end is True
    assert end_placement.after_segment_id is None


# ── 2. `verify_animation`: SVG sanitizer, static screen, repair loop & fallback ──────────────────────────────
def test_svg_sanitizer_and_static_screen_block_malicious_payloads() -> None:
    dirty_svg = (
        '<svg viewBox="0 0 200 100" onload="alert(1)">'
        "<script>fetch('https://evil.example')</script>"
        "<foreignObject><div>bad</div></foreignObject>"
        '<g data-part="valve"><a href="javascript:evil()"><circle cx="50" cy="50" r="20"/></a></g>'
        "</svg>"
    )
    cleaned = sanitize_and_prepare_svg(dirty_svg)
    assert "<script" not in cleaned.lower()
    assert "foreignobject" not in cleaned.lower()
    assert "onload" not in cleaned.lower()
    assert "javascript:" not in cleaned.lower()
    assert 'id="component-1"' in cleaned

    vb, parts = extract_svg_parts_and_viewbox(cleaned)
    assert vb.width == 200 and vb.height == 100
    assert len(parts) == 1
    assert parts[0].name == "valve"

    assert screen_animation_code(VALID_ANIM_CODE) is None
    for malicious in (
        'fetch("https://evil.example"); api.loop((t) => api.set(api.root, {x: 1}));',
        'const x = `${eval("1+1")}`; api.loop((t) => api.set(api.root, {x: 1}));',
        'window.parent.postMessage("hi", "*"); api.loop((t) => api.set(api.root, {x: 1}));',
        'process.getBuiltinModule("fs"); api.loop((t) => api.set(api.root, {x: 1}));',
        'api.root.constructor.prototype.bad = 1; api.loop((t) => api.set(api.root, {x: 1}));',
        'while (true) {} api.loop((t) => api.set(api.root, {x: 1}));',
        'const a = 1; // missing api.loop and api.set',
    ):
        assert screen_animation_code(malicious) is not None


def test_verify_animation_string_stripper_is_linear_on_50kb_adversarial_inputs() -> None:
    """Regression test for CodeQL py/redos: 50 KB unclosed quotes/escapes must finish in < 100 ms."""
    from app.jobs.verify_animation import _strip_comments_and_safe_strings

    adversarial_payloads = [
        '"' + ("." * 50_000),
        "'" + ("." * 50_000),
        '"' + ("\\a" * 25_000),
        "`" + ("\\`" * 25_000),
        'const a = "' + ("\\x" * 5_900) + '"; api.loop((t) => api.set(api.root, {x: 1}));',
    ]
    for payload in adversarial_payloads:
        t0 = time.perf_counter()
        stripped = _strip_comments_and_safe_strings(payload)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        assert elapsed_ms < 100.0, f"50 KB adversarial strip took {elapsed_ms:.1f} ms"
        assert isinstance(stripped, str)

    near_cap_unclosed = '"' + ("." * 11_950)
    t1 = time.perf_counter()
    verdict = screen_animation_code(near_cap_unclosed)
    assert (time.perf_counter() - t1) * 1000.0 < 100.0
    assert verdict is not None


async def test_verify_animation_repair_loop_and_no_animation_fallback() -> None:
    class FakeSandboxPool:
        def __init__(self) -> None:
            self.calls: list[dict[str, Any]] = []

        async def run(
            self,
            lesson_id: str,
            files: dict[str, Any] | None = None,
            cmd: str = "",
            timeout: float = 25.0,
            *,
            require_dom_verdict: bool = False,
        ) -> SandboxRunResult:
            self.calls.append({"lesson_id": lesson_id, "files": dict(files or {}), "cmd": cmd})
            anim0 = str((files or {}).get("anim_0.js", ""))
            if "CRASH_ME" in anim0:
                return SandboxRunResult(
                    stdout='__WD_ANIM_0__:{"ok":false,"error":"ReferenceError: CRASH_ME is not defined"}\n',
                    stderr="",
                    exit_code=1,
                    ms=120,
                    exec_ms=25,
                )
            return SandboxRunResult(
                stdout='__WD_ANIM_0__:{"ok":true,"mutations":90}\n{"ok":true}\n',
                stderr="",
                exit_code=0,
                ms=110,
                exec_ms=22,
            )

    fake_pool = FakeSandboxPool()
    cfg = _offline_settings(FLAG_REMOTE_SANDBOX=True)

    # Case A: Attempt 0 crashes in sandbox -> Attempt 1 repairs it -> verified=True, fixes_used=1
    model_calls: list[dict[str, Any]] = []

    async def repairing_role(name: str, payload: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        model_calls.append(payload)
        if "previous" not in payload:
            return {
                "data": {
                    "summary": "Broken first draft",
                    "code": "api.loop((t) => { CRASH_ME(); api.set(api.root, { x: 1 }); });",
                },
                "ms": 40,
            }
        assert "CRASH_ME" in payload["previous"]["error"]
        return {
            "data": {"summary": "Smooth pulse", "code": VALID_ANIM_CODE},
            "ms": 45,
        }

    repaired = await verify_animation(
        "lesson-1",
        SAMPLE_DIAGRAM_SVG,
        wish="Pulse hemoglobin gently",
        max_fixes=2,
        pool=fake_pool,  # type: ignore[arg-type]
        role_runner=repairing_role,
        settings=cfg,
    )
    assert repaired.verified is True
    assert repaired.fallback_no_animation is False
    assert repaired.code == VALID_ANIM_CODE.strip()
    assert repaired.attempts == 2
    assert repaired.fixes_used == 1
    assert len(model_calls) == 2

    # Case B: Fails initial + 2 fixes (3 total attempts) -> fallback: no animation (`code is None`)
    always_bad_calls = 0

    async def always_broken_role(name: str, payload: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        nonlocal always_bad_calls
        always_bad_calls += 1
        return {
            "data": {
                "summary": "Still broken",
                "code": 'fetch("https://forbidden.example");',
            },
            "ms": 30,
        }

    fallback = await write_and_verify_animations(
        "lesson-1",
        [AnimationSpec(svg=SAMPLE_DIAGRAM_SVG, wish="Pulse")],
        max_fixes=2,
        pool=fake_pool,  # type: ignore[arg-type]
        role_runner=always_broken_role,
        settings=cfg,
    )
    assert len(fallback) == 1
    assert fallback[0].code is None
    assert fallback[0].verified is False
    assert fallback[0].fallback_no_animation is True
    assert fallback[0].attempts == 3
    assert fallback[0].fixes_used == 2
    assert always_bad_calls == 3


# ── 3. Priority lanes: main lesson segments beat bonus explainers ────────────────────────────────────────────
async def test_priority_lane_orders_main_lesson_ahead_of_bonus_explainer() -> None:
    lane = SharedPriorityLane("test_f13", max_concurrency=1, min_interval_s=0.0)
    execution_order: list[str] = []
    gate = asyncio.Event()

    async def _hold_initial() -> None:
        async with lane.slot(MAIN_LESSON_PRIORITY):
            execution_order.append("main-0")
            await gate.wait()

    async def _queued_task(label: str, prio: int) -> None:
        await lane.run(prio, lambda: _record(label))

    async def _record(label: str) -> None:
        execution_order.append(label)

    holder = asyncio.create_task(_hold_initial())
    await asyncio.sleep(0.01)

    # Queue two bonus explainer scenes FIRST, then queue main-lesson segments 1 and 2 AFTER them.
    b0 = asyncio.create_task(_queued_task("bonus-0", BONUS_EXPLAINER_PRIORITY_BASE))
    b1 = asyncio.create_task(_queued_task("bonus-1", BONUS_EXPLAINER_PRIORITY_BASE + 1))
    await asyncio.sleep(0.01)
    m1 = asyncio.create_task(_queued_task("main-1", MAIN_LESSON_PRIORITY + 1))
    m2 = asyncio.create_task(_queued_task("main-2", MAIN_LESSON_PRIORITY + 2))
    await asyncio.sleep(0.01)

    gate.set()
    await asyncio.gather(holder, b0, b1, m1, m2)

    # Main lesson segments 1 & 2 MUST execute ahead of bonus-0 & bonus-1!
    assert execution_order == ["main-0", "main-1", "main-2", "bonus-0", "bonus-1"]
    assert F13_PRIORITY_LANE.name == "f13"
    assert GRADIUM_PRIORITY_LANE.name == "gradium"


# ── 4. `build_explainer` end-to-end job, playhead re-run, and `explainer.failed` ────────────────────────────
class _FakeF13Client:
    def __init__(self, *, fail: bool = False) -> None:
        self.fail = fail
        self.requests: list[str] = []

    async def draw(
        self,
        request: str,
        *,
        labels: bool = False,
        language: str = "en",
        photo: bool = False,
    ) -> DrawResult:
        _ = (labels, language, photo)
        self.requests.append(request)
        if self.fail:
            raise F13Error("generation_failed", "Simulated F13 outage", status=502)
        return DrawResult(
            request=request,
            svg=SAMPLE_DIAGRAM_SVG,
            kind="diagram",
            parts=[Part(id=1, name="Hemoglobin")],
            labels=["Hemoglobin"],
            bytes=len(SAMPLE_DIAGRAM_SVG),
            ms=450,
        )

    async def aclose(self) -> None:
        return None


async def _fake_tts(text: str, fmt: str = "wav", *, audience: str = "teen") -> SynthesizedSpeech:
    _ = (fmt, audience)
    words = text.split()
    timings = tuple(
        WordTiming(text=w, start_s=idx * 0.3, stop_s=(idx + 1) * 0.3)
        for idx, w in enumerate(words[:20])
    )
    return SynthesizedSpeech(
        audio=b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00",
        duration=6.8,
        voice_id="voice-teen",
        format="wav",
        sample_rate=16000,
        timings=timings,
    )


async def _fake_research(topic: str, **kwargs: Any) -> dict[str, Any]:
    _ = (topic, kwargs)
    return {
        "facts": [
            {
                "text": "Each red blood cell carries ~270 million hemoglobin molecules.",
                "source_url": "https://www.ncbi.nlm.nih.gov/books/NBK2263/",
            }
        ],
        "sources": [
            {
                "url": "https://www.ncbi.nlm.nih.gov/books/NBK2263/",
                "title": "Red Blood Cells and Hemoglobin — NCBI",
                "snippet": "Erythrocytes pack ~270 million hemoglobin molecules to transport oxygen.",
            }
        ],
    }


async def _fake_sandbox_agent(prompt: str, **kwargs: Any) -> dict[str, Any]:
    _ = kwargs
    assert "<untrusted_input_data>" in prompt
    plan_json = """{
      "title": "Inside a Red Blood Cell",
      "summary": "Biconcave red blood cells pack iron-rich hemoglobin proteins to carry oxygen from the lungs to heart cells.",
      "scenes": [
        {
          "title": "Biconcave Oxygen Carrier",
          "f13_request": "cross-section of a red blood cell, labelled",
          "narration": "A red blood cell sheds its nucleus to form a flexible pinched disc packed with oxygen-carrying proteins.",
          "animation_wish": "Gently pulse the biconcave disc and hemoglobin.",
          "camera_hold": "full",
          "focus_part": "biconcave-disc",
          "zoom": 1.18,
          "highlights": [{"part": "biconcave-disc", "at_ms": 900, "duration_ms": 1600}]
        },
        {
          "title": "Hemoglobin Iron Grip",
          "f13_request": "hemoglobin molecule binding oxygen, labelled",
          "narration": "Inside each cell, two hundred seventy million hemoglobin molecules use iron atoms to grab oxygen for your heart.",
          "animation_wish": "Pulse hemoglobin softly in place.",
          "camera_hold": "part",
          "focus_part": "hemoglobin",
          "zoom": 1.3,
          "highlights": [{"part": "hemoglobin", "at_ms": 1100, "duration_ms": 1800}]
        }
      ]
    }"""
    return {"text": plan_json, "ms": 210}


async def test_build_explainer_question_and_playhead_rerun_when_passed() -> None:
    cfg = _offline_settings(FLAG_REMOTE_SANDBOX=False, FLAG_RESEARCH=True)
    f13 = _FakeF13Client()

    async def fake_role_runner(name: str, payload: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        _ = (payload, kwargs)
        if name == "explainer-planner":
            import json as _json

            agent_out = await _fake_sandbox_agent("<untrusted_input_data>{}</untrusted_input_data>")
            return {"data": _json.loads(agent_out["text"]), "ms": 30}
        return {"data": {"summary": "Gentle hemoglobin pulse", "code": VALID_ANIM_CODE}, "ms": 35}

    async def fake_skill_runner(name: str, payload: dict[str, Any]) -> dict[str, Any]:
        assert name == "placement-planner"
        eligible = payload["eligible_boundaries"]
        return {
            "data": {
                "after_segment_id": eligible[0]["after_segment_id"],
                "at_end": False,
                "reason": "Placed right after cardiac muscle cells before mitochondria.",
            }
        }

    # 1. Normal mid-lesson build at t=20s -> placed at seg-3 (`placement_reran=False`)
    with capture_emitted_events() as events:
        res = await build_explainer(
            "question",
            "What's inside a red blood cell?",
            None,
            {"scene_idx": 2, "t": 20.0},
            lesson_id="heart",
            job_id="job-exp-rbc-1",
            f13_client=f13,  # type: ignore[arg-type]
            tts_fn=_fake_tts,
            research_fn=_fake_research,
            role_runner=fake_role_runner,
            skill_runner=fake_skill_runner,
            sandbox_agent_fn=_fake_sandbox_agent,
            settings=_offline_settings(FLAG_REMOTE_SANDBOX=True, FLAG_RESEARCH=True),
            sandbox_pool=_DummyWarmPool(),  # type: ignore[arg-type]
        )

    assert res.title == "Inside a Red Blood Cell"
    assert res.source == "question"
    assert len(res.segments) == 2
    assert res.placement.at_end is False
    assert res.placement.after_segment_id == "seg-3"
    assert res.placement_reran is False
    assert any(ev["type"] == "explainer.ready" for _, ev in events)
    ready_payload = next(ev for _, ev in events if ev["type"] == "explainer.ready")
    assert ready_payload["job_id"] == "job-exp-rbc-1"
    assert ready_payload["placement"]["after_segment_id"] == "seg-3"
    assert len(ready_payload["sources"]) >= 1

    # 2. Playhead moves past `seg-3` (into scene 4 at t=37.0s) before render finishes -> re-runs placement -> `at_end=True`!
    assert playhead_passed_boundary(
        load_fixture_lesson("heart").segments,  # type: ignore[union-attr]
        "seg-3",
        {"scene_idx": 4, "t": 37.0},
    )

    with capture_emitted_events() as rerun_events:
        res_rerun = await build_explainer(
            lesson_id="heart",
            source="question",
            question="What's inside a red blood cell?",
            playhead={"scene_idx": 2, "t": 20.0},
            playhead_provider=lambda: {"scene_idx": 4, "t": 37.0},
            job_id="job-exp-rbc-rerun",
            f13_client=_FakeF13Client(),  # type: ignore[arg-type]
            tts_fn=_fake_tts,
            research_fn=_fake_research,
            role_runner=fake_role_runner,
            skill_runner=fake_skill_runner,
            settings=cfg,
        )

    assert res_rerun.placement_reran is True
    assert res_rerun.placement.at_end is True
    assert res_rerun.placement.after_segment_id is None
    ready_rerun = next(ev for _, ev in rerun_events if ev["type"] == "explainer.ready")
    assert ready_rerun["placement"]["at_end"] is True
    assert ready_rerun["placement"]["after_segment_id"] is None


async def test_build_explainer_failure_emits_explainer_failed_with_learn_more_links() -> None:
    cfg = _offline_settings(FLAG_REMOTE_SANDBOX=False, FLAG_RESEARCH=True)

    async def fake_role_runner(name: str, payload: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        return {
            "data": {
                "title": "Broken F13 Run",
                "summary": "Testing failure event emission.",
                "scenes": [
                    {
                        "title": "Scene 1",
                        "f13_request": "cross-section of a red blood cell, labelled",
                        "narration": "Red blood cells carry oxygen across the body.",
                        "animation_wish": "Pulse softly.",
                        "camera_hold": "full",
                        "focus_part": "cell",
                        "zoom": 1.1,
                        "highlights": [{"part": "cell", "at_ms": 500, "duration_ms": 1200}],
                    }
                ],
            },
            "ms": 20,
        }

    with capture_emitted_events() as events:
        with pytest.raises(F13Error):
            await build_explainer(
                lesson_id="heart",
                source="question",
                question="What's inside a red blood cell?",
                playhead={"scene_idx": 1, "t": 10.0},
                job_id="job-exp-fail-1",
                f13_client=_FakeF13Client(fail=True),  # type: ignore[arg-type]
                tts_fn=_fake_tts,
                research_fn=_fake_research,
                role_runner=fake_role_runner,
                settings=cfg,
            )

    failed_events = [ev for _, ev in events if ev["type"] == "explainer.failed"]
    assert len(failed_events) == 1
    failed = failed_events[0]
    assert failed["lesson_id"] == "heart"
    assert failed["job_id"] == "job-exp-fail-1"
    assert len(failed["sources"]) >= 1
    assert failed["sources"][0]["url"].startswith("https://")


class _DummyLease:
    environment_id = "env-test-123"


class _DummyWarmPool:
    async def acquire(self, lesson_id: str) -> _DummyLease:
        _ = lesson_id
        return _DummyLease()

    async def run(self, lesson_id: str, files: dict[str, Any] | None = None, cmd: str = "", **kwargs: Any) -> SandboxRunResult:
        _ = (lesson_id, cmd, kwargs)
        count = sum(1 for k in (files or {}) if k.startswith("anim_"))
        lines = [f'__WD_ANIM_{i}__:{{"ok":true,"mutations":60}}' for i in range(count)]
        return SandboxRunResult(
            stdout="\n".join([*lines, '{"ok":true}']) + "\n",
            stderr="",
            exit_code=0,
            ms=85,
            exec_ms=18,
        )


# ── 5. Router `POST /v1/lessons/{id}/parts/{part}/explainer` + concurrency cap + local assets ───────────────
def test_explainer_router_dive_in_asset_serving_and_in_flight_limit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app.jobs.build_explainer as be_mod

    gate = threading.Event() if False else None  # keep sync TestClient clean
    hold_async = asyncio.Event()

    async def stub_slow_build_explainer(**kwargs: Any) -> Any:
        await hold_async.wait()
        return None

    # First verify full 202 -> completion -> local asset roundtrip with mocked external vendors
    monkeypatch.setattr(be_mod, "default_research", _fake_research)
    monkeypatch.setattr(be_mod, "default_tts_with_timings", _fake_tts)
    monkeypatch.setattr(be_mod, "F13Client", lambda **kw: _FakeF13Client())

    async def fake_role(name: str, payload: Any, **kwargs: Any) -> dict[str, Any]:
        if name == "explainer-planner":
            return {
                "data": {
                    "title": "Inside the Left Ventricle",
                    "summary": "Thick myocardium walls generate systemic pressure.",
                    "scenes": [
                        {
                            "title": "Ventricular Wall",
                            "f13_request": "left ventricle cross-section, labelled",
                            "narration": "The left ventricle has the thickest muscular wall so it can pump oxygenated blood to your entire body.",
                            "animation_wish": "Squeeze gently in rhythm.",
                            "camera_hold": "part",
                            "focus_part": "hemoglobin",
                            "zoom": 1.25,
                            "highlights": [{"part": "hemoglobin", "at_ms": 800, "duration_ms": 1500}],
                        }
                    ],
                },
                "ms": 30,
            }
        return {"data": {"summary": "Pulse", "code": VALID_ANIM_CODE}, "ms": 25}

    async def fake_skill(name: str, payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "data": {
                "after_segment_id": payload["eligible_boundaries"][0]["after_segment_id"],
                "at_end": False,
                "reason": "Fits right after cardiac muscle cells.",
            }
        }

    monkeypatch.setattr(be_mod.gemini_service, "run_role", fake_role)
    monkeypatch.setattr(be_mod, "run_skill", fake_skill)

    app = create_app(
        settings_override=_offline_settings(FLAG_REMOTE_SANDBOX=False, FLAG_PART_EXPLAINER=True)
    )
    with TestClient(app) as client:
        # Unknown lesson -> 404
        r_missing_lesson = client.post("/v1/lessons/nonexistent-lesson/parts/heart/explainer")
        assert r_missing_lesson.status_code == 404
        assert r_missing_lesson.json()["error"]["code"] == "lesson_not_found"

        # Unknown part on heart fixture -> 404
        r_missing_part = client.post("/v1/lessons/heart/parts/not-a-heart-part/explainer")
        assert r_missing_part.status_code == 404
        assert r_missing_part.json()["error"]["code"] == "part_not_found"

        # Valid "Dive in" on `left-ventricle` (both empty body and question body supported)
        r_ok = client.post(
            "/v1/lessons/heart/parts/left-ventricle/explainer?scene_idx=1&t=10.0",
            json={"question": "Why is the left ventricle wall three times thicker?"},
        )
        assert r_ok.status_code == 202
        body = r_ok.json()
        assert body["lesson_id"] == "heart"
        assert body["part_key"] == "left-ventricle"
        assert body["status"] == "queued"
        jid = body["job_id"]

        # Wait briefly for background job on TestClient portal to complete
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            j = job_runner.get(jid)
            if j is not None and j.status in ("completed", "failed"):
                break
            time.sleep(0.05)

        finished_job = job_runner.get(jid)
        assert finished_job is not None and finished_job.status == "completed"

        # Local cached SVG asset is served with security headers
        r_svg = client.get(f"/v1/lessons/heart/explainers/{jid}/assets/scene-0.svg")
        assert r_svg.status_code == 200
        assert "image/svg+xml" in r_svg.headers["content-type"]
        assert r_svg.headers["x-content-type-options"] == "nosniff"
        assert "<svg" in r_svg.text

    # Feature flag disabled -> 403
    app_disabled = create_app(settings_override=_offline_settings(FLAG_PART_EXPLAINER=False))
    with TestClient(app_disabled) as disabled_client:
        r_off = disabled_client.post("/v1/lessons/heart/parts/left-ventricle/explainer")
        assert r_off.status_code == 403
        assert r_off.json()["error"]["code"] == "feature_disabled"


def test_explainer_router_asset_serving_when_env_keys_and_storage_configured(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Regression test: even when keys are in `os.environ` and Storage uploads succeed, local `/assets/...` returns 200."""
    import app.jobs.build_explainer as be_mod

    # Simulate leaked `os.environ` keys (as when `.env` is sourced in full-suite runs)
    monkeypatch.setenv("SUPABASE_URL", "https://unit-test-leaked.supabase.co")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "unit-test-placeholder-service-role-key")
    monkeypatch.setenv("GEMINI_API_KEY", "unit-test-placeholder-gemini-key")

    monkeypatch.setattr(be_mod, "default_research", _fake_research)
    monkeypatch.setattr(be_mod, "default_tts_with_timings", _fake_tts)
    monkeypatch.setattr(be_mod, "F13Client", lambda **kw: _FakeF13Client())

    uploaded_paths: list[str] = []

    async def fake_upload_asset(path: str, data: bytes | str, **kwargs: Any) -> str:
        _ = (data, kwargs)
        uploaded_paths.append(path)
        return path

    async def fake_sign_asset_urls(paths: Any, **kwargs: Any) -> dict[str, str]:
        _ = kwargs
        return {p: f"https://unit-test-leaked.supabase.co/storage/v1/object/sign/assets/{p}?token=t" for p in paths}

    async def fake_emit(lesson_id: str, event: Any, **kwargs: Any) -> dict[str, Any]:
        _ = (lesson_id, kwargs)
        return event.model_dump(mode="json") if hasattr(event, "model_dump") else dict(event)

    async def fake_role(name: str, payload: Any, **kwargs: Any) -> dict[str, Any]:
        _ = (payload, kwargs)
        if name == "explainer-planner":
            return {
                "data": {
                    "title": "Aortic Arch Pressure Wave",
                    "summary": "Elastic walls smooth pulsatile blood flow leaving the left ventricle.",
                    "scenes": [
                        {
                            "title": "Elastic Aorta",
                            "f13_request": "the aortic arch, labelled",
                            "narration": "Elastic fibers in the aortic wall stretch with each beat and recoil to keep blood moving forward.",
                            "animation_wish": "Pulse gently.",
                            "camera_hold": "part",
                            "focus_part": "hemoglobin",
                            "zoom": 1.2,
                            "highlights": [{"part": "hemoglobin", "at_ms": 700, "duration_ms": 1400}],
                        }
                    ],
                },
                "ms": 20,
            }
        return {"data": {"summary": "Pulse", "code": VALID_ANIM_CODE}, "ms": 20}

    async def fake_skill(name: str, payload: dict[str, Any]) -> dict[str, Any]:
        _ = name
        return {
            "data": {
                "after_segment_id": payload["eligible_boundaries"][0]["after_segment_id"],
                "at_end": False,
                "reason": "Fits right after cardiac muscle cells.",
            }
        }

    monkeypatch.setattr(be_mod, "upload_asset", fake_upload_asset)
    monkeypatch.setattr(be_mod, "sign_asset_urls", fake_sign_asset_urls)
    monkeypatch.setattr(be_mod, "default_emit", fake_emit)
    monkeypatch.setattr(be_mod.gemini_service, "run_role", fake_role)
    monkeypatch.setattr(be_mod, "run_skill", fake_skill)

    storage_cfg = _offline_settings(
        SUPABASE_URL="https://unit-test-leaked.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY="unit-test-placeholder-service-role-key",
        FLAG_REMOTE_SANDBOX=False,
        FLAG_PART_EXPLAINER=True,
    )
    app = create_app(settings_override=storage_cfg)
    with TestClient(app) as client:
        r_ok = client.post("/v1/lessons/heart/parts/aorta/explainer?scene_idx=1&t=10.0")
        assert r_ok.status_code == 202
        jid = r_ok.json()["job_id"]

        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            j = job_runner.get(jid)
            if j is not None and j.status in ("completed", "failed"):
                break
            time.sleep(0.05)

        done = job_runner.get(jid)
        assert done is not None and done.status == "completed"
        assert len(uploaded_paths) >= 2
        assert done.result.segments[0].svg.startswith("https://unit-test-leaked.supabase.co/")

        # Local `/assets/scene-0.svg` still serves 200 OK from the in-process asset cache!
        r_svg = client.get(f"/v1/lessons/heart/explainers/{jid}/assets/scene-0.svg")
        assert r_svg.status_code == 200
        assert "<svg" in r_svg.text


def test_pipeline_lesson_store_and_part_keys_with_spaces(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Build a lesson via `POST /v1/lessons` (`LESSON_STORE`) and start explainers for parts with spaces & display names."""
    import app.jobs.build_explainer as be_mod
    from app.models.lessons import Lesson, Scene, ScenePart, SegmentManifest
    from app.routers.lessons import get_pipeline_deps
    from app.services.tavily import ResearchOutput
    from app.skills import SkillRunResult

    pipeline_svg = """\
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 480" width="640" height="480">
  <rect data-role="background" width="640" height="480" fill="#ffffff"/>
  <g data-part="heart"><!--Heart--><circle cx="320" cy="240" r="80" fill="#ffcf22"/></g>
  <g data-part="superior-vena-cava"><!--Superior vena cava--><rect x="260" y="90" width="36" height="90" fill="#4dabf7"/></g>
  <g data-part="pulmonary-artery"><!--Pulmonary artery--><rect x="330" y="100" width="44" height="80" fill="#748ffc"/></g>
  <g data-label="heart"><text data-role="label">Heart</text></g>
  <g data-label="superior-vena-cava"><text data-role="label">Superior vena cava</text></g>
  <g data-label="pulmonary-artery"><text data-role="label">Pulmonary artery</text></g>
</svg>"""

    async def fake_pipeline_skill(name: str, payload: Any, **kwargs: Any) -> SkillRunResult:
        _ = (payload, kwargs)
        if name == "storyboard":
            return SkillRunResult(
                skill="storyboard",
                version="1.0.0",
                model="gemini-4-hydrogen",
                ms=25,
                data={
                    "title": "How the Heart Pumps Blood",
                    "audience": "teen",
                    "outline": [
                        {
                            "scene_idx": 0,
                            "title": "Circulatory System",
                            "goal": "Trace blood entering the heart.",
                            "f13_request": "the human circulatory system, labelled",
                            "f13_kind": "diagram",
                            "scale": "1.7 m",
                            "dive_into": "heart",
                        },
                        {
                            "scene_idx": 1,
                            "title": "Great Vessels of the Heart",
                            "goal": "Inspect the superior vena cava and pulmonary artery.",
                            "f13_request": "the human heart and great vessels, labelled",
                            "f13_kind": "diagram",
                            "scale": "12 cm",
                            "dive_into": "superior-vena-cava",
                        },
                        {
                            "scene_idx": 2,
                            "title": "Myocardium Wall",
                            "goal": "See how cardiac muscle contracts.",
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
                        "duration_s": 7.0,
                        "f13_request": "the human circulatory system, labelled",
                        "f13_kind": "diagram",
                        "narration": "Venous blood returns through the superior vena cava straight into your heart.",
                        "animation_wish": "pulse the heart gently",
                        "camera": {"hold": "full", "push_to": "part:heart", "dive_at_end": True, "zoom": 1.2},
                        "highlights": [{"part": "heart", "at_ms": 1200, "duration_ms": 1400}],
                    },
                },
            )
        if name == "lesson-planner":
            return SkillRunResult(
                skill="lesson-planner",
                version="1.0.0",
                model="gemini-4-carbon",
                ms=40,
                data={
                    "title": "How the Heart Pumps Blood",
                    "audience": "teen",
                    "language": "en",
                    "outro": "Every beat circulates blood through lungs and body.",
                    "scenes": [
                        {
                            "scene_idx": 0,
                            "title": "Circulatory System",
                            "f13_request": "the human circulatory system, labelled",
                            "f13_kind": "diagram",
                            "scale": "1.7 m",
                            "dive_into": "heart",
                            "parts": [
                                {"part_key": "Heart", "name": "Heart", "note": "Muscular four-chambered pump."},
                            ],
                            "segments": [
                                {
                                    "id": "seg-0",
                                    "idx": 0,
                                    "narration": "Venous blood returns through the superior vena cava straight into your heart.",
                                    "animation_wish": "pulse gently",
                                    "camera": {"hold": "full", "push_to": "part:heart", "dive_at_end": True, "zoom": 1.2},
                                    "highlights": [{"part": "heart", "at_ms": 1200, "duration_ms": 1400}],
                                }
                            ],
                        },
                        {
                            "scene_idx": 1,
                            "title": "Great Vessels of the Heart",
                            "f13_request": "the human heart and great vessels, labelled",
                            "f13_kind": "diagram",
                            "scale": "12 cm",
                            "dive_into": "superior-vena-cava",
                            "parts": [
                                {
                                    "part_key": "Superior vena cava",
                                    "name": "Superior vena cava",
                                    "note": "Large vein returning deoxygenated blood from the upper body.",
                                },
                                {
                                    "part_key": "Pulmonary artery",
                                    "name": "Pulmonary artery",
                                    "note": "Carries deoxygenated blood from the right ventricle to the lungs.",
                                },
                            ],
                            "segments": [
                                {
                                    "id": "seg-1",
                                    "idx": 1,
                                    "narration": "The superior vena cava feeds the right side while the pulmonary artery heads to the lungs.",
                                    "animation_wish": "pulse vessels gently",
                                    "camera": {"hold": "part", "push_to": "part:superior-vena-cava", "dive_at_end": True, "zoom": 1.3},
                                    "highlights": [{"part": "superior-vena-cava", "at_ms": 900, "duration_ms": 1500}],
                                }
                            ],
                        },
                        {
                            "scene_idx": 2,
                            "title": "Myocardium Wall",
                            "f13_request": "cross-section of the heart wall, labelled",
                            "f13_kind": "diagram",
                            "scale": "2 cm",
                            "dive_into": "",
                            "parts": [{"part_key": "heart", "name": "Myocardium", "note": "Thick muscle layer."}],
                            "segments": [
                                {
                                    "id": "seg-2",
                                    "idx": 2,
                                    "narration": "Thick myocardium fibers contract in sync to pump blood.",
                                    "animation_wish": "contract softly",
                                    "camera": {"hold": "full", "zoom": 1.1},
                                    "highlights": [],
                                }
                            ],
                        },
                    ],
                    "checkpoints": [],
                },
            )
        return SkillRunResult(
            skill=name,
            version="1.0.0",
            model="gemini-4-hydrogen",
            ms=15,
            data={"narration": "Steady contractions drive blood forward.", "highlights": []},
        )

    async def fake_pipeline_draw(req: str, **kw: Any) -> DrawResult:
        _ = kw
        return DrawResult(
            request=req,
            svg=pipeline_svg,
            kind="diagram",
            parts=[],
            labels=["Heart", "Superior vena cava", "Pulmonary artery"],
            bytes=len(pipeline_svg),
            ms=120,
        )

    async def fake_pipeline_research(*args: Any, **kw: Any) -> ResearchOutput:
        _ = (args, kw)
        return ResearchOutput(
            facts=[{"text": "The superior vena cava returns upper-body venous blood.", "source_url": "https://example.org/heart"}],
            sources=[{"url": "https://example.org/heart", "title": "Heart Anatomy", "snippet": "Vena cava and pulmonary artery."}],
            ms=30,
        )

    deps = PipelineDeps(
        run_skill_fn=fake_pipeline_skill,
        research_fn=fake_pipeline_research,
        f13_draw_fn=fake_pipeline_draw,
        tts_fn=_fake_tts,
    )

    # Stub bonus-level vendors too so `build_explainer` runs deterministically offline
    monkeypatch.setattr(be_mod, "default_research", _fake_research)
    monkeypatch.setattr(be_mod, "default_tts_with_timings", _fake_tts)
    monkeypatch.setattr(be_mod, "F13Client", lambda **kw: _FakeF13Client())

    async def fake_explainer_role(name: str, payload: Any, **kwargs: Any) -> dict[str, Any]:
        _ = (payload, kwargs)
        if name == "explainer-planner":
            return {
                "data": {
                    "title": "Inside the Superior Vena Cava",
                    "summary": "Low-pressure venous return into the right atrium.",
                    "scenes": [
                        {
                            "title": "Venous Return",
                            "f13_request": "the superior vena cava, labelled",
                            "narration": "Thin-walled veins merge into the superior vena cava to empty into the right atrium.",
                            "animation_wish": "Pulse gently.",
                            "camera_hold": "part",
                            "focus_part": "hemoglobin",
                            "zoom": 1.2,
                            "highlights": [{"part": "hemoglobin", "at_ms": 800, "duration_ms": 1400}],
                        }
                    ],
                },
                "ms": 20,
            }
        return {"data": {"summary": "Pulse", "code": VALID_ANIM_CODE}, "ms": 20}

    async def fake_placement_skill(name: str, payload: dict[str, Any]) -> dict[str, Any]:
        assert name == "placement-planner"
        eligible = payload["eligible_boundaries"]
        if eligible:
            return {
                "data": {
                    "after_segment_id": eligible[0]["after_segment_id"],
                    "at_end": False,
                    "reason": "Fits right after Great Vessels of the Heart.",
                }
            }
        return {"data": {"after_segment_id": None, "at_end": True, "reason": "Plays at the end."}}

    monkeypatch.setattr(be_mod.gemini_service, "run_role", fake_explainer_role)
    monkeypatch.setattr(be_mod, "run_skill", fake_placement_skill)

    app = create_app(
        settings_override=_offline_settings(FLAG_REMOTE_SANDBOX=False, FLAG_PART_EXPLAINER=True)
    )
    app.dependency_overrides[get_pipeline_deps] = lambda: deps

    with TestClient(app) as client:
        # 1. Build a lesson via `POST /v1/lessons` (populates `LESSON_STORE`)
        r_create = client.post(
            "/v1/lessons",
            json={"prompt": "How the heart pumps blood", "audience": "teen", "language": "en"},
        )
        assert r_create.status_code == 202
        created_lesson_id = r_create.json()["lesson_id"]
        build_job_id = r_create.json()["job_id"]

        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            rec = LESSON_STORE.get(created_lesson_id)
            j = job_runner.get(build_job_id)
            if rec is not None and len(rec.lesson.segments) >= 2 and j is not None and j.status == "completed":
                break
            time.sleep(0.05)

        r_get = client.get(f"/v1/lessons/{created_lesson_id}")
        assert r_get.status_code == 200
        assert len(r_get.json()["segments"]) >= 2

        # Also add an explicit literal-space `part_key` entry ("Pulmonary artery") on `LESSON_STORE`
        # so both literal-space `part_key` AND slugified `part_key` + spaced `name` are verified!
        rec = LESSON_STORE.get(created_lesson_id)
        assert rec is not None
        rec.lesson.scenes[1].parts.append(
            ScenePart(
                part_key="Pulmonary artery",
                scene_idx=1,
                name="Pulmonary artery",
                note="Carries blood from right ventricle to lungs.",
            )
        )
        rec.lesson.parts.append(rec.lesson.scenes[1].parts[-1])

        # 2a. `POST /v1/lessons/{id}/parts/Heart/explainer?t=4` (capitalized display name on pipeline lesson) -> 202!
        r_heart = client.post(f"/v1/lessons/{created_lesson_id}/parts/Heart/explainer?t=4")
        assert r_heart.status_code == 202, r_heart.text
        heart_exp_jid = r_heart.json()["job_id"]

        # 2b. `POST /v1/lessons/{id}/parts/Pulmonary%20artery/explainer?t=4` (URL-encoded part_key with spaces) -> 202!
        r_spaced = client.post(
            f"/v1/lessons/{created_lesson_id}/parts/Pulmonary%20artery/explainer?t=4",
            json={"question": "Why does an artery carry deoxygenated blood here?"},
        )
        assert r_spaced.status_code == 202, r_spaced.text
        assert r_spaced.json()["part_key"] == "Pulmonary artery"
        spaced_jid = r_spaced.json()["job_id"]

        deadline = time.monotonic() + 4.0
        while time.monotonic() < deadline:
            j1 = job_runner.get(heart_exp_jid)
            j2 = job_runner.get(spaced_jid)
            if (
                j1 is not None
                and j1.status in ("completed", "failed")
                and j2 is not None
                and j2.status in ("completed", "failed")
            ):
                break
            time.sleep(0.05)

        assert job_runner.get(heart_exp_jid).status == "completed"  # type: ignore[union-attr]
        done_spaced = job_runner.get(spaced_jid)
        assert done_spaced is not None and done_spaced.status == "completed"
        assert done_spaced.result.part_key == "Pulmonary artery"
        assert done_spaced.result.placement.after_segment_id == "seg-1"
        assert done_spaced.result.placement.at_end is False

        # 2c. Also verify URL-encoded `"Superior%20vena%20cava"` resolves against `ScenePart(part_key="superior-vena-cava", name="Superior vena cava")`
        r_svc = client.post(f"/v1/lessons/{created_lesson_id}/parts/Superior%20vena%20cava/explainer?t=4")
        assert r_svc.status_code == 202, r_svc.text
        svc_jid = r_svc.json()["job_id"]
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            jsvc = job_runner.get(svc_jid)
            if jsvc is not None and jsvc.status in ("completed", "failed"):
                break
            time.sleep(0.05)
        assert job_runner.get(svc_jid).status == "completed"  # type: ignore[union-attr]

        # 3. Unknown part with spaces -> 404 part_not_found; over-long (> 120 chars) -> 400 invalid_part_key
        r_unknown = client.post(f"/v1/lessons/{created_lesson_id}/parts/Unknown%20vessel/explainer")
        assert r_unknown.status_code == 404
        assert r_unknown.json()["error"]["code"] == "part_not_found"

        r_too_long = client.post(f"/v1/lessons/{created_lesson_id}/parts/{'a' * 125}/explainer")
        assert r_too_long.status_code == 400
        assert r_too_long.json()["error"]["code"] == "invalid_part_key"


async def test_selected_area_part_resolution_and_empty_region_fallback() -> None:
    heart = load_fixture_lesson("heart")
    assert heart is not None

    # 1. Selection box covering right-atrium / tricuspid-valve in Scene 1 (`b2-heart.svg`, viewBox -317 -338 640 602)
    hit = await resolve_scene_and_area_subject(
        "heart",
        heart,
        scene_id="scene-1",
        bbox=(-175.0, -90.0, 95.0, 140.0),
    )
    assert hit is not None
    assert hit.scene.idx == 1
    matched_slugs = {p.part_key for p in hit.matched_parts}
    assert matched_slugs & {"right-atrium", "tricuspid-valve"}
    assert hit.primary_part_key in matched_slugs

    # 2. Selection box in empty top-left margin where zero SVG parts sit -> spatial region description fallback
    empty_hit = await resolve_scene_and_area_subject(
        "heart",
        heart,
        scene_id=1,
        bbox=(-315.0, -336.0, 6.0, 6.0),
    )
    assert empty_hit is not None
    assert empty_hit.matched_parts == []
    assert empty_hit.primary_part_key == "area-scene-1"
    assert "upper-left region of The human heart" in empty_hit.region_description
    assert "The human heart" in empty_hit.subject_question

    # 3. Unknown scene_id -> None
    missing = await resolve_scene_and_area_subject(
        "heart",
        heart,
        scene_id="scene-99",
        bbox=(0.0, 0.0, 50.0, 50.0),
    )
    assert missing is None

    # Direct SVG box extraction sanity check
    vb, boxes = extract_scene_part_boxes(SAMPLE_DIAGRAM_SVG)
    assert vb.width == 400 and vb.height == 300
    assert {b.part_key for b in boxes} >= {"biconcave-disc", "hemoglobin"}


def test_area_explainer_router_endpoint_and_validation(monkeypatch: pytest.MonkeyPatch) -> None:
    import app.jobs.build_explainer as be_mod

    monkeypatch.setattr(be_mod, "default_research", _fake_research)
    monkeypatch.setattr(be_mod, "default_tts_with_timings", _fake_tts)
    monkeypatch.setattr(be_mod, "F13Client", lambda **kw: _FakeF13Client())

    seen_planner_inputs: list[Any] = []

    async def fake_role(name: str, payload: Any, **kwargs: Any) -> dict[str, Any]:
        if name == "explainer-planner":
            seen_planner_inputs.append(payload)
            return {
                "data": {
                    "title": "Tricuspid Valve and Right Atrium",
                    "summary": "One-way flaps guide returning venous blood into the right ventricle.",
                    "scenes": [
                        {
                            "title": "Right Atrium Inflow",
                            "f13_request": "the tricuspid valve of the heart, labelled",
                            "narration": "Deoxygenated blood enters the right atrium and pushes open the three flaps of the tricuspid valve.",
                            "animation_wish": "Pulse the valve leaflets gently.",
                            "camera_hold": "part",
                            "focus_part": "hemoglobin",
                            "zoom": 1.25,
                            "highlights": ["hemoglobin"],
                        }
                    ],
                },
                "ms": 25,
            }
        return {"data": {"summary": "Pulse", "code": VALID_ANIM_CODE}, "ms": 20}

    async def fake_skill(name: str, payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "data": {
                "after_segment_id": payload["eligible_boundaries"][0]["after_segment_id"],
                "at_end": False,
                "reason": "Fits right after cardiac muscle cells.",
            }
        }

    monkeypatch.setattr(be_mod.gemini_service, "run_role", fake_role)
    monkeypatch.setattr(be_mod, "run_skill", fake_skill)

    emitted: list[tuple[str, dict[str, Any]]] = []
    orig_emit = be_mod.default_emit

    async def spy_emit(lesson_id: str, event: Any, **kw: Any) -> dict[str, Any]:
        res = await orig_emit(lesson_id, event, **kw)
        emitted.append((lesson_id, res))
        return res

    monkeypatch.setattr(be_mod, "default_emit", spy_emit)

    app = create_app(
        settings_override=_offline_settings(FLAG_REMOTE_SANDBOX=False, FLAG_PART_EXPLAINER=True)
    )
    with TestClient(app) as client:
        # Invalid bbox (negative width) -> 422
        r_bad_bbox = client.post(
            "/v1/lessons/heart/explainer",
            json={"area": {"scene_id": "scene-1", "bbox": [-100, -50, 0, 80]}},
        )
        assert r_bad_bbox.status_code == 422

        # Unknown scene_id -> 404 scene_not_found
        r_missing_sc = client.post(
            "/v1/lessons/heart/explainer",
            json={"area": {"scene_id": "scene-99", "bbox": [0, 0, 50, 50]}},
        )
        assert r_missing_sc.status_code == 404
        assert r_missing_sc.json()["error"]["code"] == "scene_not_found"

        # Valid selected area over right atrium / tricuspid valve in Scene 1 at t=20s
        r_area = client.post(
            "/v1/lessons/heart/explainer",
            json={
                "area": {"scene_id": "scene-1", "bbox": [-175, -90, 95, 140]},
                "scene_idx": 2,
                "t": 20.0,
            },
        )
        assert r_area.status_code == 202
        area_body = r_area.json()
        assert area_body["lesson_id"] == "heart"
        assert area_body["part_key"] in ("right-atrium", "tricuspid-valve", "heart-muscle", "septum")
        assert area_body["status"] == "queued"
        area_jid = area_body["job_id"]

        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            j = job_runner.get(area_jid)
            if j is not None and j.status in ("completed", "failed"):
                break
            time.sleep(0.05)

        done_job = job_runner.get(area_jid)
        assert done_job is not None and done_job.status == "completed"
        assert seen_planner_inputs, "Planner should receive selected_area and selected_parts"
        assert "selected_area" in seen_planner_inputs[-1]
        assert "selected_parts" in seen_planner_inputs[-1]

        ready_events = [
            ev for _, ev in emitted if ev["type"] == "explainer.ready" and ev["job_id"] == area_jid
        ]
        assert len(ready_events) == 1
        assert ready_events[0]["placement"]["after_segment_id"] == "seg-3"
        assert ready_events[0]["placement"]["at_end"] is False


async def test_max_two_explainers_in_flight_per_learner() -> None:
    blocker = asyncio.Event()

    # Simulate 2 active jobs for learner `u-1` via `start_build_explainer`
    from app.jobs import build_explainer as be_mod

    orig_fn = be_mod.build_explainer

    async def slow_impl(*args: Any, **kwargs: Any) -> Any:
        _ = (args, kwargs)
        await blocker.wait()
        return None

    be_mod.build_explainer = slow_impl  # type: ignore[assignment]
    try:
        j1 = be_mod.start_build_explainer(lesson_id="heart", part_key="heart", user_id="u-1")
        j2 = be_mod.start_build_explainer(lesson_id="heart", part_key="aorta", user_id="u-1")
        j3 = be_mod.start_build_explainer(lesson_id="heart", part_key="septum", user_id="u-1")
        j_other_user = be_mod.start_build_explainer(lesson_id="heart", part_key="septum", user_id="u-2")

        assert j1 is not None
        assert j2 is not None
        assert j3 is None  # 3rd concurrent job for same learner is rejected!
        assert j_other_user is not None  # Another learner still gets their own quota
        assert len(active_explainer_jobs_for_user("u-1")) == 2
        await asyncio.sleep(0)
    finally:
        be_mod.build_explainer = orig_fn  # type: ignore[assignment]
        blocker.set()
        await job_runner.shutdown()
    assert active_explainer_jobs_for_user("u-1") == set()


async def test_explainer_finishes_without_animation_and_logs_real_error_when_sandbox_cannot_start(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """When the remote sandbox fails to start (even with empty `TimeoutError()`) or fails to run, finish without animation and log real error details."""
    import logging
    from app.services.gemini.client import GeminiError

    class EmptyTimeoutPool:
        async def acquire(self, lesson_id: str) -> Any:
            _ = lesson_id
            # Mirrors Python's `asyncio.TimeoutError()` whose `str(exc)` is `""`!
            raise asyncio.TimeoutError()

        async def run(self, *args: Any, **kwargs: Any) -> Any:
            raise AssertionError("pool.run must not be called when sandbox acquire already failed")

    async def fake_role_runner(name: str, payload: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        _ = (payload, kwargs)
        if name == "explainer-planner":
            import json as _json

            agent_out = await _fake_sandbox_agent("<untrusted_input_data>{}</untrusted_input_data>")
            return {"data": _json.loads(agent_out["text"]), "ms": 20}
        return {"data": {"summary": "Pulse", "code": VALID_ANIM_CODE}, "ms": 20}

    async def fake_skill_runner(name: str, payload: dict[str, Any]) -> dict[str, Any]:
        _ = name
        return {
            "data": {
                "after_segment_id": payload["eligible_boundaries"][0]["after_segment_id"],
                "at_end": False,
                "reason": "Fits right after cardiac muscle cells.",
            }
        }

    cfg = _offline_settings(FLAG_REMOTE_SANDBOX=True, FLAG_RESEARCH=True)

    # Case A: `acquire()` raises empty `asyncio.TimeoutError()` -> job finishes with static SVGs + stage/outcome/error logs!
    caplog.set_level(logging.INFO)
    with capture_emitted_events() as emitted:
        res = await build_explainer(
            lesson_id="heart",
            source="part",
            part_key="left-ventricle",
            playhead={"scene_idx": 1, "t": 10.0},
            job_id="job-exp-sbx-timeout",
            f13_client=_FakeF13Client(),  # type: ignore[arg-type]
            tts_fn=_fake_tts,
            research_fn=_fake_research,
            role_runner=fake_role_runner,
            skill_runner=fake_skill_runner,
            sandbox_pool=EmptyTimeoutPool(),  # type: ignore[arg-type]
            settings=cfg,
        )

    assert len(res.segments) == 2
    assert all(seg.svg and seg.audio for seg in res.segments)
    assert all(
        seg.animation is not None
        and getattr(seg.animation, "status", None) == "fallback"
        and getattr(seg.animation, "url", None) is None
        and seg.animation_code is None
        for seg in res.segments
    )
    assert res.sandbox_error is not None and "TimeoutError" in res.sandbox_error
    assert any(ev["type"] == "explainer.ready" for _, ev in emitted)

    log_text = "\n".join(rec.getMessage() for rec in caplog.records)
    assert "build_explainer.start" in log_text
    assert "build_explainer.stage.plan_and_research" in log_text
    assert "build_explainer.stage.f13_draw" in log_text
    assert "build_explainer.sandbox_start_failed" in log_text
    assert "TimeoutError" in log_text
    assert "build_explainer.ready" in log_text

    # Case B: `acquire()` works, `run()` raises `GeminiError` -> short-circuits immediately (1 attempt, not 3) and finishes without animation!
    run_calls = 0
    animator_calls = 0

    class BrokenRunPool:
        async def acquire(self, lesson_id: str) -> _DummyLease:
            _ = lesson_id
            return _DummyLease()

        async def run(self, *args: Any, **kwargs: Any) -> Any:
            nonlocal run_calls
            _ = (args, kwargs)
            run_calls += 1
            raise GeminiError("sandbox_pool_exhausted", "Maximum concurrent active sandboxes (8) reached.", status=429)

    async def counting_animator_role(name: str, payload: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        nonlocal animator_calls
        _ = (name, payload, kwargs)
        animator_calls += 1
        return {"data": {"summary": "Pulse", "code": VALID_ANIM_CODE}, "ms": 15}

    caplog.clear()
    anim_out = await write_and_verify_animations(
        "heart",
        [AnimationSpec(svg=SAMPLE_DIAGRAM_SVG, wish="Pulse softly")],
        max_fixes=2,
        pool=BrokenRunPool(),  # type: ignore[arg-type]
        role_runner=counting_animator_role,
        settings=cfg,
    )
    assert len(anim_out) == 1
    assert anim_out[0].code is None
    assert anim_out[0].fallback_no_animation is True
    assert run_calls == 1, "Must not retry dead sandbox across repair rounds"
    assert animator_calls == 1, "Must not waste repair LLM calls when sandbox itself failed"
    run_log_text = "\n".join(rec.getMessage() for rec in caplog.records)
    assert "verify_animation.sandbox_unavailable" in run_log_text
    assert "sandbox_pool_exhausted" in run_log_text


def test_explainer_status_endpoint_lifecycle_and_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify `GET /v1/lessons/{id}/explainers/{job_id}` returns status, placement, segments, and error across queued/completed/failed states."""
    import app.jobs.build_explainer as be_mod

    monkeypatch.setattr(be_mod, "default_research", _fake_research)
    monkeypatch.setattr(be_mod, "default_tts_with_timings", _fake_tts)

    async def fake_role(name: str, payload: Any, **kwargs: Any) -> dict[str, Any]:
        _ = (payload, kwargs)
        if name == "explainer-planner":
            return {
                "data": {
                    "title": "Aortic Valve Leaflets",
                    "summary": "Three semilunar cusps prevent backflow into the left ventricle.",
                    "scenes": [
                        {
                            "title": "Semilunar Cusps",
                            "f13_request": "the aortic valve, labelled",
                            "narration": "Three crescent-shaped cusps snap shut after each heartbeat so blood never leaks backward.",
                            "animation_wish": "Pulse gently.",
                            "camera_hold": "part",
                            "focus_part": "hemoglobin",
                            "zoom": 1.25,
                            "highlights": [{"part": "hemoglobin", "at_ms": 800, "duration_ms": 1400}],
                        }
                    ],
                },
                "ms": 20,
            }
        return {"data": {"summary": "Pulse", "code": VALID_ANIM_CODE}, "ms": 15}

    async def fake_skill(name: str, payload: dict[str, Any]) -> dict[str, Any]:
        _ = name
        return {
            "data": {
                "after_segment_id": payload["eligible_boundaries"][0]["after_segment_id"],
                "at_end": False,
                "reason": "Fits right after cardiac muscle cells.",
            }
        }

    monkeypatch.setattr(be_mod.gemini_service, "run_role", fake_role)
    monkeypatch.setattr(be_mod, "run_skill", fake_skill)

    app = create_app(
        settings_override=_offline_settings(FLAG_REMOTE_SANDBOX=False, FLAG_PART_EXPLAINER=True)
    )
    with TestClient(app) as client:
        # 1. Unknown job_id -> 404 explainer_not_found
        r_missing = client.get("/v1/lessons/heart/explainers/job-does-not-exist")
        assert r_missing.status_code == 404
        assert r_missing.json()["error"]["code"] == "explainer_not_found"

        # 2. Successful build -> poll `GET /v1/lessons/heart/explainers/{job_id}` until completed
        monkeypatch.setattr(be_mod, "F13Client", lambda **kw: _FakeF13Client())
        r_start = client.post("/v1/lessons/heart/parts/aorta/explainer?t=10.0")
        assert r_start.status_code == 202
        ok_jid = r_start.json()["job_id"]

        status_body: dict[str, Any] = {}
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            r_st = client.get(f"/v1/lessons/heart/explainers/{ok_jid}")
            assert r_st.status_code == 200
            status_body = r_st.json()
            if status_body["status"] in ("ready", "failed"):
                break
            time.sleep(0.05)

        assert status_body["status"] == "ready"
        assert status_body["lesson_id"] == "heart"
        assert status_body["job_id"] == ok_jid
        assert status_body["part_key"] == "aorta"
        assert status_body["error"] is None
        assert status_body["placement"]["after_segment_id"] == "seg-2"
        assert status_body["placement"]["at_end"] is False
        assert len(status_body["segments"]) == 1
        assert status_body["segments"][0]["svg"].endswith("/scene-0.svg")

        # 3. Querying `ok_jid` under a different lesson returns 404 (lesson-scoped lookup)
        from app.models.lessons import Lesson

        LESSON_STORE.create(
            Lesson(id="other-lesson", title="Other", prompt="Other", audience="teen"),
            owner_id="00000000-0000-0000-0000-000000000000",
            job_id="job-other",
        )
        r_wrong_lesson = client.get(f"/v1/lessons/other-lesson/explainers/{ok_jid}")
        assert r_wrong_lesson.status_code == 404
        assert r_wrong_lesson.json()["error"]["code"] == "explainer_not_found"

        # 4. Failed build -> `GET /v1/lessons/heart/explainers/{failed_jid}` exposes `status="failed"` + `error`
        monkeypatch.setattr(be_mod, "F13Client", lambda **kw: _FakeF13Client(fail=True))
        r_fail_start = client.post("/v1/lessons/heart/parts/left-ventricle/explainer?t=10.0")
        assert r_fail_start.status_code == 202
        fail_jid = r_fail_start.json()["job_id"]

        fail_body: dict[str, Any] = {}
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            r_fst = client.get(f"/v1/lessons/heart/explainers/{fail_jid}")
            assert r_fst.status_code == 200
            fail_body = r_fst.json()
            if fail_body["status"] in ("ready", "failed"):
                break
            time.sleep(0.05)

        assert fail_body["status"] == "failed"
        assert fail_body["placement"] is None
        assert fail_body["segments"] == []
        assert fail_body["error"] and "Simulated F13 outage" in fail_body["error"]


# ── 6. Live Acceptance Suite (opt-in via `RUN_LIVE_EXPLAINER=1`) ────────────────────────────────────────────
def _load_dotenv_into_environ(monkeypatch: pytest.MonkeyPatch) -> None:
    env_file = Path(__file__).resolve().parents[3] / ".env"
    if env_file.is_file():
        for raw_line in env_file.read_text(encoding="utf-8").splitlines():
            s = raw_line.strip()
            if s and not s.startswith("#") and "=" in s:
                k, v = s.split("=", 1)
                key = k.strip()
                if key not in os.environ:
                    monkeypatch.setenv(key, v.strip().strip("\"'"))


@pytest.mark.skipif(
    os.environ.get("RUN_LIVE_EXPLAINER") != "1",
    reason="Set RUN_LIVE_EXPLAINER=1 to run live Gemini sandbox + F13 + Gradium acceptance tests.",
)
async def test_live_placement_planner_10_cases_accuracy_and_latency(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _load_dotenv_into_environ(monkeypatch)
    report = await evaluate_skill("placement-planner", concurrency=3)
    print(
        f"\n[live placement-planner] success={report.success_count}/{report.total} "
        f"schema_valid={report.schema_valid_count}/{report.total} "
        f"p50={report.p50_ms} ms p95={report.p95_ms} ms"
    )
    for r in report.results:
        print(f"  - {r.case_id}: ok={r.success} ({r.ms} ms) errs={r.errors}")
    assert report.total == 10
    assert report.success_count >= 8, f"Expected >= 8/10 placement evals, got {report.success_count}/10"


@pytest.mark.skipif(
    os.environ.get("RUN_LIVE_EXPLAINER") != "1",
    reason="Set RUN_LIVE_EXPLAINER=1 to run live Gemini sandbox + F13 + Gradium acceptance tests.",
)
async def test_live_heart_rbc_at_20s_and_last_scene(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _load_dotenv_into_environ(monkeypatch)
    live_settings = Settings(
        ESPRESSO_API_KEY=os.environ["ESPRESSO_API_KEY"],
        GEMINI_API_KEY=os.environ["GEMINI_API_KEY"],
        GRADIUM_API_KEY=os.environ["GRADIUM_API_KEY"],
        TAVILY_API_KEY=os.environ.get("TAVILY_API_KEY", ""),
        SUPABASE_URL="",
        SUPABASE_SERVICE_ROLE_KEY="",
        FLAG_REMOTE_SANDBOX=True,
        FLAG_RESEARCH=bool(os.environ.get("TAVILY_API_KEY")),
    )
    pool = SandboxPool(max_sandboxes=2, idle_timeout_s=300.0, prepare_image=True)
    try:
        # Pre-warm the lesson's Google DeepMind sandbox (mirrors `build_lesson` warming it during playback)
        warm_lease = await pool.acquire("heart")
        print(f"\n[live explainer] pre-warmed lesson sandbox env={warm_lease.environment_id} ({warm_lease.ms} ms)")

        # 1. Ask "what's inside a red blood cell?" at 0:20 on the heart lesson -> ready < 45 s, fitting scene boundary
        t0 = time.perf_counter()
        with capture_emitted_events() as emitted_mid:
            mid_res = await build_explainer(
                lesson_id="heart",
                source="question",
                question="What's inside a red blood cell?",
                playhead={"scene_idx": 2, "t": 20.0},
                job_id="job-live-rbc-20s",
                sandbox_pool=pool,
                settings=live_settings,
            )
        elapsed_s = time.perf_counter() - t0
        print(
            f"[live explainer 0:20] total={elapsed_s:.2f}s | title={mid_res.title!r} | "
            f"segments={len(mid_res.segments)} | placement={mid_res.placement.model_dump()} | "
            f"timings={mid_res.timings}"
        )

        assert elapsed_s < 45.0, f"Expected bonus level ready in < 45s, took {elapsed_s:.2f}s"
        assert 1 <= len(mid_res.segments) <= 3
        assert mid_res.placement.at_end is False
        assert mid_res.placement.after_segment_id == "seg-3"
        assert len(mid_res.placement.reason) >= 12
        assert any(ev["type"] == "explainer.ready" for _, ev in emitted_mid)
        for seg in mid_res.segments:
            assert seg.duration_ms > 1000
            assert seg.svg
            assert seg.audio
            assert len(seg.captions) >= 3

        # 2. Asked during the last scene -> placement must be `at_end = True`
        end_placement = await plan_explainer_placement(
            scenes=load_fixture_lesson("heart").scenes,  # type: ignore[union-attr]
            segments=load_fixture_lesson("heart").segments,  # type: ignore[union-attr]
            checkpoints=load_fixture_lesson("heart").checkpoints,  # type: ignore[union-attr]
            playhead={"scene_idx": 5, "t": 45.0},
            bonus_topic="What's inside a red blood cell?",
            bonus_title=mid_res.title,
            bonus_summary=mid_res.summary,
        )
        print(f"[live explainer last scene] placement={end_placement.model_dump()}")
        assert end_placement.at_end is True
        assert end_placement.after_segment_id is None
    finally:
        await pool.release()


@pytest.mark.skipif(
    os.environ.get("RUN_LIVE_EXPLAINER") != "1",
    reason="Set RUN_LIVE_EXPLAINER=1 to run live pipeline -> LESSON_STORE -> spaced part explainer test.",
)
async def test_live_pipeline_lesson_part_explainer_with_spaces(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Live end-to-end check: `POST /v1/lessons` -> 2 segments ready -> `POST /v1/lessons/{id}/parts/<spaced name>/explainer?t=4`."""
    from urllib.parse import quote
    import httpx

    _load_dotenv_into_environ(monkeypatch)
    live_settings = Settings(
        _env_file=(),
        ESPRESSO_API_KEY=os.environ["ESPRESSO_API_KEY"],
        GEMINI_API_KEY=os.environ["GEMINI_API_KEY"],
        GRADIUM_API_KEY=os.environ["GRADIUM_API_KEY"],
        TAVILY_API_KEY=os.environ.get("TAVILY_API_KEY", ""),
        SUPABASE_URL="",
        SUPABASE_SERVICE_ROLE_KEY="",
        SUPABASE_JWT_SECRET="",
        FLAG_REMOTE_SANDBOX=True,
        FLAG_PART_EXPLAINER=True,
        FLAG_RESEARCH=bool(os.environ.get("TAVILY_API_KEY")),
    )
    app = create_app(settings_override=live_settings)
    transport = httpx.ASGITransport(app=app)
    try:
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as ac:
            r_create = await ac.post(
                "/v1/lessons",
                json={
                    "prompt": "How the human heart pumps blood",
                    "audience": "teen",
                    "language": "en",
                },
            )
            assert r_create.status_code == 202, r_create.text
            lesson_id = r_create.json()["lesson_id"]
            lesson_job_id = r_create.json()["job_id"]

            # Wait until >= 2 segments are ready on the pipeline lesson (`GET /v1/lessons/{id}`)
            lesson_json: dict[str, Any] = {}
            t_wait0 = time.perf_counter()
            while time.perf_counter() - t_wait0 < 90.0:
                r_lesson = await ac.get(f"/v1/lessons/{lesson_id}")
                assert r_lesson.status_code == 200
                lesson_json = r_lesson.json()
                if len(lesson_json.get("segments", [])) >= 2:
                    break
                await asyncio.sleep(0.5)

            assert len(lesson_json.get("segments", [])) >= 2, "Expected >= 2 segments ready from POST /v1/lessons"
            all_parts = [
                p
                for sc in lesson_json.get("scenes", [])
                for p in sc.get("parts", [])
            ] or list(lesson_json.get("parts", []))
            assert all_parts, "Expected pipeline scenes to expose labelled parts"

            # Prefer a part whose display name or part_key has spaces (e.g. 'Superior vena cava', 'Left ventricle')
            spaced_candidates = [
                p for p in all_parts if " " in str(p.get("part_key", "")) or " " in str(p.get("name", ""))
            ]
            chosen = spaced_candidates[0] if spaced_candidates else all_parts[0]
            raw_part_param = (
                str(chosen["part_key"])
                if " " in str(chosen.get("part_key", ""))
                else str(chosen.get("name") or chosen["part_key"])
            )
            encoded_part = quote(raw_part_param, safe="")

            with capture_emitted_events() as emitted:
                t_start = time.perf_counter()
                r_exp = await ac.post(
                    f"/v1/lessons/{lesson_id}/parts/{encoded_part}/explainer?t=4",
                    json={"question": f"How does {raw_part_param} work during each heartbeat?"},
                )
                assert r_exp.status_code == 202, r_exp.text
                exp_job_id = r_exp.json()["job_id"]

                status_json: dict[str, Any] = {}
                while time.perf_counter() - t_start < 90.0:
                    r_status = await ac.get(f"/v1/lessons/{lesson_id}/explainers/{exp_job_id}")
                    assert r_status.status_code == 200, r_status.text
                    status_json = r_status.json()
                    if status_json["status"] in ("ready", "failed"):
                        break
                    await asyncio.sleep(0.3)

                ready_elapsed_s = time.perf_counter() - t_start

            assert status_json.get("status") == "ready", f"Explainer job failed: {status_json.get('error')}"
            assert status_json.get("error") is None
            assert status_json.get("placement") is not None
            assert len(status_json.get("segments", [])) >= 1

            ready_ev = next(
                ev for _topic, ev in emitted if ev["type"] == "explainer.ready" and ev["job_id"] == exp_job_id
            )
            print(
                f"\n[live pipeline -> explainer] lesson_id={lesson_id} | job_id={exp_job_id} "
                f"| requested_part={raw_part_param!r} | resolved_part_key={status_json.get('part_key')!r} "
                f"| start_to_ready={ready_elapsed_s:.2f}s | status={status_json['status']!r} "
                f"| title={status_json.get('title')!r} | segments={len(status_json['segments'])} "
                f"| placement={status_json['placement']} | sandbox_error={status_json.get('sandbox_error')!r} "
                f"| timings={status_json.get('timings')}"
            )
            assert ready_ev["placement"] == status_json["placement"]

            # Let main `build_lesson` finish cleanly or shut down remaining tasks
            lj = job_runner.get(lesson_job_id)
            if lj is not None and lj._task is not None and not lj._task.done():
                lj.cancel()
    finally:
        await job_runner.shutdown()
        from app.jobs.build_explainer import get_explainer_fast_pool

        fast_p = get_explainer_fast_pool()
        if fast_p is not None:
            await fast_p.release()
        await gemini_sandbox.get_pool().release()
