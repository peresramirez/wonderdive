"""Lesson-wide presentation profile: single voice, language, audience, and F13 visual style lock.

Ensures every downstream generation for a lesson — main lesson blocks, part dive-in explainers,
selected-area created dive-ins, uncovered-question bonus levels, `/ask` spoken answers, and
quiz checkpoint narration — locks onto the exact same Gradium `voice_id`, `language`, `audience`,
`speaking_rate`, and F13 `visual_style` instructions stored when the lesson was created.
"""
from __future__ import annotations

import hashlib
import inspect
import logging
import re
from collections.abc import Awaitable, Callable, Mapping
from typing import Any, Final

from app.core.logging import safe_log
from app.models.common import Audience, VisualStyle
from app.models.lessons import Checkpoint, Lesson, LessonPresentationProfile, ScenePart
from app.services.gradium.client import (
    TTS_CACHE,
    GradiumService,
    SynthesizedSpeech,
    TTSCache,
    cache_key,
    get_gradium_service,
)
from app.services.gradium.config import (
    AUDIENCES,
    DEFAULT_AUDIENCE,
    MAX_TTS_CHARS,
    SHORT_TTS_MAX_CHARS,
    resolve_speaking_rate,
    resolve_voice_id,
)
from app.services.gradium.voices import normalize_language_code

logger = logging.getLogger("app.services.gradium.profile")

VISUAL_STYLES: Final[frozenset[str]] = frozenset({"cutout", "clips", "photo"})
DEFAULT_VISUAL_STYLE: Final[VisualStyle] = "cutout"

F13_STYLE_INSTRUCTIONS: Final[dict[VisualStyle, str]] = {
    "cutout": (
        "Visual style 'cutout' (vector cut-out textbook diagram): write concise English textbook "
        "diagram requests (<= 12 words) ending with ', labelled' so F13 produces a clean flat vector "
        "diagram with distinct addressable parts."
    ),
    "photo": (
        "Visual style 'photo' (drawing-to-photo reveal): write structurally faithful English textbook "
        "diagram or concrete object requests (<= 12 words) ending with ', labelled' suitable for "
        "aligned F13 photo-reveal (photo=True)."
    ),
    "clips": (
        "Visual style 'clips' (cinematic vector + motion clips): write crisp, high-contrast English "
        "textbook vector diagram requests (<= 12 words) ending with ', labelled' framed consistently "
        "with intercut motion scenes."
    ),
}


def normalize_visual_style(style: VisualStyle | str | None) -> VisualStyle:
    """Normalize a visual style string onto `'cutout' | 'clips' | 'photo'` (default `'cutout'`)."""
    if isinstance(style, str):
        cleaned = style.strip().lower()
        if cleaned in VISUAL_STYLES:
            return cleaned  # type: ignore[return-value]
    return DEFAULT_VISUAL_STYLE


def normalize_profile_audience(audience: Audience | str | None) -> Audience:
    """Normalize an audience value onto `'kid' | 'teen' | 'adult'` (default `'teen'`)."""
    if isinstance(audience, str):
        cleaned = audience.strip().lower()
        if cleaned in AUDIENCES:
            return cleaned  # type: ignore[return-value]
    return DEFAULT_AUDIENCE


def normalize_profile_language(language: str | None) -> str:
    """Preserve valid 2..10 char language tags while normalizing blank/invalid inputs to `'en'`."""
    if isinstance(language, str):
        cleaned = language.strip()
        if 2 <= len(cleaned) <= 10:
            return cleaned
    return normalize_language_code(language)


def f13_style_instructions(visual_style: VisualStyle | str | None = DEFAULT_VISUAL_STYLE) -> str:
    """Return the F13 prompt & rendering style instructions for `visual_style`."""
    norm = normalize_visual_style(visual_style)
    return F13_STYLE_INSTRUCTIONS[norm]


def f13_photo_for_style(
    visual_style: VisualStyle | str | None,
    *,
    flag_photo_reveal: bool = True,
) -> bool:
    """Return True when F13 `draw(..., photo=True)` should be requested for `visual_style`."""
    return normalize_visual_style(visual_style) == "photo" and bool(flag_photo_reveal)


