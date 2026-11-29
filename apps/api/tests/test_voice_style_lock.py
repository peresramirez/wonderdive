"""Tests for Issue #96: lesson-wide voice + visual style lock, prepared-answer TTS cache, and no silent sections."""
from __future__ import annotations

import asyncio
import inspect
import json
import time
from typing import Any

import pytest

import app.core.config as config_module
from app.core.config import FLAG_NAMES, Settings
from app.core.jobs import job_runner
from app.core.security import reset_rate_limits
from app.jobs.audit_audio import audit_lesson_audio, main as audit_audio_main
from app.jobs.build_explainer import (
    ExplainerBuildResult,
    ExplainerPlacement,
    build_explainer,
    reset_explainer_state,
    store_local_explainer_asset,
)
from app.jobs.build_lesson import LESSON_STORE, PipelineDeps, run_build_lesson
from app.jobs.lanes import LessonLanes
from app.models.lessons import (
    CameraSpec,
    Checkpoint,
    Lesson,
    LessonCreateRequest,
    LessonPresentationProfile,
    Scene,
    ScenePart,
    SegmentManifest,
)
from app.services.f13.client import DrawResult, Part
import app.services.gemini as gemini_service
from app.services.gemini import sandbox as gemini_sandbox
from app.services.gradium import (
    GradiumError,
    GradiumService,
    SessionPool,
    SynthesizedSpeech,
    TTSCache,
    WordTiming,
    build_presentation_profile,
    clear_cache as clear_gradium_cache,
    f13_style_instructions,
    format_prepared_part_spoken_text,
    get_cached_spoken_speech,
    get_session_pool,
    lesson_voice_profile,
    resolve_lesson_presentation_profile,
    spoken_audio_id,
    synthesize_quiz_narration,
    voice_for_language,
)
from app.services.supabase import lessons as sb_lessons, reset_supabase_clients
from app.services.supabase.realtime import capture_emitted_events
from app.services.tavily import ResearchOutput
from app.services.tavily.cache import LESSON_CACHE
from app.skills import SkillRunResult, clear_skill_cache

VALID_WAV_BYTES = (
    b"RIFF"
    + (36 + 960).to_bytes(4, "little")
    + b"WAVEfmt "
    + (16).to_bytes(4, "little")
    + (1).to_bytes(2, "little")
    + (1).to_bytes(2, "little")
    + (24000).to_bytes(4, "little")
    + (48000).to_bytes(4, "little")
    + (2).to_bytes(2, "little")
    + (16).to_bytes(2, "little")
    + b"data"
    + (960).to_bytes(4, "little")
    + (b"\x01\x00" * 480)
)

SAMPLE_HEART_SVG = """\
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 480" width="640" height="480">
  <rect data-role="background" width="640" height="480" fill="#ffffff"/>
  <g data-part="left-ventricle"><!--Left ventricle--><rect x="270" y="210" width="80" height="100" fill="#e63946"/></g>
  <g data-part="aorta"><!--Aorta--><rect x="300" y="80" width="40" height="110" fill="#d62828"/></g>
  <g data-label="left-ventricle"><text x="370" y="250" data-role="label">Left ventricle</text></g>
  <g data-label="aorta"><text x="360" y="120" data-role="label">Aorta</text></g>
</svg>
"""

_UNIT_ENV_KEYS: tuple[str, ...] = (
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
        "FLAG_PHOTO_REVEAL": True,
        "FLAG_QUIZ": True,
    }
    defaults.update(overrides)
    return Settings(**defaults)


async def _reset_state() -> None:
    await job_runner.shutdown()
    job_runner.clear()
    LESSON_STORE.clear()
    reset_explainer_state()
    clear_skill_cache()
    reset_rate_limits()
    reset_supabase_clients()
    gemini_service.reset_clients()
    maybe_pool = gemini_sandbox.reset_pool()
    if inspect.isawaitable(maybe_pool):
        await maybe_pool
    clear_gradium_cache()
    get_session_pool().reset_stats()
    LESSON_CACHE.clear()


@pytest.fixture(autouse=True)
async def _isolated_state(monkeypatch: pytest.MonkeyPatch) -> Any:
    monkeypatch.setattr(config_module, "DEFAULT_ENV_FILES", ())
    monkeypatch.setenv("LESSON_TTS_RETRY_BASE_S", "0.01")
    monkeypatch.setenv("EXPLAINER_TTS_RETRY_BASE_S", "0.01")
    for key in _UNIT_ENV_KEYS:
        monkeypatch.delenv(key, raising=False)
    await _reset_state()
    yield
    await _reset_state()


class _RecordingF13Client:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    async def draw(
        self,
        request: str,
        *,
        labels: bool = False,
        photo: bool = False,
        language: str = "en",
    ) -> DrawResult:
        self.calls.append(
            {
                "request": request,
                "labels": labels,
                "photo": photo,
                "language": language,
            }
        )
        return DrawResult(
            request=request,
            svg=SAMPLE_HEART_SVG,
            kind="diagram",
            ms=12,
            labels=["Left ventricle", "Aorta"],
            parts=[Part(id=0, name="Left ventricle"), Part(id=1, name="Aorta")],
            photo_png=(b"\x89PNG\r\n\x1a\n" if photo else None),
        )


