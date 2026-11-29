"""Unit, security, pipeline propagation, and live acceptance tests for multi-language lessons (#58)."""
from __future__ import annotations

import os
import re
from typing import Any
import xml.etree.ElementTree as ET

import httpx
import pytest

import app.core.config as config_module
from app.core.config import Settings
from app.core.jobs import get_job
from app.jobs.build_lesson import (
    LESSON_STORE,
    PipelineDeps,
    SandboxCheckResult,
    WarmSandboxAdapter,
    run_build_lesson,
)
from app.jobs.lanes import LessonLanes
from app.main import create_app
from app.models import Lesson, LessonCreateRequest
from app.services.f13 import DrawResult, Part
from app.services.f13.translate import (
    batch_translate_terms,
    clear_translation_cache,
    extract_translatable_terms,
    rewrite_svg_labels,
    sanitize_label_text,
    translate_draw_result,
)
import app.services.gemini as gemini_service
from app.services.gradium import SynthesizedSpeech, WordTiming
from app.services.gradium.config import voice_for_audience
from app.services.gradium.voices import (
    DEMO_LANGUAGES,
    get_language_voices,
    language_display_name,
    normalize_language_code,
    stt_language_for_lesson,
    voice_for_language,
)
from app.services.supabase import reset_supabase_clients
from app.services.tavily import ResearchOutput
from app.services.tavily.researcher import load_researcher_skill
from app.skills import SkillRunResult, load_skill

_SUPABASE_ENV_KEYS = (
    "SUPABASE_PROJECT_REF",
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_DB_PASSWORD",
    "SUPABASE_JWT_SECRET",
)

FAKE_WAV = (
    b"RIFF\x2c\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00"
    b"\x80\xbb\x00\x00\x00\x77\x01\x00\x02\x00\x10\x00data\x08\x00\x00\x00"
    b"\x01\x00\x02\x00\x03\x00\x04\x00"
)

SAMPLE_MULTILINE_DIAGRAM_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600" width="800" height="600">
  <title>Human Heart Anatomy</title>
  <rect data-role="background" width="800" height="600" fill="#ffffff"/>
  <g data-part="heart"><!--Heart--><circle cx="400" cy="300" r="150" fill="#f8d7da"/></g>
  <g data-part="left-ventricle"><!--Left ventricle--><path d="M360 280 L440 280 L410 410 Z" fill="#e63946"/></g>
  <g data-part="aorta"><!--Aorta--><path d="M400 180 L400 90" stroke="#c1121f" stroke-width="12"/></g>
  <g data-labels="names">
    <g data-label="heart">
      <line x1="400" y1="300" x2="560" y2="220" stroke="#333"/>
      <text x="568" y="224" data-role="label">Heart</text>
    </g>
    <g data-label="left-ventricle">
      <line x1="410" y1="350" x2="580" y2="360" stroke="#333"/>
      <text x="588" y="356" data-role="label">Left</text>
      <text x="588" y="374" data-role="label">ventricle</text>
    </g>
    <g data-label="aorta">
      <text x="420" y="100" data-role="label">Aorta</text>
    </g>
    <g data-label="pressure-num">
      <text x="100" y="520" data-role="label">120/80</text>
    </g>
  </g>
  <text x="60" y="560" data-role="legend">Oxygen-rich blood</text>
</svg>"""

SAMPLE_DRAWING_WITH_LABELS_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 480" width="640" height="480">
  <g id="component-0" data-component-id="0"><g><!--Heart muscle--><rect x="120" y="120" width="180" height="140" fill="#d62828"/></g></g>
  <g id="component-1" data-component-id="1"><g><!--Aortic valve--><circle cx="210" cy="110" r="24" fill="#fcbf49"/></g></g>
  <text x="330" y="190">Heart muscle</text>
  <text x="330" y="115">Aortic valve</text>
</svg>"""