def build_presentation_profile(
    *,
    language: str | None = "en",
    audience: Audience | str | None = DEFAULT_AUDIENCE,
    visual_style: VisualStyle | str | None = DEFAULT_VISUAL_STYLE,
    voice_id: str | None = None,
    speaking_rate: float | None = None,
) -> LessonPresentationProfile:
    """Construct a locked `LessonPresentationProfile` at lesson creation time."""
    norm_aud = normalize_profile_audience(audience)
    norm_style = normalize_visual_style(visual_style)
    norm_lang = normalize_profile_language(language)
    norm_rate = resolve_speaking_rate(speaking_rate)
    locked_voice = resolve_voice_id(voice_id, audience=norm_aud, language=norm_lang)
    return LessonPresentationProfile(
        voice_id=locked_voice,
        language=norm_lang,
        audience=norm_aud,
        visual_style=norm_style,
        speaking_rate=norm_rate,
    )


def _extract_mapping_profile(raw: Any) -> dict[str, Any]:
    if isinstance(raw, LessonPresentationProfile):
        return raw.model_dump(mode="python")
    if isinstance(raw, Mapping):
        nested = raw.get("presentation_profile")
        if isinstance(nested, LessonPresentationProfile):
            return nested.model_dump(mode="python")
        if isinstance(nested, Mapping):
            return dict(nested)
        return dict(raw)
    return {}


def resolve_lesson_presentation_profile(
    lesson: Lesson | Mapping[str, Any] | None = None,
    *,
    stored_meta: Mapping[str, Any] | None = None,
    voice_id: str | None = None,
    language: str | None = None,
    audience: Audience | str | None = None,
    visual_style: VisualStyle | str | None = None,
    speaking_rate: float | None = None,
) -> LessonPresentationProfile:
    """Resolve the authoritative `LessonPresentationProfile` for `lesson` + persisted store/DB meta.

    A locked `voice_id` stored on `lesson` or `stored_meta` is preserved even if caller passes
    generic `audience` or `language` defaults, unless an explicit `voice_id` override is given.
    """
    meta_dict = _extract_mapping_profile(stored_meta)
    raw_meta = dict(stored_meta) if isinstance(stored_meta, Mapping) else {}

    lesson_profile: LessonPresentationProfile | None = None
    lesson_voice: str | None = None
    lesson_lang: str | None = None
    lesson_aud: str | None = None
    lesson_style: str | None = None
    lesson_rate: float | None = None

    if isinstance(lesson, Lesson):
        lesson_profile = lesson.presentation_profile
        lesson_voice = lesson.voice_id
        lesson_lang = lesson.language
        lesson_aud = lesson.audience
        lesson_style = lesson.style
        lesson_rate = lesson.speaking_rate
    elif isinstance(lesson, Mapping):
        pp = lesson.get("presentation_profile")
        if isinstance(pp, LessonPresentationProfile):
            lesson_profile = pp
        elif isinstance(pp, Mapping) and pp.get("voice_id"):
            try:
                lesson_profile = LessonPresentationProfile.model_validate(pp)
            except Exception:
                lesson_profile = None
        lesson_voice = str(lesson["voice_id"]).strip() if lesson.get("voice_id") else None
        lesson_lang = str(lesson["language"]).strip() if lesson.get("language") else None
        lesson_aud = str(lesson["audience"]).strip() if lesson.get("audience") else None
        lesson_style = (
            str(lesson.get("visual_style") or lesson.get("style") or "").strip() or None
        )
        if lesson.get("speaking_rate") is not None:
            try:
                lesson_rate = float(lesson["speaking_rate"])
            except (TypeError, ValueError):
                lesson_rate = None

    eff_lang = (
        (language.strip() if isinstance(language, str) and language.strip() else None)
        or (lesson_profile.language if lesson_profile is not None else None)
        or (str(meta_dict.get("language")).strip() if meta_dict.get("language") else None)
        or (str(raw_meta.get("language")).strip() if raw_meta.get("language") else None)
        or lesson_lang
        or "en"
    )
    eff_aud = (
        (audience.strip() if isinstance(audience, str) and audience.strip() else None)
        or (lesson_profile.audience if lesson_profile is not None else None)
        or (str(meta_dict.get("audience")).strip() if meta_dict.get("audience") else None)
        or (str(raw_meta.get("audience")).strip() if raw_meta.get("audience") else None)
        or lesson_aud
        or DEFAULT_AUDIENCE
    )
    eff_style = (
        (visual_style.strip() if isinstance(visual_style, str) and visual_style.strip() else None)
        or (lesson_profile.visual_style if lesson_profile is not None else None)
        or (
            str(meta_dict.get("visual_style") or meta_dict.get("style")).strip()
            if (meta_dict.get("visual_style") or meta_dict.get("style"))
            else None
        )
        or (
            str(raw_meta.get("visual_style") or raw_meta.get("style")).strip()
            if (raw_meta.get("visual_style") or raw_meta.get("style"))
            else None
        )
        or lesson_style
        or DEFAULT_VISUAL_STYLE
    )

    eff_rate: float | None = speaking_rate
    if eff_rate is None and lesson_profile is not None:
        eff_rate = lesson_profile.speaking_rate
    if eff_rate is None:
        for candidate_rate in (meta_dict.get("speaking_rate"), raw_meta.get("speaking_rate"), lesson_rate):
            if candidate_rate is not None:
                try:
                    eff_rate = float(candidate_rate)
                    break
                except (TypeError, ValueError):
                    continue

    eff_voice = (
        (voice_id.strip() if isinstance(voice_id, str) and voice_id.strip() else None)
        or (lesson_profile.voice_id if lesson_profile is not None else None)
        or (str(meta_dict.get("voice_id")).strip() if meta_dict.get("voice_id") else None)
        or (str(raw_meta.get("voice_id")).strip() if raw_meta.get("voice_id") else None)
        or lesson_voice
    )

    return build_presentation_profile(
        language=eff_lang,
        audience=eff_aud,
        visual_style=eff_style,
        voice_id=eff_voice,
        speaking_rate=eff_rate,
    )