def _make_sample_lesson(
    lesson_id: str = "lesson-style-lock-96",
    *,
    language: str = "es",
    audience: str = "kid",
    style: str = "photo",
    voice_id: str | None = "custom-locked-voice-es-96",
    speaking_rate: float | None = 0.94,
) -> Lesson:
    profile = build_presentation_profile(
        language=language,
        audience=audience,  # type: ignore[arg-type]
        visual_style=style,  # type: ignore[arg-type]
        voice_id=voice_id,
        speaking_rate=speaking_rate,
    )
    parts = [
        ScenePart(
            part_key="left-ventricle",
            scene_idx=0,
            name="Ventrículo izquierdo",
            note="Bombea sangre rica en oxígeno hacia la aorta para todo el cuerpo.",
            has_explainer=False,
        ),
        ScenePart(
            part_key="aorta",
            scene_idx=0,
            name="Aorta",
            note="La arteria principal que lleva sangre oxigenada desde el corazón.",
            has_explainer=False,
        ),
    ]
    scenes = [
        Scene(
            idx=0,
            title="El corazón como bomba",
            f13_request="the human heart chambers, labelled",
            svg_url=f"/v1/lessons/{lesson_id}/assets/scenes/0.svg",
            dive_into="left-ventricle",
            narration="El corazón impulsa sangre hacia todo tu cuerpo.",
            audio_url=f"/v1/lessons/{lesson_id}/assets/audio/seg-0.wav",
            parts=parts,
        ),
        Scene(
            idx=1,
            title="La pared muscular",
            f13_request="cross-section of the heart wall, labelled",
            svg_url=f"/v1/lessons/{lesson_id}/assets/scenes/1.svg",
            dive_into=None,
            narration="El miocardio se contrae con fuerza rítmica.",
            audio_url=f"/v1/lessons/{lesson_id}/assets/audio/seg-1.wav",
            parts=[],
        ),
    ]
    segments = [
        SegmentManifest(
            id="seg-0",
            idx=0,
            scene=0,
            start_ms=0,
            duration_ms=6000,
            status="ready",
            narration="El corazón impulsa sangre hacia todo tu cuerpo.",
            svg=f"/v1/lessons/{lesson_id}/assets/scenes/0.svg",
            audio=f"/v1/lessons/{lesson_id}/assets/audio/seg-0.wav",
            camera=CameraSpec(hold="full", push_to="part:left-ventricle", dive_at_end=True, zoom=1.2),
        ),
        SegmentManifest(
            id="seg-1",
            idx=1,
            scene=1,
            start_ms=6000,
            duration_ms=6000,
            status="ready",
            narration="El miocardio se contrae con fuerza rítmica.",
            svg=f"/v1/lessons/{lesson_id}/assets/scenes/1.svg",
            audio=f"/v1/lessons/{lesson_id}/assets/audio/seg-1.wav",
            camera=CameraSpec(hold="full"),
        ),
    ]
    checkpoints = [
        Checkpoint(
            quiz_id="quiz-es-1",
            after_scene=1,
            after_segment=1,
            about_scene=0,
            kind="multiple_choice",
            question="¿Qué cavidad impulsa sangre hacia la aorta?",
            options=["Ventrículo izquierdo", "Aurícula derecha"],
            points=10,
        )
    ]
    return Lesson(
        id=lesson_id,
        title="Cómo late el corazón",
        prompt="Cómo bombea sangre el corazón",
        audience=audience,  # type: ignore[arg-type]
        style=style,  # type: ignore[arg-type]
        language=language,
        voice_id=profile.voice_id,
        speaking_rate=profile.speaking_rate,
        presentation_profile=profile,
        status="ready",
        scenes=scenes,
        segments=segments,
        parts=parts,
        checkpoints=checkpoints,
    )


# ── 1. Presentation profile persistence in LESSON_STORE & Supabase repository ───────────────────────────────


