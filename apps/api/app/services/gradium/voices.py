"""Language-aware Gradium voice & STT selection (`en`, `de`, `es`, `fr`, `pt`).

Maps `(language, audience)` to verified flagship voices from the Gradium voice
catalog (`https://docs.gradium.ai/llms.txt`) while keeping English (`en`) defaults
and environment overrides 100% identical to `app.services.gradium.config`.
"""
from __future__ import annotations

import os
import re
from typing import Final

from app.services.gradium.config import (
    AUDIENCES,
    DEFAULT_AUDIENCE,
    Audience,
    get_audience_voices,
    voice_for_audience,
)

# Languages supported natively by Gradium flagship TTS voices and STT (`json_config.language`).
SUPPORTED_VOICE_LANGUAGES: Final[frozenset[str]] = frozenset({"en", "de", "es", "fr", "pt"})
DEMO_LANGUAGES: Final[tuple[str, ...]] = ("en", "de", "es", "fr", "pt")

# Human-readable English names used when instructing Gemini skills / label translation.
LANGUAGE_NAMES: Final[dict[str, str]] = {
    "en": "English",
    "de": "German",
    "es": "Spanish",
    "fr": "French",
    "pt": "Portuguese",
    "it": "Italian",
    "nl": "Dutch",
    "pl": "Polish",
    "uk": "Ukrainian",
    "tr": "Turkish",
    "sv": "Swedish",
    "ja": "Japanese",
    "ko": "Korean",
    "zh": "Chinese",
    "ar": "Arabic",
    "hi": "Hindi",
}

# Verified Gradium flagship catalog voice UIDs per `(language, audience)`:
# - de: Carlotta (lively/playful), Mats (sparky/attentive), Anton (engaging adult explainer)
# - es: Vera (expressive young voice), Mateo (sparky/attentive), Nerea (clear/measured adult)
# - fr: Baptiste (lively/playful), Apolline (sparky/attentive), Armand (crisp/resonant adult)
# - pt: Isadora (upbeat young voice), Davi (confident/energetic), Salvador (crisp/focused adult)
NON_ENGLISH_VOICES: Final[dict[str, dict[Audience, str]]] = {
    "de": {
        "kid": "KTGOT2zKx4qk7BbF",
        "teen": "Kf5m22mROozoMWj3",
        "adult": "3ZKKapPOvuWFcw9f",
    },
    "es": {
        "kid": "iTQW2xFICXk8riV4",
        "teen": "sVLgzKMqaptUdaY8",
        "adult": "EQcQFGkYfMn5YJgx",
    },
    "fr": {
        "kid": "rqqeErpASHVQXHDd",
        "teen": "6oIkS98REoVZ1dEw",
        "adult": "F7Iib4MAyHIRed0x",
    },
    "pt": {
        "kid": "CtNvKUUMrx1h56ih",
        "teen": "NuUr_x5V90hSHzCJ",
        "adult": "GTvrC7KoMrh0b4aH",
    },
}

_LANG_SUBTAG_RE = re.compile(r"^[a-z]{2,3}$")


def normalize_language_code(language: str | None) -> str:
    """Normalize a BCP-47 / locale tag (e.g. `'es-ES'`, `'de_DE'`, `'EN'`) to its lowercase primary code."""
    if language is None or not isinstance(language, str):
        return "en"
    cleaned = language.strip().replace("_", "-")
    if not cleaned:
        return "en"
    if cleaned.lower() == "any":
        return "en"
    primary = cleaned.split("-", 1)[0].strip().lower()
    if _LANG_SUBTAG_RE.match(primary):
        return primary
    return "en"


def language_display_name(language: str | None) -> str:
    """Return a clear English name for `language` (e.g. `'es'` -> `'Spanish'`)."""
    code = normalize_language_code(language)
    return LANGUAGE_NAMES.get(code, code)


def _normalize_audience(audience: Audience | str | None) -> Audience:
    if audience is None or not str(audience).strip():
        return DEFAULT_AUDIENCE
    key = str(audience).strip().lower()
    if key not in AUDIENCES:
        allowed = ", ".join(sorted(AUDIENCES))
        raise ValueError(f"Unknown audience {audience!r}; expected one of: {allowed}.")
    return key  # type: ignore[return-value]


def get_language_voices(language: str | None = "en") -> dict[Audience, str]:
    """Return the `(kid, teen, adult)` Gradium voice map for `language`, honouring env overrides."""
    lang = normalize_language_code(language)
    if lang == "en" or lang not in NON_ENGLISH_VOICES:
        return get_audience_voices()

    defaults = NON_ENGLISH_VOICES[lang]
    lang_upper = lang.upper()
    lang_default = (os.environ.get(f"GRADIUM_VOICE_{lang_upper}") or "").strip()
    return {
        "kid": (os.environ.get(f"GRADIUM_VOICE_{lang_upper}_KID") or "").strip()
        or lang_default
        or defaults["kid"],
        "teen": (os.environ.get(f"GRADIUM_VOICE_{lang_upper}_TEEN") or "").strip()
        or lang_default
        or defaults["teen"],
        "adult": (os.environ.get(f"GRADIUM_VOICE_{lang_upper}_ADULT") or "").strip()
        or lang_default
        or defaults["adult"],
    }


def voice_for_language(
    language: str | None = "en",
    audience: Audience | str | None = DEFAULT_AUDIENCE,
) -> str:
    """Resolve the Gradium `voice_id` for `(language, audience)`."""
    aud = _normalize_audience(audience)
    lang = normalize_language_code(language)
    if lang == "en":
        return voice_for_audience(aud)
    voices = get_language_voices(lang)
    return voices[aud]


def stt_language_for_lesson(language: str | None) -> str:
    """Return the Gradium STT `json_config.language` value (`en|fr|de|es|pt|any`) for a lesson."""
    if language is None or not isinstance(language, str) or not language.strip():
        return "en"
    raw = language.strip().lower()
    if raw == "any":
        return "any"
    code = normalize_language_code(raw)
    if code in SUPPORTED_VOICE_LANGUAGES:
        return code
    return "any"