def lesson_voice_profile(
    lesson: Lesson | Mapping[str, Any] | str | None,
    *,
    stored_meta: Mapping[str, Any] | None = None,
) -> tuple[str, str, Audience, VisualStyle]:
    """Return `(voice_id, language, audience, visual_style)` for `lesson` (or `lesson_id`).

    Automatically consults `LESSON_STORE` when `stored_meta` is omitted so routes like
    `/v1/lessons/{id}/ask` and the ADK `/agent` router get the exact locked lesson voice
    and visual style in a single call.
    """
    target_lesson: Lesson | Mapping[str, Any] | None
    eff_meta = stored_meta

    lesson_id: str | None = None
    if isinstance(lesson, str):
        lesson_id = lesson.strip() or None
        target_lesson = None
    elif isinstance(lesson, Lesson):
        lesson_id = lesson.id
        target_lesson = lesson
    elif isinstance(lesson, Mapping):
        raw_id = lesson.get("id") or lesson.get("lesson_id")
        lesson_id = str(raw_id).strip() if raw_id else None
        target_lesson = lesson
    else:
        target_lesson = None

    if lesson_id and eff_meta is None:
        try:
            from app.jobs.build_lesson import LESSON_STORE

            rec = LESSON_STORE.get(lesson_id)
            if rec is not None:
                if target_lesson is None:
                    target_lesson = rec.lesson
                eff_meta = rec.timings
        except Exception:
            pass

    profile = resolve_lesson_presentation_profile(target_lesson, stored_meta=eff_meta)
    return (profile.voice_id, profile.language, profile.audience, profile.visual_style)


def format_checkpoint_narration(
    checkpoint: Checkpoint | Mapping[str, Any],
    *,
    include_options: bool = True,
) -> str:
    """Build clean spoken narration text for a quiz checkpoint question (and optional choices)."""
    if isinstance(checkpoint, Checkpoint):
        question = checkpoint.question.strip()
        options = list(checkpoint.options)
    else:
        question = str(checkpoint.get("question") or "").strip()
        options = [str(o).strip() for o in (checkpoint.get("options") or []) if str(o).strip()]

    question = re.sub(r"\s+", " ", question).strip()
    if not question:
        raise ValueError("Checkpoint question must not be blank.")
    if not include_options or not options:
        return question[:MAX_TTS_CHARS]

    joined_opts = ". ".join(options[:6])
    candidate = f"{question} {joined_opts}".strip()
    if len(candidate) <= MAX_TTS_CHARS:
        return candidate
    return question[:MAX_TTS_CHARS]


async def synthesize_for_profile(
    text: str,
    profile: LessonPresentationProfile,
    *,
    fmt: str = "wav",
    service: GradiumService | None = None,
) -> SynthesizedSpeech:
    """Synthesize `text` locked to `profile.voice_id`, `profile.audience`, `profile.language`, and `profile.speaking_rate`."""
    svc = service or get_gradium_service()
    return await svc.tts_with_timings(
        text,
        voice_id=profile.voice_id,
        fmt=fmt,
        audience=profile.audience,
        language=profile.language,
        speaking_rate=profile.speaking_rate,
    )