async def test_presentation_profile_persisted_in_lesson_store_and_supabase_repository() -> None:
    lesson = _make_sample_lesson(
        "lesson-persist-96",
        language="es",
        audience="kid",
        style="photo",
        voice_id="custom-locked-voice-es-96",
        speaking_rate=0.92,
    )
    rec = LESSON_STORE.create(lesson, owner_id="user-1", job_id="job-1")
    stored = LESSON_STORE.get_presentation_profile("lesson-persist-96")
    assert stored is not None
    assert stored == LessonPresentationProfile(
        voice_id="custom-locked-voice-es-96",
        language="es",
        audience="kid",
        visual_style="photo",
        speaking_rate=0.92,
    )
    assert rec.timings["voice_id"] == "custom-locked-voice-es-96"
    assert rec.timings["visual_style"] == "photo"
    assert rec.timings["presentation_profile"]["speaking_rate"] == 0.92

    # Even if downstream callers pass generic English/teen defaults without an override, the locked voice wins:
    resolved = resolve_lesson_presentation_profile(rec.lesson, stored_meta=rec.timings)
    assert resolved.voice_id == "custom-locked-voice-es-96"
    assert resolved.visual_style == "photo"
    assert resolved.language == "es"
    assert resolved.audience == "kid"
    assert resolved.speaking_rate == 0.92

    # Verify the ADK / route helper `lesson_voice_profile(lesson) -> (voice_id, language, audience, visual_style)`:
    assert lesson_voice_profile(rec.lesson) == (
        "custom-locked-voice-es-96",
        "es",
        "kid",
        "photo",
    )
    assert lesson_voice_profile("lesson-persist-96") == (
        "custom-locked-voice-es-96",
        "es",
        "kid",
        "photo",
    )
    assert lesson_voice_profile(
        {"id": "lesson-persist-96", "language": "es", "audience": "kid", "style": "photo"}
    ) == (
        "custom-locked-voice-es-96",
        "es",
        "kid",
        "photo",
    )

    # Verify Supabase `LessonsRepository.get_lesson` reconstructs the locked profile from `public.jobs`:
    class _FakeQuery:
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self._rows = rows

        def select(self, *_a: Any, **_k: Any) -> _FakeQuery:
            return self

        def eq(self, *_a: Any, **_k: Any) -> _FakeQuery:
            return self

        def in_(self, *_a: Any, **_k: Any) -> _FakeQuery:
            return self

        def is_(self, *_a: Any, **_k: Any) -> _FakeQuery:
            return self

        def order(self, *_a: Any, **_k: Any) -> _FakeQuery:
            return self

        def limit(self, *_a: Any, **_k: Any) -> _FakeQuery:
            return self

        async def execute(self) -> Any:
            class _R:
                data = self._rows

            return _R()

    class _FakeSupabaseClient:
        def table(self, name: str) -> _FakeQuery:
            if name == "lessons":
                return _FakeQuery(
                    [
                        {
                            "id": "lesson-db-96",
                            "owner_id": "user-1",
                            "title": "Cómo late el corazón",
                            "prompt": "Cómo bombea sangre el corazón",
                            "audience": "kid",
                            "style": "photo",
                            "language": "es",
                            "status": "ready",
                            "visibility": "private",
                        }
                    ]
                )
            if name == "jobs":
                return _FakeQuery(
                    [
                        {
                            "input": {
                                "presentation_profile": {
                                    "voice_id": "custom-db-voice-96",
                                    "language": "es",
                                    "audience": "kid",
                                    "visual_style": "photo",
                                    "speaking_rate": 0.92,
                                }
                            },
                            "output": {},
                            "timings": {},
                        }
                    ]
                )
            return _FakeQuery([])

    db_lesson = await sb_lessons.get_lesson(
        "lesson-db-96",
        sign_urls=False,
        client=_FakeSupabaseClient(),
    )
    assert db_lesson is not None
    assert db_lesson.voice_id == "custom-db-voice-96"
    assert db_lesson.speaking_rate == 0.92
    assert db_lesson.presentation_profile is not None
    assert db_lesson.presentation_profile.voice_id == "custom-db-voice-96"
    assert db_lesson.presentation_profile.visual_style == "photo"
    assert db_lesson.presentation_profile.language == "es"
    assert db_lesson.presentation_profile.audience == "kid"


# ── 2. Dive-in, ✨ created dive-in, bonus level & quiz narration all share voice + visual style ──────────────