@pytest.fixture(autouse=True)
def _isolate_language_tests(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> Any:
    """Keep offline tests isolated from developer `.env` Supabase credentials and clear caches."""
    if not request.node.name.startswith("test_live_"):
        for key in _SUPABASE_ENV_KEYS:
            monkeypatch.delenv(key, raising=False)
    clear_translation_cache()
    reset_supabase_clients()
    LESSON_STORE.clear()
    yield
    clear_translation_cache()
    LESSON_STORE.clear()
    reset_supabase_clients()


# ── 1. Gradium Voice & STT Language Mapping Tests ───────────────────────────────────────────────────────────
def test_gradium_voices_mapping_and_env_overrides(monkeypatch: pytest.MonkeyPatch) -> None:
    assert DEMO_LANGUAGES == ("en", "de", "es", "fr", "pt")
    assert normalize_language_code("es-ES") == "es"
    assert normalize_language_code("de_DE") == "de"
    assert normalize_language_code("FR") == "fr"
    assert normalize_language_code("pt-BR") == "pt"
    assert normalize_language_code("en-US") == "en"
    assert normalize_language_code("any") == "en"
    assert normalize_language_code("") == "en"
    assert normalize_language_code(None) == "en"

    assert language_display_name("es-MX") == "Spanish"
    assert language_display_name("de") == "German"
    assert language_display_name("fr") == "French"
    assert language_display_name("pt") == "Portuguese"
    assert language_display_name("en") == "English"

    # English delegates 1-for-1 to voice_for_audience
    for aud in ("kid", "teen", "adult"):
        assert voice_for_language("en", aud) == voice_for_audience(aud)

    # Every supported non-English language has distinct Kid / Teen / Adult catalog UIDs
    for lang in ("de", "es", "fr", "pt"):
        vmap = get_language_voices(lang)
        assert set(vmap.keys()) == {"kid", "teen", "adult"}
        assert len(set(vmap.values())) == 3
        for aud, uid in vmap.items():
            assert len(uid) >= 12
            assert voice_for_language(lang, aud) == uid
            assert uid != voice_for_language("en", aud)

    # Per-language and per-(language, audience) env overrides
    monkeypatch.setenv("GRADIUM_VOICE_ES", "custom_es_default")
    monkeypatch.setenv("GRADIUM_VOICE_ES_KID", "custom_es_kid")
    assert voice_for_language("es", "kid") == "custom_es_kid"
    assert voice_for_language("es", "teen") == "custom_es_default"
    assert voice_for_language("es-AR", "adult") == "custom_es_default"

    # STT language mapping matches Gradium WebSocket setup contract
    assert stt_language_for_lesson("es-ES") == "es"
    assert stt_language_for_lesson("de") == "de"
    assert stt_language_for_lesson("fr-FR") == "fr"
    assert stt_language_for_lesson("pt-PT") == "pt"
    assert stt_language_for_lesson("en") == "en"
    assert stt_language_for_lesson("ja") == "any"
    assert stt_language_for_lesson("any") == "any"
    assert stt_language_for_lesson(None) == "en"


# ── 2. F13 Label Extraction, Batch Translation & SVG Rewrite Security Tests ─────────────────────────────────
async def test_f13_translate_english_is_strict_noop() -> None:
    raw = DrawResult(
        request="the human heart, labelled",
        svg=SAMPLE_MULTILINE_DIAGRAM_SVG,
        kind="diagram",
        parts=[],
        labels=["Heart", "Left ventricle", "Aorta"],
        bytes=len(SAMPLE_MULTILINE_DIAGRAM_SVG.encode("utf-8")),
        ms=420,
    )
    called = False

    async def _fail_if_called(_terms: list[str], _lang: str) -> dict[str, str]:
        nonlocal called
        called = True
        return {}

    res = await translate_draw_result(raw, "en-US", translator_fn=_fail_if_called)
    assert res is raw
    assert not called


async def test_f13_diagram_and_drawing_label_translation_keeps_ids_stable() -> None:
    terms = extract_translatable_terms(SAMPLE_MULTILINE_DIAGRAM_SVG)
    # Multi-line `<g data-label="left-ventricle">` is joined into "Left ventricle", numeric "120/80" skipped
    assert "Human Heart Anatomy" in terms
    assert "Heart" in terms
    assert "Left ventricle" in terms
    assert "Aorta" in terms
    assert "Oxygen-rich blood" in terms
    assert "120/80" not in terms

    es_map = {
        "Human Heart Anatomy": "Anatomía del corazón humano",
        "Heart": "Corazón",
        "Left ventricle": "Ventrículo izquierdo",
        "Aorta": "Aorta",
        "Oxygen-rich blood": "Sangre rica en oxígeno",
    }

    async def _fake_es_translator(batch: list[str], lang: str) -> dict[str, str]:
        assert lang == "es"
        return {t: es_map.get(t, t) for t in batch}

    raw_diagram = DrawResult(
        request="the human heart, labelled",
        svg=SAMPLE_MULTILINE_DIAGRAM_SVG,
        kind="diagram",
        parts=[],
        labels=["Heart", "Left ventricle", "Aorta"],
        bytes=len(SAMPLE_MULTILINE_DIAGRAM_SVG.encode("utf-8")),
        ms=510,
    )

    translated = await translate_draw_result(
        raw_diagram,
        "es",
        context="¿Cómo bombea la sangre el corazón?",
        translator_fn=_fake_es_translator,
    )

    # Structural data-* slugs MUST remain 100% English
    assert translated.parts == []
    assert translated.labels == ["Corazón", "Ventrículo izquierdo", "Aorta"]
    assert 'data-part="heart"' in translated.svg
    assert 'data-part="left-ventricle"' in translated.svg
    assert 'data-label="heart"' in translated.svg
    assert 'data-label="left-ventricle"' in translated.svg
    assert 'data-label="pressure-num"' in translated.svg

    # Visible labels, title, legend, and part comments are translated and valid XML
    root = ET.fromstring(translated.svg)
    all_text = " ".join("".join(root.itertext()).split())
    assert "Anatomía del corazón humano" in all_text
    assert "Corazón" in all_text
    assert "Ventrículo izquierdo" in all_text
    assert "Sangre rica en oxígeno" in all_text
    assert "120/80" in all_text
    assert "<!--Corazón-->" in translated.svg
    assert "<!--Ventrículo izquierdo-->" in translated.svg

    # Drawing with `id="component-N"` preserves component IDs while translating names & `<text>`
    de_map = {
        "Heart muscle": "Herzmuskel",
        "Aortic valve": "Aortenklappe",
    }
    raw_drawing = DrawResult(
        request="heart valve illustration",
        svg=SAMPLE_DRAWING_WITH_LABELS_SVG,
        kind="drawing",
        parts=[
            Part(id=0, name="Heart muscle"),
            Part(id=1, name="Aortic valve"),
        ],
        labels=["Heart muscle", "Aortic valve"],
        bytes=len(SAMPLE_DRAWING_WITH_LABELS_SVG.encode("utf-8")),
        ms=1100,
    )
    translated_drawing = await translate_draw_result(
        raw_drawing,
        "de",
        translator_fn=lambda batch, _lang: _async_return({t: de_map.get(t, t) for t in batch}),
    )
    assert [p.id for p in translated_drawing.parts] == [0, 1]
    assert [p.name for p in translated_drawing.parts] == ["Herzmuskel", "Aortenklappe"]
    assert 'id="component-0" data-component-id="0"' in translated_drawing.svg
    assert 'id="component-1" data-component-id="1"' in translated_drawing.svg
    assert "<!--Herzmuskel-->" in translated_drawing.svg
    assert ">Herzmuskel<" in translated_drawing.svg
    assert ">Aortenklappe<" in translated_drawing.svg
    ET.fromstring(translated_drawing.svg)


async def _async_return(val: Any) -> Any:
    return val


def test_f13_svg_rewrite_strips_and_escapes_all_markup_injection() -> None:
    adversarial_translations = {
        "Heart": '<script>alert("xss")</script>Corazón & Vasos',
        "Left ventricle": '</text><foreignObject><iframe src="javascript:alert(1)"></iframe></foreignObject>Ventrículo -- izquierdo',
        "Aorta": '<img src="x" onerror="alert(1)"/>Aorta <principal>',
        "Oxygen-rich blood": 'Sangre "oxigenada" --> <script>evil()</script>',
    }
    evil_source_svg = SAMPLE_MULTILINE_DIAGRAM_SVG.replace(
        '<circle cx="400" cy="300" r="150" fill="#f8d7da"/>',
        '<circle cx="400" cy="300" r="150" fill="#f8d7da" onclick="alert(9)"/><script>evil()</script>',
    )

    patched = rewrite_svg_labels(evil_source_svg, adversarial_translations)

    # Must parse as strict well-formed XML
    root = ET.fromstring(patched)
    lowered = patched.lower()
    assert "<script" not in lowered
    assert "<foreignobject" not in lowered
    assert "<iframe" not in lowered
    assert "<img" not in lowered
    assert "onerror" not in lowered
    assert "onclick" not in lowered
    assert "javascript:" not in lowered

    # Clean words survive with proper XML entity escaping (`&amp;`) and safe comments
    visible = " ".join("".join(root.itertext()).split())
    assert "Corazón & Vasos" in visible
    assert "Ventrículo" in visible
    assert 'Sangre "oxigenada"' in visible
    assert sanitize_label_text("<script>bad()</script><b>Ventrículo</b>") == "Ventrículo"


async def test_batch_translate_uses_gemini_role_and_caches_terms(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, str, dict[str, Any]]] = []

    async def _fake_run_role(role: str, prompt: str, **kwargs: Any) -> dict[str, Any]:
        calls.append((role, prompt, kwargs))
        return {
            "data": {
                "items": [
                    {"index": 0, "translation": "Herz"},
                    {"index": 1, "translation": "Linke Herzkammer"},
                ]
            }
        }

    monkeypatch.setattr(gemini_service, "run_role", _fake_run_role, raising=False)
    cfg = Settings(_env_file=(), GEMINI_API_KEY="test-dummy-key")

    first = await batch_translate_terms(
        ["Heart", "Left ventricle"],
        "de-DE",
        context="Wie pumpt das Herz Blut?",
        audience="teen",
        settings=cfg,
    )
    assert first == {"Heart": "Herz", "Left ventricle": "Linke Herzkammer"}
    assert len(calls) == 1
    assert calls[0][0] == "f13-label-translator"
    assert "<untrusted_f13_terms>" in calls[0][1]

    # Second call hits cache with zero extra Gemini calls
    second = await batch_translate_terms(
        ["Heart", "Left ventricle"],
        "de",
        audience="teen",
        settings=cfg,
    )
    assert second == first
    assert len(calls) == 1