async def synthesize_quiz_narration(
    checkpoint: Checkpoint | Mapping[str, Any],
    profile: LessonPresentationProfile,
    *,
    include_options: bool = False,
    fmt: str = "wav",
    service: GradiumService | None = None,
) -> SynthesizedSpeech:
    """Synthesize quiz checkpoint narration using the lesson's locked `LessonPresentationProfile`."""
    spoken = format_checkpoint_narration(checkpoint, include_options=include_options)
    return await synthesize_for_profile(spoken, profile, fmt=fmt, service=service)


def spoken_audio_id(text: str, voice_id: str, *, fmt: str = "wav") -> str:
    """Return a deterministic clip ID keyed on `(voice_id, fmt, text)` so spoken answers cache per voice & format."""
    norm_text = re.sub(r"\s+", " ", (text or "").strip())
    norm_fmt = (fmt or "wav").strip().lower() or "wav"
    if norm_fmt == "wav":
        raw_key = f"{voice_id.strip()}\0{norm_text}"
    else:
        raw_key = f"{voice_id.strip()}\0{norm_fmt}\0{norm_text}"
    digest = hashlib.sha256(raw_key.encode("utf-8")).hexdigest()[:32]
    return f"tts-{digest}"


def format_prepared_part_spoken_text(
    part_name: str,
    part_note: str,
    *,
    max_chars: int = SHORT_TTS_MAX_CHARS,
) -> str:
    """Format the concise spoken answer line for a prepared `ScenePart` note (matching `/ask`)."""
    note = (part_note or "").strip().rstrip(".")
    name = (part_name or "").strip()
    if not note:
        return ""
    if name and name.casefold() in note.casefold():
        raw = f"{note}."
    elif name:
        raw = f"{name}: {note}."
    else:
        raw = f"{note}."
    raw = raw[:320]
    cleaned = re.sub(r"\s+", " ", raw).strip()
    if len(cleaned) <= max_chars:
        return cleaned
    cut = cleaned[: max_chars - 1].rsplit(" ", 1)[0].rstrip(",;:")
    return f"{cut}." if cut and cut[-1] not in ".!?" else (cut or cleaned[:max_chars])


def get_cached_spoken_speech(
    text: str,
    voice_id: str,
    *,
    fmt: str = "wav",
    speaking_rate: float | None = None,
    cache: TTSCache | None = None,
) -> SynthesizedSpeech | None:
    """Look up a cached spoken clip by `(text, voice_id)` without acquiring a Gradium session."""
    cleaned = re.sub(r"\s+", " ", (text or "").strip())
    if not cleaned or not voice_id or not voice_id.strip():
        return None
    target_cache = cache or TTS_CACHE
    key = cache_key(cleaned, voice_id.strip(), fmt, speaking_rate=speaking_rate)
    return target_cache.get(key)


def put_cached_spoken_speech(
    text: str,
    voice_id: str,
    speech: SynthesizedSpeech,
    *,
    fmt: str = "wav",
    speaking_rate: float | None = None,
    cache: TTSCache | None = None,
) -> None:
    """Store a synthesized spoken clip in `TTS_CACHE` keyed by `(text, voice_id)`."""
    cleaned = re.sub(r"\s+", " ", (text or "").strip())
    if not cleaned or not voice_id or not voice_id.strip() or not speech.audio:
        return
    target_cache = cache or TTS_CACHE
    key = cache_key(cleaned, voice_id.strip(), fmt, speaking_rate=speaking_rate)
    target_cache.put(key, speech)