async def test_dive_in_created_dive_in_bonus_level_and_quiz_use_locked_voice_and_style() -> None:
    lesson = _make_sample_lesson(
        "lesson-all-modes-96",
        language="es",
        audience="kid",
        style="photo",
        voice_id="locked-voice-96-es",
        speaking_rate=0.95,
    )
    LESSON_STORE.create(lesson, owner_id="user-96", job_id="job-main-96")
    LESSON_STORE.put_asset(lesson.id, "scenes/0.svg", SAMPLE_HEART_SVG.encode("utf-8"), "image/svg+xml")
    LESSON_STORE.put_asset(lesson.id, "scenes/1.svg", SAMPLE_HEART_SVG.encode("utf-8"), "image/svg+xml")
    LESSON_STORE.put_asset(lesson.id, "audio/seg-0.wav", VALID_WAV_BYTES, "audio/wav")
    LESSON_STORE.put_asset(lesson.id, "audio/seg-1.wav", VALID_WAV_BYTES, "audio/wav")

    tts_calls: list[dict[str, Any]] = []
    planner_payloads: list[dict[str, Any]] = []
    f13_client = _RecordingF13Client()

    async def recording_tts(
        text: str,
        *,
        voice_id: str | None = None,
        language: str | None = None,
        audience: str = "teen",
        speaking_rate: float | None = None,
    ) -> SynthesizedSpeech:
        tts_calls.append(
            {
                "text": text,
                "voice_id": voice_id,
                "language": language,
                "audience": audience,
                "speaking_rate": speaking_rate,
            }
        )
        return SynthesizedSpeech(
            audio=VALID_WAV_BYTES,
            duration=3.2,
            voice_id=voice_id or "unexpected-default",
            format="wav",
            sample_rate=24000,
            timings=(WordTiming(text="Hola", start_s=0.0, stop_s=0.4),),
        )

    async def fake_role_runner(name: str, payload: dict[str, Any], **_kw: Any) -> dict[str, Any]:
        if name == "explainer-planner":
            planner_payloads.append(dict(payload))
            return {
                "data": {
                    "title": "Exploración profunda",
                    "summary": "Detalle del ventrículo y su pared muscular.",
                    "scenes": [
                        {
                            "title": "Pared ventricular",
                            "f13_request": "cross-section of the left ventricle wall, labelled",
                            "narration": "La pared muscular empuja la sangre con fuerza hacia la aorta.",
                            "animation_wish": "none",
                            "camera_hold": "full",
                            "focus_part": "left-ventricle",
                            "zoom": 1.2,
                            "highlights": [{"part": "left-ventricle", "at_ms": 600, "duration_ms": 1200}],
                        }
                    ],
                },
                "ms": 20,
            }
        return {"data": {"summary": "Static", "code": ""}, "ms": 10}

    async def fake_skill_runner(name: str, payload: dict[str, Any]) -> dict[str, Any]:
        assert name == "placement-planner"
        eligible = payload.get("eligible_boundaries") or []
        if eligible:
            return {
                "data": {
                    "after_segment_id": eligible[0]["after_segment_id"],
                    "at_end": False,
                    "reason": "Encaja después de la primera escena.",
                }
            }
        return {"data": {"after_segment_id": None, "at_end": True, "reason": "Al final."}}

    async def fake_research(query: str, *_a: Any, **_kw: Any) -> dict[str, Any]:
        return {
            "facts": [{"text": f"Dato verificado para {query}", "source_url": "https://medlineplus.gov/heart.html"}],
            "sources": [{"url": "https://medlineplus.gov/heart.html", "title": "MedlinePlus", "snippet": "Corazón"}],
        }

    async def fake_translator(strings: list[str], target_language: str, **_kw: Any) -> list[str]:
        return [f"[{target_language}]{s}" for s in strings]

    cfg = _offline_settings(FLAG_REMOTE_SANDBOX=False, FLAG_PHOTO_REVEAL=True, FLAG_RESEARCH=True)

    # (a) Part dive-in explainer (`source="part"`)
    res_dive = await build_explainer(
        lesson_id=lesson.id,
        source="part",
        part="left-ventricle",
        playhead={"scene_idx": 0, "t": 1.0},
        job_id="job-dive-part-96",
        f13_client=f13_client,  # type: ignore[arg-type]
        f13_translate_fn=fake_translator,
        tts_fn=recording_tts,
        research_fn=fake_research,
        role_runner=fake_role_runner,
        skill_runner=fake_skill_runner,
        settings=cfg,
    )
    assert res_dive.voice_id == "locked-voice-96-es"
    assert res_dive.visual_style == "photo"
    assert res_dive.language == "es"

    # (b) ✨ Created dive-in on selected SVG region (`area={scene_id, bbox}`)
    res_created = await build_explainer(
        lesson_id=lesson.id,
        source="part",
        area={"scene_id": 0, "bbox": [270.0, 210.0, 80.0, 100.0]},
        question="¿Qué hace esta zona muscular?",
        playhead={"scene_idx": 0, "t": 2.0},
        job_id="job-created-area-96",
        f13_client=f13_client,  # type: ignore[arg-type]
        f13_translate_fn=fake_translator,
        tts_fn=recording_tts,
        research_fn=fake_research,
        role_runner=fake_role_runner,
        skill_runner=fake_skill_runner,
        settings=cfg,
    )
    assert res_created.voice_id == "locked-voice-96-es"
    assert res_created.visual_style == "photo"
    assert res_created.language == "es"

    # (c) Bonus level (`source="question"`)
    res_bonus = await build_explainer(
        lesson_id=lesson.id,
        source="question",
        question="¿Cómo llevan oxígeno los glóbulos rojos?",
        playhead={"scene_idx": 0, "t": 1.5},
        job_id="job-bonus-q-96",
        f13_client=f13_client,  # type: ignore[arg-type]
        f13_translate_fn=fake_translator,
        tts_fn=recording_tts,
        research_fn=fake_research,
        role_runner=fake_role_runner,
        skill_runner=fake_skill_runner,
        settings=cfg,
    )
    assert res_bonus.voice_id == "locked-voice-96-es"
    assert res_bonus.visual_style == "photo"
    assert res_bonus.language == "es"

    # Verify all 3 explainer/bonus generations passed the lesson's exact voice_id, language, audience, speaking_rate:
    assert len(tts_calls) == 3
    for call in tts_calls:
        assert call["voice_id"] == "locked-voice-96-es"
        assert call["language"] == "es"
        assert call["audience"] == "kid"
        assert call["speaking_rate"] == 0.95

    # Verify all 3 planner invocations carried the lesson's visual style + F13 style instructions + parent scene refs:
    assert len(planner_payloads) == 3
    for pp in planner_payloads:
        assert pp["visual_style"] == "photo"
        assert pp["f13_style_instructions"] == f13_style_instructions("photo")
        assert "the human heart chambers, labelled" in pp["lesson_scene_f13_requests"]

    # Verify F13 draw used `photo=True` for `visual_style="photo"`:
    assert len(f13_client.calls) >= 1
    assert all(c["photo"] is True for c in f13_client.calls)

    # (d) Quiz narration uses the exact same locked `LessonPresentationProfile`:
    sdk_calls: list[dict[str, Any]] = []

    class _QuizSDK:
        async def tts(self, *, setup: dict[str, Any], text: str) -> Any:
            sdk_calls.append({"setup": dict(setup), "text": text})

            class _R:
                raw_data = VALID_WAV_BYTES
                sample_rate = 24000
                text_with_timestamps: list[Any] = []

            return _R()

    gradium_svc = GradiumService(
        api_key="test-gradium-placeholder",
        pool=SessionPool(2),
        cache=TTSCache(32),
        sdk_client=_QuizSDK(),
    )
    locked_profile = LESSON_STORE.get_presentation_profile(lesson.id)
    assert locked_profile is not None
    quiz_speech = await synthesize_quiz_narration(
        lesson.checkpoints[0],
        locked_profile,
        include_options=True,
        service=gradium_svc,
    )
    assert quiz_speech.voice_id == "locked-voice-96-es"
    assert len(quiz_speech.audio) >= 44
    assert sdk_calls[0]["setup"]["voice_id"] == "locked-voice-96-es"

    # Full lesson + all 3 explainers pass the non-silent audio audit!
    audit = await audit_lesson_audio(lesson.id, settings=cfg)
    assert audit.ok is True
    assert audit.lesson_segments == 2
    assert audit.explainer_segments == 3
    assert audit.missing == []