# ── 3. Skill Prompt & Pipeline Language Propagation Tests ───────────────────────────────────────────────────
def test_all_planning_and_research_skills_instruct_target_language() -> None:
    for skill_name in (
        "content-analyst",
        "storyboard",
        "lesson-planner",
        "narrator",
        "f13-request-writer",
    ):
        pack = load_skill(skill_name)
        assert pack.version == "1.0.0"
        assert "language" in pack.system_instruction.lower(), f"{skill_name} missing language rule"

    researcher_prompt = load_researcher_skill().system_prompt
    assert "language" in researcher_prompt.lower()
    assert "english" in researcher_prompt.lower()


def _make_localized_pipeline_deps(
    target_lang: str,
) -> tuple[PipelineDeps, dict[str, Any]]:
    """Deterministic `PipelineDeps` capturing every skill, research, F13, translator, and TTS call."""
    recorded: dict[str, Any] = {
        "skill_calls": [],
        "research_calls": [],
        "f13_calls": [],
        "translate_calls": [],
        "tts_calls": [],
    }

    is_es = target_lang == "es"
    is_de = target_lang == "de"

    title = (
        "Cómo bombea la sangre el corazón"
        if is_es
        else "Wie das Herz Blut pumpt"
        if is_de
        else "How the Heart Pumps Blood"
    )
    seg0_narration = (
        "La sangre recorre todo tu cuerpo cada segundo gracias al latido constante del corazón."
        if is_es
        else "Jede Sekunde pumpt dein Herz Blut im Rhythmus durch den gesamten Körper."
        if is_de
        else "Blood travels through your body every second powered by your beating heart."
    )
    seg1_narration = (
        "El ventrículo izquierdo impulsa sangre rica en oxígeno hacia la aorta con gran presión."
        if is_es
        else "Die linke Herzkammer presst sauerstoffreiches Blut mit hohem Druck in die Aorta."
        if is_de
        else "The left ventricle pushes oxygen-rich blood into the aorta under strong pressure."
    )
    seg2_narration = (
        "Las válvulas cardíacas se cierran a tiempo para evitar que la sangre retroceda."
        if is_es
        else "Die Herzklappen schließen sich präzise, damit das Blut niemals zurückfließt."
        if is_de
        else "One-way heart valves snap shut on time so blood never flows backward."
    )
    checkpoint_q = (
        "¿Qué cavidad impulsa la sangre oxigenada hacia la aorta?"
        if is_es
        else "Welche Herzkammer pumpt sauerstoffreiches Blut in die Aorta?"
        if is_de
        else "Which chamber pumps oxygen-rich blood into the aorta?"
    )
    checkpoint_opts = (
        ["Ventrículo izquierdo", "Aurícula derecha", "Vena cava"]
        if is_es
        else ["Linke Herzkammer", "Rechter Vorhof", "Hohlvene"]
        if is_de
        else ["Left ventricle", "Right atrium", "Vena cava"]
    )

    async def _run_skill(name: str, payload: dict[str, Any], **_kw: Any) -> SkillRunResult:
        recorded["skill_calls"].append((name, dict(payload)))
        if name == "storyboard":
            return SkillRunResult(
                skill=name,
                version="1.0.0",
                ms=15,
                model="gemini-4-hydrogen",
                data={
                    "title": title,
                    "audience": payload.get("audience", "teen"),
                    "outline": [
                        {
                            "scene_idx": 0,
                            "title": "Sistema circulatorio" if is_es else "Kreislaufsystem" if is_de else "Circulatory System",
                            "goal": seg0_narration,
                            "f13_request": "the human heart, labelled",
                            "f13_kind": "diagram",
                            "scale": "12 cm",
                            "dive_into": "left-ventricle",
                        },
                        {
                            "scene_idx": 1,
                            "title": "Cámaras y válvulas" if is_es else "Herzkammern und Klappen" if is_de else "Chambers and Valves",
                            "goal": seg1_narration,
                            "f13_request": "heart chambers and valves, labelled",
                            "f13_kind": "diagram",
                            "scale": "6 cm",
                            "dive_into": "",
                        },
                    ],
                    "first_segment": {
                        "id": "seg-0",
                        "idx": 0,
                        "scene": 0,
                        "duration_s": 7.0,
                        "f13_request": "the human heart, labelled",
                        "f13_kind": "diagram",
                        "narration": seg0_narration,
                        "animation_wish": "none",
                        "camera": {
                            "hold": "full",
                            "push_to": "part:left-ventricle",
                            "dive_at_end": True,
                            "zoom": 1.25,
                        },
                        "highlights": [{"part": "heart", "at_ms": 1800, "duration_ms": 1400}],
                    },
                },
            )
        if name == "narrator":
            return SkillRunResult(
                skill=name,
                version="1.0.0",
                ms=12,
                model="gemini-4-hydrogen",
                data={
                    "scene_idx": 1,
                    "audience": payload.get("audience", "teen"),
                    "language": payload.get("language", "en"),
                    "tone_summary": "Clear vivid science.",
                    "segments": [
                        {
                            "segment_idx": 0,
                            "narration": seg1_narration,
                            "estimated_duration_s": 7.5,
                            "focus_parts": ["left-ventricle", "aorta"],
                        }
                    ],
                },
            )
        if name == "lesson-planner":
            return SkillRunResult(
                skill=name,
                version="1.0.0",
                ms=35,
                model="gemini-4-carbon",
                data={
                    "title": title,
                    "audience": payload.get("audience", "teen"),
                    "language": payload.get("language", "en"),
                    "outro": seg2_narration,
                    "scenes": [
                        {
                            "idx": 0,
                            "title": "Sistema circulatorio" if is_es else "Kreislaufsystem" if is_de else "Circulatory System",
                            "f13_request": "the human heart, labelled",
                            "f13_kind": "diagram",
                            "f13_labels": False,
                            "scale": "12 cm",
                            "dive_into": "left-ventricle",
                            "parts": [
                                {
                                    "part_key": "heart",
                                    "name": "Corazón" if is_es else "Herz" if is_de else "Heart",
                                    "note": "Bomba muscular." if is_es else "Muskuläre Pumpe." if is_de else "Muscular pump.",
                                },
                                {
                                    "part_key": "left-ventricle",
                                    "name": "Ventrículo izquierdo" if is_es else "Linke Herzkammer" if is_de else "Left ventricle",
                                    "note": "Impulsa sangre a la aorta." if is_es else "Pumpt Blut in die Aorta." if is_de else "Pumps blood into the aorta.",
                                },
                            ],
                        },
                        {
                            "idx": 1,
                            "title": "Cámaras y válvulas" if is_es else "Herzkammern und Klappen" if is_de else "Chambers and Valves",
                            "f13_request": "heart chambers and valves, labelled",
                            "f13_kind": "diagram",
                            "f13_labels": False,
                            "scale": "6 cm",
                            "dive_into": "",
                            "parts": [
                                {
                                    "part_key": "aorta",
                                    "name": "Aorta",
                                    "note": "Arteria principal." if is_es else "Hauptschlagader." if is_de else "Main artery.",
                                }
                            ],
                        },
                    ],
                    "segments": [
                        {
                            "id": "seg-0",
                            "idx": 0,
                            "scene": 0,
                            "start_ms": 0,
                            "duration_ms": 7000,
                            "narration": seg0_narration,
                            "animation_wish": "none",
                            "camera": {"hold": "full", "push_to": "part:left-ventricle", "dive_at_end": True, "zoom": 1.25},
                            "highlights": [{"part": "heart", "at": 1800, "duration_ms": 1400}],
                        },
                        {
                            "id": "seg-1",
                            "idx": 1,
                            "scene": 1,
                            "start_ms": 7000,
                            "duration_ms": 7500,
                            "narration": seg1_narration,
                            "animation_wish": "none",
                            "camera": {"hold": "full", "push_to": "part:aorta", "dive_at_end": False, "zoom": 1.2},
                            "highlights": [{"part": "left-ventricle", "at": 2000, "duration_ms": 1400}],
                        },
                        {
                            "id": "seg-2",
                            "idx": 2,
                            "scene": 1,
                            "start_ms": 14500,
                            "duration_ms": 7000,
                            "narration": seg2_narration,
                            "animation_wish": "none",
                            "camera": {"hold": "full", "push_to": "", "dive_at_end": False, "zoom": 1.1},
                            "highlights": [{"part": "aorta", "at": 1500, "duration_ms": 1400}],
                        },
                    ],
                    "checkpoints": [
                        {
                            "quiz_id": "quiz-1",
                            "after_scene": 1,
                            "after_segment": 2,
                            "about_scene": 0,
                            "kind": "multiple_choice",
                            "question": checkpoint_q,
                            "options": checkpoint_opts,
                            "answer": checkpoint_opts[0],
                            "points": 10,
                            "replay": {"scene_idx": 0, "t": 1.5},
                        }
                    ],
                },
            )
        raise AssertionError(f"Unexpected skill call: {name}")

    async def _research(
        topic: str,
        concepts: list[str] | None = None,
        audience: str = "teen",
        *,
        language: str = "en",
        **_kw: Any,
    ) -> ResearchOutput:
        recorded["research_calls"].append(
            {"topic": topic, "concepts": concepts, "audience": audience, "language": language}
        )
        return ResearchOutput(
            facts=[
                {
                    "text": seg1_narration,
                    "source_url": "https://example.org/heart",
                }
            ],
            sources=[
                {
                    "title": "Heart Physiology",
                    "url": "https://example.org/heart",
                    "snippet": "Blood flow through chambers.",
                }
            ],
            cached=False,
        )

    async def _f13_draw(req: str, *, labels: bool = False, language: str = "en") -> DrawResult:
        recorded["f13_calls"].append({"request": req, "labels": labels, "language": language})
        return DrawResult(
            request=req,
            svg=SAMPLE_MULTILINE_DIAGRAM_SVG,
            kind="diagram",
            parts=[],
            labels=["Heart", "Left ventricle", "Aorta"],
            bytes=len(SAMPLE_MULTILINE_DIAGRAM_SVG.encode("utf-8")),
            ms=120,
        )

    async def _f13_translate(terms: list[str], lang: str) -> dict[str, str]:
        recorded["translate_calls"].append((list(terms), lang))
        if lang == "es":
            mapping = {
                "Human Heart Anatomy": "Anatomía del corazón humano",
                "Heart": "Corazón",
                "Left ventricle": "Ventrículo izquierdo",
                "Aorta": "Aorta",
                "Oxygen-rich blood": "Sangre rica en oxígeno",
            }
            return {t: mapping.get(t, t) for t in terms}
        if lang == "de":
            mapping = {
                "Human Heart Anatomy": "Anatomie des menschlichen Herzens",
                "Heart": "Herz",
                "Left ventricle": "Linke Herzkammer",
                "Aorta": "Aorta",
                "Oxygen-rich blood": "Sauerstoffreiches Blut",
            }
            return {t: mapping.get(t, t) for t in terms}
        return {t: t for t in terms}

    async def _tts(
        text: str,
        *,
        audience: str = "teen",
        voice_id: str | None = None,
        language: str = "en",
    ) -> SynthesizedSpeech:
        recorded["tts_calls"].append(
            {"text": text, "audience": audience, "voice_id": voice_id, "language": language}
        )
        words = [w for w in text.split() if w]
        timings = tuple(
            WordTiming(w, i * 0.35, (i + 1) * 0.35)
            for i, w in enumerate(words)
        )
        return SynthesizedSpeech(
            audio=FAKE_WAV,
            duration=max(5.5, len(words) * 0.35),
            voice_id=voice_id or "test-voice",
            format="wav",
            timings=timings,
        )

    class _NoopSandbox(WarmSandboxAdapter):
        async def acquire(self, lesson_id: str, settings: Settings) -> dict[str, Any]:
            return {"env_id": f"noop-{lesson_id}", "warm": True, "ms": 0}

        async def verify_batch(
            self, lesson_id: str, items: Any, settings: Settings
        ) -> dict[int, SandboxCheckResult]:
            return {it.idx: SandboxCheckResult(ok=True, ms=0) for it in items}

        async def release(self, lesson_id: str, settings: Settings) -> None:
            return None

    deps = PipelineDeps(
        run_skill_fn=_run_skill,
        research_fn=_research,
        f13_draw_fn=_f13_draw,
        f13_translate_fn=_f13_translate,
        tts_fn=_tts,
        sandbox=_NoopSandbox(),
        lanes=LessonLanes(f13_min_interval_s=0.0),
    )
    return deps, recorded