async def pre_synthesize_lesson_part_notes(
    lesson: Lesson,
    *,
    profile: LessonPresentationProfile | None = None,
    tts_fn: Callable[..., Awaitable[SynthesizedSpeech]] | None = None,
    upload_fn: Callable[[str, bytes, str], Awaitable[tuple[str, str]]] | None = None,
    service: GradiumService | None = None,
    cache: TTSCache | None = None,
    max_parts: int = 12,
) -> dict[tuple[int, str], tuple[str, str]]:
    """Pre-synthesize prepared part answers in the lesson's locked voice and warm `TTS_CACHE`.

    Executes sequentially (never fanning out across Gradium's 2-session cap), deduplicates
    identical spoken lines within the lesson, warms `TTS_CACHE` by `(text, voice_id)`, and
    populates `ScenePart.note_audio_url` on `lesson.scenes` and `lesson.parts`.
    """
    if max_parts <= 0:
        return {}
    locked = profile or resolve_lesson_presentation_profile(lesson)
    target_cache = cache or TTS_CACHE

    prioritized: list[ScenePart] = []
    secondary: list[ScenePart] = []
    if lesson.scenes:
        for sc in lesson.scenes:
            for part in sc.parts:
                if len((part.note or "").strip()) < 8:
                    continue
                if part.note_audio_url and part.note_audio_url.startswith(("http://", "https://", "/v1/lessons/")):
                    continue
                if sc.dive_into and part.part_key == sc.dive_into:
                    prioritized.append(part)
                else:
                    secondary.append(part)
    else:
        for part in lesson.parts:
            if len((part.note or "").strip()) < 8:
                continue
            if part.note_audio_url and part.note_audio_url.startswith(("http://", "https://", "/v1/lessons/")):
                continue
            secondary.append(part)

    candidates = [*prioritized, *secondary][: max(0, int(max_parts))]
    if not candidates:
        return {}

    synth_by_text: dict[str, SynthesizedSpeech] = {}
    uploaded: dict[tuple[int, str], tuple[str, str]] = {}
    url_by_key: dict[tuple[int, str], str] = {}

    for part in candidates:
        spoken = format_prepared_part_spoken_text(part.name, part.note)
        if not spoken:
            continue

        speech = synth_by_text.get(spoken) or get_cached_spoken_speech(
            spoken,
            locked.voice_id,
            fmt="wav",
            speaking_rate=locked.speaking_rate,
            cache=target_cache,
        )
        if speech is None:
            try:
                if tts_fn is not None:
                    sig = inspect.signature(tts_fn)
                    params = sig.parameters
                    accepts_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
                    call_kw: dict[str, Any] = {}
                    if "voice_id" in params or accepts_kw:
                        call_kw["voice_id"] = locked.voice_id
                    if "language" in params or accepts_kw:
                        call_kw["language"] = locked.language
                    if "audience" in params or accepts_kw:
                        call_kw["audience"] = locked.audience
                    if locked.speaking_rate is not None and ("speaking_rate" in params or accepts_kw):
                        call_kw["speaking_rate"] = locked.speaking_rate
                    speech = await tts_fn(spoken, **call_kw)
                else:
                    speech = await synthesize_for_profile(spoken, locked, fmt="wav", service=service)
            except Exception as exc:
                logger.warning(
                    "Prepared part note TTS skipped lesson=%s part=%s err=%s",
                    safe_log(lesson.id),
                    safe_log(part.part_key),
                    safe_log(type(exc).__name__),
                )
                continue

        if speech is None or not speech.audio:
            continue

        synth_by_text[spoken] = speech
        put_cached_spoken_speech(
            spoken,
            locked.voice_id,
            speech,
            fmt="wav",
            speaking_rate=locked.speaking_rate,
            cache=target_cache,
        )

        rel_path = f"audio/parts/{part.scene_idx}-{part.part_key}.wav"
        if upload_fn is not None:
            try:
                storage_path, audio_url = await upload_fn(rel_path, speech.audio, "audio/wav")
            except Exception as exc:
                logger.warning(
                    "Prepared part note upload skipped lesson=%s part=%s err=%s",
                    safe_log(lesson.id),
                    safe_log(part.part_key),
                    safe_log(type(exc).__name__),
                )
                storage_path = f"lessons/{lesson.id}/{rel_path}"
                audio_url = f"/v1/lessons/{lesson.id}/assets/{rel_path}"
        else:
            storage_path = f"lessons/{lesson.id}/{rel_path}"
            audio_url = f"/v1/ask/audio/{spoken_audio_id(spoken, locked.voice_id)}.wav"

        uploaded[(part.scene_idx, part.part_key)] = (storage_path, audio_url)
        url_by_key[(part.scene_idx, part.part_key)] = audio_url

    if url_by_key:
        for sc in lesson.scenes:
            for p in sc.parts:
                new_url = url_by_key.get((p.scene_idx, p.part_key))
                if new_url:
                    p.note_audio_url = new_url
        if lesson.scenes:
            lesson.parts = [p for sc in lesson.scenes for p in sc.parts]
        else:
            for p in lesson.parts:
                new_url = url_by_key.get((p.scene_idx, p.part_key))
                if new_url:
                    p.note_audio_url = new_url

    return uploaded