# ── 3. Prepared part answers pre-synthesis & `(text, voice_id)` TTS cache ───────────────────────────────────


async def test_build_lesson_pre_synthesizes_prepared_part_answers_and_warms_voice_cache() -> None:
    expected_de_voice = voice_for_language("de", "adult")
    seen_tts: list[tuple[str, str | None, str | None]] = []

    async def fake_run_skill(name: str, payload: dict[str, Any], **_kw: Any) -> SkillRunResult:
        if name == "storyboard":
            return SkillRunResult(
                skill="storyboard",
                version="1.0.0",
                ms=15,
                model="gemini-4-hydrogen",
                data={
                    "title": "Wie das Herz pumpt",
                    "audience": "adult",
                    "outline": [
                        {
                            "scene_idx": 0,
                            "title": "Herzkammern",
                            "goal": "Blutfluss durch die linke Herzkammer verstehen.",
                            "f13_request": "the human heart chambers, labelled",
                            "f13_kind": "diagram",
                            "scale": "12 cm",
                            "dive_into": "left-ventricle",
                        }
                    ],
                    "first_segment": {
                        "id": "seg-0",
                        "idx": 0,
                        "scene": 0,
                        "duration_s": 6.0,
                        "f13_request": "the human heart chambers, labelled",
                        "f13_kind": "diagram",
                        "narration": "Das Herz pumpt unermüdlich sauerstoffreiches Blut durch den Körper.",
                        "animation_wish": "none",
                        "camera": {"hold": "full"},
                        "highlights": [],
                    },
                },
            )
        assert name == "lesson-planner"
        return SkillRunResult(
            skill="lesson-planner",
            version="1.0.0",
            ms=20,
            model="gemini-4-carbon",
            data={
                "title": "Wie das Herz pumpt",
                "audience": "adult",
                "language": "de",
                "outro": "Jeder Schlag versorgt den Körper.",
                "scenes": [
                    {
                        "idx": 0,
                        "title": "Herzkammern",
                        "f13_request": "the human heart chambers, labelled",
                        "f13_kind": "diagram",
                        "f13_labels": False,
                        "scale": "12 cm",
                        "dive_into": "left-ventricle",
                        "parts": [
                            {
                                "part_key": "left-ventricle",
                                "name": "Linke Herzkammer",
                                "note": "Pumpt sauerstoffreiches Blut mit hohem Druck in die Aorta",
                            },
                            {
                                "part_key": "aorta",
                                "name": "Aorta",
                                "note": "Leitet das Blut vom Herzen in den gesamten Körperkreislauf",
                            },
                        ],
                    }
                ],
                "segments": [
                    {
                        "id": "seg-0",
                        "idx": 0,
                        "scene": 0,
                        "duration_ms": 6000,
                        "narration": "Das Herz pumpt unermüdlich sauerstoffreiches Blut durch den Körper.",
                        "animation_wish": "none",
                        "camera": {"hold": "full"},
                        "highlights": [],
                    }
                ],
                "checkpoints": [],
            },
        )

    async def fake_research(*_a: Any, **_kw: Any) -> ResearchOutput:
        return ResearchOutput(facts=[], sources=[], ms=5, credits=0.0)

    async def fake_f13_draw(req: str, *, labels: bool = False, language: str = "en") -> DrawResult:
        return DrawResult(
            svg=SAMPLE_HEART_SVG,
            kind="diagram",
            ms=10,
            request=req,
            labels=["Left ventricle", "Aorta"],
            parts=[Part(id=0, name="Left ventricle"), Part(id=1, name="Aorta")],
        )

    async def fake_translate(strings: list[str], _lang: str, **_kw: Any) -> list[str]:
        mapping = {"Left ventricle": "Linke Herzkammer", "Aorta": "Aorta"}
        return [mapping.get(s, s) for s in strings]

    async def fake_tts(
        text: str,
        *,
        audience: str = "teen",
        voice_id: str | None = None,
        language: str | None = None,
    ) -> SynthesizedSpeech:
        _ = audience
        seen_tts.append((text, voice_id, language))
        return SynthesizedSpeech(
            audio=VALID_WAV_BYTES,
            duration=3.5,
            voice_id=voice_id or "",
            format="wav",
            sample_rate=24000,
            timings=(WordTiming(text="Herz", start_s=0.0, stop_s=0.4),),
        )

    deps = PipelineDeps(
        run_skill_fn=fake_run_skill,
        research_fn=fake_research,
        f13_draw_fn=fake_f13_draw,
        f13_translate_fn=fake_translate,
        tts_fn=fake_tts,
        pre_synthesize_part_notes=True,
    )
    req = LessonCreateRequest(
        prompt="Wie das Herz Blut pumpt",
        audience="adult",
        style="clips",
        language="de",
    )
    built = await run_build_lesson(
        "lesson-de-notes-96",
        "job-de-notes-96",
        req,
        owner_id="user-de",
        settings=_offline_settings(FLAG_REMOTE_SANDBOX=False, FLAG_RESEARCH=False),
        deps=deps,
    )

    assert built.voice_id == expected_de_voice
    assert built.presentation_profile is not None
    assert built.presentation_profile.visual_style == "clips"
    assert all(v == expected_de_voice and lang == "de" for _t, v, lang in seen_tts)

    lv_part = next(p for p in built.parts if p.part_key == "left-ventricle")
    assert lv_part.note_audio_url == "/v1/lessons/lesson-de-notes-96/assets/audio/parts/0-left-ventricle.wav"
    stored_asset = LESSON_STORE.get_asset("lesson-de-notes-96", "audio/parts/0-left-ventricle.wav")
    assert stored_asset is not None
    assert stored_asset[0] == VALID_WAV_BYTES

    spoken_line = format_prepared_part_spoken_text(lv_part.name, lv_part.note)
    cached_hit = get_cached_spoken_speech(spoken_line, expected_de_voice)
    assert cached_hit is not None
    assert cached_hit.audio == VALID_WAV_BYTES
    # Keyed strictly by `(text, voice_id)` — a different voice misses:
    assert get_cached_spoken_speech(spoken_line, "other-voice-id") is None
    assert spoken_audio_id(spoken_line, expected_de_voice) != spoken_audio_id(spoken_line, "other-voice-id")