@pytest.mark.parametrize(
    ("lang", "prompt", "expected_label", "expected_question_substr"),
    [
        ("es", "¿Cómo bombea la sangre el corazón?", "Ventrículo izquierdo", "¿Qué cavidad"),
        ("de", "Wie pumpt das Herz Blut?", "Linke Herzkammer", "Welche Herzkammer"),
        ("en", "How does the heart pump blood?", "Left ventricle", "Which chamber"),
    ],
)
async def test_pipeline_propagates_language_end_to_end(
    lang: str,
    prompt: str,
    expected_label: str,
    expected_question_substr: str,
) -> None:
    cfg = Settings(_env_file=(), SUPABASE_URL="", SUPABASE_SERVICE_ROLE_KEY="")
    deps, recorded = _make_localized_pipeline_deps(lang)

    req = LessonCreateRequest(
        prompt=prompt,
        audience="teen",
        style="cutout",
        language=lang,
    )
    lesson = await run_build_lesson(
        f"lesson-{lang}-1",
        f"job-{lang}-1",
        req,
        owner_id="user-lang-test",
        settings=cfg,
        deps=deps,
    )

    assert lesson.status == "ready"
    assert lesson.language == lang

    # 1. Every planning skill received `language == lang`
    assert recorded["skill_calls"]
    for skill_name, payload in recorded["skill_calls"]:
        assert payload.get("language") == lang, f"{skill_name} did not receive language={lang}"

    # 2. Research received `language == lang`
    assert recorded["research_calls"]
    assert all(c["language"] == lang for c in recorded["research_calls"])

    # 3. F13 was ALWAYS requested in English (`language == "en"` and ASCII request)
    assert recorded["f13_calls"]
    for call in recorded["f13_calls"]:
        assert call["language"] == "en"
        assert call["request"].isascii()

    # 4. Label translation ran for es/de and did NOT run for en
    if lang == "en":
        assert recorded["translate_calls"] == []
    else:
        assert len(recorded["translate_calls"]) >= 1
        assert all(call_lang == lang for _, call_lang in recorded["translate_calls"])

    # 5. Gradium TTS used the exact `(lang, "teen")` voice UID and built localized captions
    expected_voice = voice_for_language(lang, "teen")
    assert recorded["tts_calls"]
    for tts_call in recorded["tts_calls"]:
        assert tts_call["voice_id"] == expected_voice
        assert tts_call["language"] == lang

    assert all(seg.captions for seg in lesson.segments)
    joined_captions = " ".join(w.w for seg in lesson.segments for w in seg.captions)
    if lang == "es":
        assert "corazón" in joined_captions.lower()
    elif lang == "de":
        assert "herz" in joined_captions.lower()
    else:
        assert "heart" in joined_captions.lower()

    # 6. Scene parts keep stable English `part_key` slugs while displaying localized `name` & `note`
    part_keys = {p.part_key for p in lesson.parts}
    assert "heart" in part_keys
    assert "left-ventricle" in part_keys
    part_names = {p.name for p in lesson.parts}
    assert expected_label in part_names

    # Stored SVG asset has localized visible text and intact English `data-label` / `data-part` slugs
    rec = LESSON_STORE.get(f"lesson-{lang}-1")
    assert rec is not None
    svg_assets = [data.decode("utf-8") for path, (data, _) in rec.assets.items() if path.endswith(".svg")]
    assert svg_assets
    svg_xml = svg_assets[0]
    assert 'data-label="left-ventricle"' in svg_xml
    assert 'data-part="left-ventricle"' in svg_xml
    root = ET.fromstring(svg_xml)
    svg_visible = " ".join("".join(root.itertext()).split())
    assert expected_label in svg_visible

    # 7. Checkpoints are in the learner's language
    assert len(lesson.checkpoints) == 1
    assert expected_question_substr in lesson.checkpoints[0].question
    assert expected_label in lesson.checkpoints[0].options