# ── 4. No silent sections: queued 2-session retry with backoff + block failure if unrecoverable ─────────────


async def test_tts_retries_queued_within_2_session_limit_and_refuses_silent_segments() -> None:
    lesson = _make_sample_lesson("lesson-retry-96", language="en", audience="teen", style="cutout", voice_id=None)
    LESSON_STORE.create(lesson, owner_id="user-r", job_id="job-r")
    LESSON_STORE.put_asset(lesson.id, "scenes/0.svg", SAMPLE_HEART_SVG.encode("utf-8"), "image/svg+xml")
    LESSON_STORE.put_asset(lesson.id, "scenes/1.svg", SAMPLE_HEART_SVG.encode("utf-8"), "image/svg+xml")
    LESSON_STORE.put_asset(lesson.id, "audio/seg-0.wav", VALID_WAV_BYTES, "audio/wav")
    LESSON_STORE.put_asset(lesson.id, "audio/seg-1.wav", VALID_WAV_BYTES, "audio/wav")

    active_now = 0
    peak_active = 0
    attempts_by_text: dict[str, int] = {}

    async def flaky_tts(text: str, *, voice_id: str | None = None, **_kw: Any) -> SynthesizedSpeech:
        nonlocal active_now, peak_active
        active_now += 1
        peak_active = max(peak_active, active_now)
        try:
            await asyncio.sleep(0.01)
            cnt = attempts_by_text.get(text, 0) + 1
            attempts_by_text[text] = cnt
            # Fail first 3 attempts on the first scene so it enters block-level failed+retry recovery!
            if "First scene" in text and cnt <= 3:
                raise GradiumError("gradium_busy", "Session limit busy", status=429)
            return SynthesizedSpeech(
                audio=VALID_WAV_BYTES,
                duration=3.0,
                voice_id=voice_id or "",
                format="wav",
                sample_rate=24000,
            )
        finally:
            active_now -= 1

    async def two_scene_role_runner(name: str, _payload: dict[str, Any], **_kw: Any) -> dict[str, Any]:
        if name == "explainer-planner":
            return {
                "data": {
                    "title": "Valve Mechanics",
                    "summary": "Two-scene explainer testing TTS retry.",
                    "scenes": [
                        {
                            "title": "Scene A",
                            "f13_request": "heart valves opening, labelled",
                            "narration": "First scene narration tests failed-block retry recovery.",
                            "animation_wish": "none",
                            "camera_hold": "full",
                            "focus_part": "left-ventricle",
                            "zoom": 1.15,
                            "highlights": [],
                        },
                        {
                            "title": "Scene B",
                            "f13_request": "aortic valve closing, labelled",
                            "narration": "Second scene narration synthesizes cleanly right after.",
                            "animation_wish": "none",
                            "camera_hold": "full",
                            "focus_part": "aorta",
                            "zoom": 1.15,
                            "highlights": [],
                        },
                    ],
                },
                "ms": 12,
            }
        return {"data": {"summary": "Static", "code": ""}, "ms": 5}

    async def simple_skill_runner(_name: str, _payload: dict[str, Any]) -> dict[str, Any]:
        return {"data": {"after_segment_id": None, "at_end": True, "reason": "End."}}

    async def empty_research(*_a: Any, **_kw: Any) -> dict[str, Any]:
        return {"facts": [], "sources": []}

    cfg = _offline_settings(FLAG_REMOTE_SANDBOX=False, FLAG_RESEARCH=False)
    recovered = await build_explainer(
        lesson_id=lesson.id,
        source="part",
        part="left-ventricle",
        playhead={"scene_idx": 0, "t": 1.0},
        job_id="job-exp-recovered-96",
        f13_client=_RecordingF13Client(),  # type: ignore[arg-type]
        tts_fn=flaky_tts,
        research_fn=empty_research,
        role_runner=two_scene_role_runner,
        skill_runner=simple_skill_runner,
        settings=cfg,
    )
    assert peak_active <= 2
    assert attempts_by_text["First scene narration tests failed-block retry recovery."] == 4
    assert all(seg.audio and seg.status == "ready" for seg in recovered.segments)

    # Now verify permanent empty/failing TTS NEVER ships a silent segment — it emits `explainer.failed` and raises:
    async def broken_silent_tts(_text: str, **_kw: Any) -> SynthesizedSpeech:
        return SynthesizedSpeech(audio=b"", duration=0.0, voice_id="v", format="wav", sample_rate=24000)

    with capture_emitted_events() as failed_events:
        with pytest.raises(GradiumError):
            await build_explainer(
                lesson_id=lesson.id,
                source="bonus" if False else "question",
                question="What happens if TTS returns empty bytes?",
                playhead={"scene_idx": 0, "t": 1.0},
                job_id="job-exp-silent-rejected-96",
                f13_client=_RecordingF13Client(),  # type: ignore[arg-type]
                tts_fn=broken_silent_tts,
                research_fn=empty_research,
                role_runner=two_scene_role_runner,
                skill_runner=simple_skill_runner,
                settings=cfg,
            )
    assert not any(ev["type"] == "explainer.ready" for _, ev in failed_events)
    assert any(ev["type"] == "explainer.failed" for _, ev in failed_events)


# ── 5. `python -m app.jobs.audit_audio <lesson_id>` CLI & programmatic audit ────────────────────────────────


async def test_audit_audio_passes_valid_lessons_and_fails_silent_lesson_or_explainer_segments(
    capsys: pytest.CaptureFixture[str],
) -> None:
    cfg = _offline_settings()

    # Canonical `heart` fixture has real MP3 files on disk for all 7 segments -> passes!
    heart_report = await audit_lesson_audio("heart", settings=cfg)
    assert heart_report.ok is True
    assert heart_report.lesson_segments == 7
    assert heart_report.missing == []

    # Lesson with a silent segment (`audio=None`) and a 0-byte stored asset -> fails audit!
    bad_lesson = _make_sample_lesson("lesson-silent-96")
    bad_lesson.segments[0].audio = None
    LESSON_STORE.create(bad_lesson, owner_id="u1", job_id="j1")
    LESSON_STORE.put_asset("lesson-silent-96", "audio/seg-1.wav", b"", "audio/wav")

    # Also attach a bonus explainer with a missing audio URL to verify explainer auditing:
    silent_exp = ExplainerBuildResult(
        job_id="job-silent-exp-96",
        lesson_id="lesson-silent-96",
        source="question",
        part_key=None,
        title="Silent Bonus",
        summary="Should fail audit.",
        placement=ExplainerPlacement(after_segment_id=None, at_end=True, reason="End"),
        segments=[
            SegmentManifest(
                id="exp-seg-0",
                idx=0,
                scene=0,
                start_ms=0,
                duration_ms=4000,
                status="ready",
                narration="Valid explainer segment.",
                svg="/v1/lessons/lesson-silent-96/explainers/job-silent-exp-96/assets/scene-0.svg",
                audio=store_local_explainer_asset(
                    "lesson-silent-96",
                    "job-silent-exp-96",
                    "seg-0.wav",
                    VALID_WAV_BYTES,
                    "audio/wav",
                ),
                camera=CameraSpec(hold="full"),
            ),
            SegmentManifest(
                id="exp-seg-1",
                idx=1,
                scene=1,
                start_ms=4000,
                duration_ms=4000,
                status="ready",
                narration="Silent explainer segment.",
                svg="/v1/lessons/lesson-silent-96/explainers/job-silent-exp-96/assets/scene-1.svg",
                audio=None,
                camera=CameraSpec(hold="full"),
            ),
        ],
    )

    bad_report = await audit_lesson_audio(
        "lesson-silent-96",
        explainer_results=[silent_exp],
        settings=cfg,
    )
    assert bad_report.ok is False
    reasons_by_id = {m.segment_id: (m.scope, m.reason) for m in bad_report.missing}
    assert reasons_by_id["seg-0"] == ("lesson", "missing_audio_url")
    assert reasons_by_id["seg-1"] == ("lesson", "empty_audio_bytes(0)")
    assert reasons_by_id["exp-seg-1"] == ("explainer", "missing_audio_url")
    assert "exp-seg-0" not in reasons_by_id


def test_audit_audio_cli_exit_codes_and_json_output(capsys: pytest.CaptureFixture[str]) -> None:
    rc_ok = audit_audio_main(["heart", "--json"])
    out_ok = json.loads(capsys.readouterr().out)
    assert rc_ok == 0
    assert out_ok["ok"] is True
    assert out_ok["lesson_segments"] == 7

    bad_lesson = _make_sample_lesson("lesson-cli-fail-96")
    bad_lesson.segments[1].audio = ""
    LESSON_STORE.create(bad_lesson, owner_id="u1", job_id="j1")
    LESSON_STORE.put_asset("lesson-cli-fail-96", "audio/seg-0.wav", VALID_WAV_BYTES, "audio/wav")

    rc_fail = audit_audio_main(["lesson-cli-fail-96", "--json"])
    out_fail = json.loads(capsys.readouterr().out)
    assert rc_fail == 1
    assert out_fail["ok"] is False
    assert out_fail["missing"][0]["segment_id"] == "seg-1"
    assert out_fail["missing"][0]["reason"] == "missing_audio_url"


def test_redos_10k_char_timing_on_profile_and_audit_helpers() -> None:
    """Verify 10k-character adversarial inputs complete in milliseconds with zero ReDoS risk."""
    adversarial_ws = ("a" + " \t\n" * 10) * 1_000  # > 30,000 chars of mixed whitespace/tokens
    adversarial_note = ("word " * 2_500) + "!"  # > 12,500 chars
    assert len(adversarial_ws) >= 10_000
    assert len(adversarial_note) >= 10_000

    t0 = time.perf_counter()
    aid = spoken_audio_id(adversarial_ws, "voice-id-96")
    spoken = format_prepared_part_spoken_text("Left ventricle", adversarial_note)
    cached = get_cached_spoken_speech(adversarial_ws, "voice-id-96")
    v_tuple = lesson_voice_profile(
        {
            "id": "lesson-10k-" + ("x" * 64),
            "language": "es",
            "audience": "teen",
            "style": "cutout",
        }
    )
    elapsed_ms = (time.perf_counter() - t0) * 1000.0

    assert aid.startswith("tts-")
    assert len(spoken) <= 320
    assert cached is None
    assert v_tuple[1] == "es"
    assert elapsed_ms < 50.0, f"10k-char helper timing took {elapsed_ms:.1f} ms (expected < 50 ms)"