# ── 4. Live Acceptance Tests (Spanish + German Heart Lesson) ────────────────────────────────────────────────
def _live_language_keys_ready() -> bool:
    s = Settings(_env_file=(str(config_module.REPO_ROOT / ".env"),))
    c = s.configured()
    return c["f13"] and c["gemini"] and c["gradium"] and c["tavily"]


def _load_live_settings_without_supabase(monkeypatch: pytest.MonkeyPatch) -> Settings:
    """Load real F13/Gemini/Gradium/Tavily keys from `.env` while keeping test DB writes local in-memory."""
    for key in _SUPABASE_ENV_KEYS:
        monkeypatch.delenv(key, raising=False)
    env_file = str(config_module.REPO_ROOT / ".env")
    raw_cfg = Settings(_env_file=(env_file,))
    cfg = raw_cfg.model_copy(
        update={
            "SUPABASE_PROJECT_REF": "",
            "SUPABASE_URL": "",
            "SUPABASE_ANON_KEY": "",
            "SUPABASE_SERVICE_ROLE_KEY": "",
            "SUPABASE_DB_PASSWORD": "",
            "SUPABASE_JWT_SECRET": "",
        }
    )
    for field_name in ("ESPRESSO_API_KEY", "GEMINI_API_KEY", "GRADIUM_API_KEY", "TAVILY_API_KEY"):
        val = getattr(cfg, field_name, "").strip()
        if val:
            monkeypatch.setenv(field_name, val)
    return cfg