async def test_ask_router_spoken_and_prepared_answers_use_lesson_voice_and_cache_by_text_and_voice_id(
    app: Any,
    async_client: Any,
) -> None:
    """Verify `/v1/lessons/{id}/ask` synthesizes prepared & free answers in `lesson.voice_id` and caches by `(text, voice_id)`."""
    from app.routers.ask import clear_ask_state, register_lesson
    from app.services.gradium import get_gradium_service

    clear_ask_state()
    sdk_calls: list[dict[str, Any]] = []

    class _RecordingSDK:
        async def tts(self, *, setup: dict[str, Any], text: str) -> Any:
            sdk_calls.append({"setup": dict(setup), "text": text})

            class _Res:
                raw_data = VALID_WAV_BYTES
                sample_rate = 24000
                text_with_timestamps: list[Any] = []

            return _Res()

    gradium_svc = GradiumService(
        api_key="test-gradium-placeholder",
        pool=SessionPool(2),
        cache=TTSCache(64),
        sdk_client=_RecordingSDK(),
    )
    app.dependency_overrides[get_gradium_service] = lambda: gradium_svc

    try:
        # Lesson A with locked voice `voice-es-locked-A`
        lesson_a = _make_sample_lesson(
            "lesson-ask-voice-a",
            language="es",
            audience="teen",
            style="cutout",
            voice_id="voice-es-locked-A",
        )
        register_lesson(lesson_a)

        # 1. Instant prepared-part lookup (`0b`, 0 Gemini calls) -> carries audio_url in `voice-es-locked-A`!
        resp1 = await async_client.post(
            "/v1/lessons/lesson-ask-voice-a/ask",
            json={"question": "What does this part do?", "part_key": "left-ventricle", "scene_idx": 0, "t": 1.0},
        )
        assert resp1.status_code == 200
        body1 = resp1.json()
        assert body1["kind"] == "answer"
        assert body1["audio_url"] is not None
        assert "/v1/ask/audio/tts-" in body1["audio_url"]
        assert len(sdk_calls) == 1
        assert sdk_calls[0]["setup"]["voice_id"] == "voice-es-locked-A"

        # Fetch the MP3 clip from `/v1/ask/audio/...` -> 200 audio/mpeg (compact vs WAV)
        audio_path_1 = body1["audio_url"].split("/v1/", 1)[1]
        audio_resp = await async_client.get(f"/v1/{audio_path_1}")
        assert audio_resp.status_code == 200
        assert audio_resp.headers["content-type"].startswith(("audio/mpeg", "audio/ogg"))
        assert len(audio_resp.content) > 0

        # 2. Repeat the exact same prepared-part question -> instant cache hit (`0` new Gradium SDK calls)!
        resp2 = await async_client.post(
            "/v1/lessons/lesson-ask-voice-a/ask",
            json={"question": "What does this part do?", "part_key": "left-ventricle", "scene_idx": 0, "t": 1.0},
        )
        assert resp2.status_code == 200
        assert resp2.json()["audio_url"] == body1["audio_url"]
        assert len(sdk_calls) == 1

        # 3. Lesson B with identical part text & audience="teen", but different `voice_id="voice-fr-locked-B"` ->
        #    must NOT collide with Lesson A's cached clip; synthesizes in `voice-fr-locked-B`!
        lesson_b = _make_sample_lesson(
            "lesson-ask-voice-b",
            language="fr",
            audience="teen",
            style="cutout",
            voice_id="voice-fr-locked-B",
        )
        register_lesson(lesson_b)
        resp3 = await async_client.post(
            "/v1/lessons/lesson-ask-voice-b/ask",
            json={"question": "What does this part do?", "part_key": "left-ventricle", "scene_idx": 0, "t": 1.0},
        )
        assert resp3.status_code == 200
        body3 = resp3.json()
        assert body3["audio_url"] is not None
        assert body3["audio_url"] != body1["audio_url"]
        assert len(sdk_calls) == 2
        assert sdk_calls[1]["setup"]["voice_id"] == "voice-fr-locked-B"

        # 4. Pre-synthesized `/v1/lessons/{id}/assets/...` `note_audio_url` on a part is resolved with `base_url`
        #    and requires 0 extra TTS calls!
        lesson_c = _make_sample_lesson(
            "lesson-ask-voice-c",
            language="de",
            audience="adult",
            style="photo",
            voice_id="voice-de-locked-C",
        )
        lesson_c.scenes[0].parts[0].note_audio_url = "/v1/lessons/lesson-ask-voice-c/assets/audio/parts/0-left-ventricle.wav"
        lesson_c.parts[0].note_audio_url = "/v1/lessons/lesson-ask-voice-c/assets/audio/parts/0-left-ventricle.wav"
        register_lesson(lesson_c)
        resp4 = await async_client.post(
            "/v1/lessons/lesson-ask-voice-c/ask",
            json={"question": "What does this part do?", "part_key": "left-ventricle", "scene_idx": 0, "t": 1.0},
        )
        assert resp4.status_code == 200
        assert resp4.json()["audio_url"].endswith("/v1/lessons/lesson-ask-voice-c/assets/audio/parts/0-left-ventricle.wav")
        assert len(sdk_calls) == 2
    finally:
        app.dependency_overrides.pop(get_gradium_service, None)
        clear_ask_state()