def _extract_svg_label_texts(svg_xml: str) -> list[str]:
    root = ET.fromstring(svg_xml)
    texts: list[str] = []
    for elem in root.iter():
        tag = elem.tag.split("}")[-1]
        if tag == "text":
            txt = (elem.text or "").strip()
            if txt:
                texts.append(txt)
    return texts


@pytest.mark.skipif(
    not (os.environ.get("RUN_LIVE_LANGUAGE") == "1" and _live_language_keys_ready()),
    reason="Set RUN_LIVE_LANGUAGE=1 with F13/Gemini/Gradium/Tavily keys in .env to run live language acceptance tests",
)
@pytest.mark.parametrize(
    ("lang", "prompt", "expected_markers"),
    [
        (
            "es",
            "¿Cómo bombea la sangre el corazón?",
            ("corazón", "sangre", "ventrículo", "aurícula", "válvula", "aorta", "arteria", "pulm"),
        ),
        (
            "de",
            "Wie pumpt das Herz Blut?",
            ("herz", "blut", "kammer", "vorhof", "klappe", "aorta", "vene", "arterie", "lunge"),
        ),
    ],
)
async def test_live_multilingual_heart_lesson_end_to_end(
    lang: str,
    prompt: str,
    expected_markers: tuple[str, ...],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Live acceptance (#58): Spanish & German heart lessons produce localized audio, captions, F13 labels & checkpoints."""
    cfg = _load_live_settings_without_supabase(monkeypatch)
    reset_supabase_clients()
    application = create_app(settings_override=cfg)

    transport = httpx.ASGITransport(app=application)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as ac:
        res = await ac.post(
            "/v1/lessons",
            json={
                "prompt": prompt,
                "audience": "teen",
                "style": "cutout",
                "language": lang,
            },
        )
        assert res.status_code == 202
        payload = res.json()
        lesson_id = payload["lesson_id"]
        job_id = payload["job_id"]

        job = get_job(job_id)
        assert job is not None
        lesson: Lesson = await job.wait()
        rec = LESSON_STORE.get(lesson_id)
        assert rec is not None

        assert lesson.status == "ready"
        assert lesson.language == lang
        assert rec.timings.get("voice_id") == voice_for_language(lang, "teen")
        assert len(lesson.scenes) >= 2
        assert len(lesson.segments) >= 2

        # 1. Narration & subtitles in target language
        full_narration = " ".join(seg.narration for seg in lesson.segments).lower()
        assert any(m in full_narration for m in expected_markers), f"Narration not in {lang}: {full_narration[:240]}"

        caption_words = [w.w for seg in lesson.segments for w in seg.captions]
        assert len(caption_words) >= 10
        joined_captions = " ".join(caption_words).lower()
        assert any(m in joined_captions for m in expected_markers)

        # 2. Synthesized Gradium WAV audio is real, non-empty RIFF WAVE
        first_audio_url = lesson.segments[0].audio
        assert first_audio_url
        audio_res = await ac.get(first_audio_url)
        assert audio_res.status_code == 200
        assert audio_res.content[:4] == b"RIFF"
        assert len(audio_res.content) > 4000

        # 3. F13 requests were made in English, while SVG labels & scene parts are localized with stable ASCII IDs
        for scene in lesson.scenes:
            assert scene.f13_request.isascii(), f"F13 request was not English ASCII: {scene.f13_request}"

        svg_res = await ac.get(lesson.segments[0].svg)
        assert svg_res.status_code == 200
        svg_xml = svg_res.text
        ET.fromstring(svg_xml)

        data_labels = re.findall(r'data-label="([^"]+)"', svg_xml)
        for dl in data_labels:
            assert dl.isascii(), f"data-label slug mutated to non-ASCII: {dl}"

        all_part_text = " ".join(
            [*(p.name for p in lesson.parts), *(p.note for p in lesson.parts), *_extract_svg_label_texts(svg_xml)]
        ).lower()
        assert any(m in all_part_text for m in expected_markers), (
            f"Part labels/notes not localized to {lang}: {all_part_text[:300]}"
        )

        # 4. Checkpoints in target language
        assert len(lesson.checkpoints) >= 1
        cp_blob = " ".join(
            f"{cp.question} {' '.join(cp.options)}" for cp in lesson.checkpoints
        ).lower()
        assert any(m in cp_blob for m in expected_markers), f"Checkpoints not in {lang}: {cp_blob[:240]}"

        svg_labels_sample = _extract_svg_label_texts(svg_xml)[:10]
        caption_sample = [
            {"w": w.w, "t": w.t, "d": w.d}
            for w in lesson.segments[0].captions[:12]
        ]
        cp0 = lesson.checkpoints[0]
        print(f"\n=== LIVE MULTILINGUAL LESSON ({lang}) ===")
        print(f"  prompt: {prompt}")
        print(f"  title: {lesson.title}")
        print(f"  language: {lesson.language} | voice_id: {rec.timings.get('voice_id')}")
        print(
            f"  timings_ms: first_segment={rec.timings.get('first_segment_ready_ms')}, "
            f"playable_15s={rec.timings.get('playable_15s_ms')}, total={rec.timings.get('total_ms')}"
        )
        print(
            f"  seg0_audio: url={first_audio_url}, header={audio_res.content[:4]!r}, "
            f"bytes={len(audio_res.content)}, duration_ms={lesson.segments[0].duration_ms}"
        )
        print(f"  seg0_narration: {lesson.segments[0].narration}")
        print(f"  seg0_subtitles_sample ({len(lesson.segments[0].captions)} words): {caption_sample}")
        print(f"  f13_requests (English): {[s.f13_request for s in lesson.scenes]}")
        print(f"  svg_data_label_slugs (ASCII): {data_labels[:10]}")
        print(f"  svg_translated_labels: {svg_labels_sample}")
        print(
            f"  scene0_parts: "
            f"{[{'part_key': p.part_key, 'name': p.name, 'note': p.note} for p in lesson.scenes[0].parts[:6]]}"
        )
        print(
            f"  checkpoint0: quiz_id={cp0.quiz_id}, kind={cp0.kind}, "
            f"question={cp0.question!r}, options={cp0.options}, points={cp0.points}"
        )
