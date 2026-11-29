"""Gradium service configuration: audience voices, limits, and defaults.

Server-only configuration. `GRADIUM_API_KEY` stays on the server and is never
returned to browsers or written to logs.
"""
from __future__ import annotations

import os
from typing import Final, Literal
from urllib.parse import urlsplit

from dotenv import dotenv_values

from app.core.config import _active_env_files

Audience = Literal["kid", "teen", "adult"]

AUDIENCES: Final[frozenset[str]] = frozenset({"kid", "teen", "adult"})
DEFAULT_AUDIENCE: Final[Audience] = "teen"

# Curated English voices from the Gradium catalog:
# - kid:   Zoey   (playful, upbeat, warm tone for younger learners)
# - teen:  Gradium flagship quickstart voice (used in labs/zoom-theatre; default audience)
# - adult: Harvey (clear diction, brisk efficiency, deeper explanatory tone)
AUDIENCE_VOICES: Final[dict[Audience, str]] = {
    "kid": "NbpkqMVS3CJeq2j8",
    "teen": "Bla6SbVMczYnOhfK",
    "adult": "yk2FCQroF3f6O5Zg",
}

DEFAULT_BASE_URL: Final[str] = "https://api.gradium.ai/api/"
DEFAULT_GRADIUM_REGION_HOST: Final[str] = "eu.api.gradium.ai"
GRADIUM_REGION_HOST: Final[str] = DEFAULT_GRADIUM_REGION_HOST

# Gradium allows at most 2 concurrent sessions per API key (TTS + STT count together).
MAX_CONCURRENT_SESSIONS: Final[int] = 2

# Retry / backoff policy for "Concurrency limit exceeded" and transient 429/5xx errors.
MAX_ATTEMPTS: Final[int] = 5
INITIAL_BACKOFF_S: Final[float] = 0.6
MAX_BACKOFF_S: Final[float] = 6.0

# Timeouts so a stalled upstream socket never holds a pool slot indefinitely.
TTS_TIMEOUT_S: Final[float] = 30.0
TOKEN_TIMEOUT_S: Final[float] = 10.0

# Character limits (`docs.gradium.ai/guides/limits.md` & `docs/api.md`).
MAX_TTS_CHARS: Final[int] = 1500
SHORT_TTS_MAX_CHARS: Final[int] = 400

# In-memory LRU cache capacity for synthesized segments.
CACHE_MAX_ENTRIES: Final[int] = 256

# Default compressed spoken-answer format & bitrate (24–48 kbps target).
ANSWER_AUDIO_FORMAT: Final[str] = "mp3"
ANSWER_MP3_BITRATE_KBPS: Final[int] = 32
MIN_ANSWER_BITRATE_KBPS: Final[int] = 24
MAX_ANSWER_BITRATE_KBPS: Final[int] = 48

SUPPORTED_OUTPUT_FORMATS: Final[frozenset[str]] = frozenset(
    {
        "wav",
        "mp3",
        "pcm",
        "opus",
        "ogg",
        "pcm_8000",
        "pcm_16000",
        "pcm_22050",
        "pcm_24000",
        "pcm_44100",
        "pcm_48000",
        "ulaw_8000",
        "mulaw_8000",
        "alaw_8000",
    }
)


def resolve_audio_bitrate_kbps(bitrate_kbps: int | None = None) -> int:
    """Validate compressed TTS bitrate in `[24, 48]` kbps (defaults to `32` kbps)."""
    if bitrate_kbps is None:
        return ANSWER_MP3_BITRATE_KBPS
    if isinstance(bitrate_kbps, bool) or not isinstance(bitrate_kbps, int):
        raise ValueError(f"Invalid bitrate_kbps {bitrate_kbps!r}; expected an int in [24, 48].")
    if not (MIN_ANSWER_BITRATE_KBPS <= bitrate_kbps <= MAX_ANSWER_BITRATE_KBPS):
        raise ValueError(
            f"bitrate_kbps {bitrate_kbps!r} out of bounds; expected {MIN_ANSWER_BITRATE_KBPS}..{MAX_ANSWER_BITRATE_KBPS} kbps."
        )
    return bitrate_kbps


def get_audience_voices() -> dict[Audience, str]:
    """Return the configured Gradium voice UID per audience, allowing env overrides."""
    default_teen = (os.environ.get("GRADIUM_VOICE_ID") or "").strip() or AUDIENCE_VOICES["teen"]
    return {
        "kid": (os.environ.get("GRADIUM_VOICE_KID") or "").strip() or AUDIENCE_VOICES["kid"],
        "teen": (os.environ.get("GRADIUM_VOICE_TEEN") or "").strip() or default_teen,
        "adult": (os.environ.get("GRADIUM_VOICE_ADULT") or "").strip() or AUDIENCE_VOICES["adult"],
    }


def voice_for_audience(audience: Audience | str | None = None) -> str:
    """Return the Gradium `voice_id` for `kid`, `teen`, or `adult` (defaults to `teen`)."""
    voices = get_audience_voices()
    if audience is None or not str(audience).strip():
        return voices[DEFAULT_AUDIENCE]
    key = str(audience).strip().lower()
    if key not in AUDIENCES:
        allowed = ", ".join(sorted(AUDIENCES))
        raise ValueError(f"Unknown audience {audience!r}; expected one of: {allowed}.")
    return voices[key]  # type: ignore[index]


def resolve_speaking_rate(speaking_rate: float | None = None) -> float | None:
    """Validate an optional speaking rate (`0.25 < rate <= 4.0`), honouring `GRADIUM_SPEAKING_RATE`."""
    raw_val: float | str | None = speaking_rate
    if raw_val is None:
        env_raw = (os.environ.get("GRADIUM_SPEAKING_RATE") or "").strip()
        if not env_raw:
            return None
        raw_val = env_raw
    try:
        rate = float(raw_val)
    except (TypeError, ValueError):
        raise ValueError(f"Invalid speaking_rate {speaking_rate!r}; expected a finite float in (0.25, 4.0].") from None
    if not (0.25 < rate <= 4.0):
        raise ValueError(f"speaking_rate {rate!r} out of bounds; expected 0.25 < rate <= 4.0.")
    return round(rate, 3)


def resolve_voice_id(
    voice_id: str | None = None,
    *,
    audience: Audience | str | None = None,
    language: str | None = None,
) -> str:
    """Resolve an explicit `voice_id` (or audience alias) with `(language, audience)` fallback."""
    if voice_id is not None and isinstance(voice_id, str) and voice_id.strip():
        candidate = voice_id.strip()
        if candidate.lower() in AUDIENCES:
            if language is not None and str(language).strip():
                from app.services.gradium.voices import voice_for_language

                return voice_for_language(language, candidate)
            return voice_for_audience(candidate)
        return candidate
    if language is not None and str(language).strip():
        from app.services.gradium.voices import voice_for_language

        return voice_for_language(language, audience)
    return voice_for_audience(audience)


def _normalize_region_host(raw: str | None) -> str:
    """Normalize a configured Gradium region host without regexes."""
    cleaned = (raw or "").strip()
    if not cleaned or any(ch.isspace() or ord(ch) < 32 for ch in cleaned):
        return DEFAULT_GRADIUM_REGION_HOST
    candidate = cleaned if "://" in cleaned else f"https://{cleaned}"
    parsed = urlsplit(candidate)
    hostname = (parsed.hostname or "").strip().lower()
    if not hostname:
        return DEFAULT_GRADIUM_REGION_HOST
    try:
        port = parsed.port
    except ValueError:
        return DEFAULT_GRADIUM_REGION_HOST
    return f"{hostname}:{port}" if port else hostname


def _is_local_host(host: str) -> bool:
    hostname = host.split(":", 1)[0].strip().lower()
    return hostname in {"localhost", "127.0.0.1"}


def get_gradium_region_host() -> str:
    """Return configured `GRADIUM_REGION_HOST` (defaults to `eu.api.gradium.ai`)."""
    env_val = (os.environ.get("GRADIUM_REGION_HOST") or "").strip()
    if env_val:
        return _normalize_region_host(env_val)
    for env_path in _active_env_files():
        raw_val = dotenv_values(env_path).get("GRADIUM_REGION_HOST")
        if raw_val and raw_val.strip():
            return _normalize_region_host(raw_val)
    return DEFAULT_GRADIUM_REGION_HOST


def get_gradium_region_base_url(host: str | None = None) -> str:
    """Return `https://<host>/api/` used to mint region-bound Gradium tokens."""
    resolved = _normalize_region_host(host) if host and host.strip() else get_gradium_region_host()
    scheme = "http" if _is_local_host(resolved) else "https"
    return f"{scheme}://{resolved}/api/"


def get_gradium_stt_ws_url(host: str | None = None) -> str:
    """Return `wss://<host>/api/speech/asr` matching the minted voice token region."""
    resolved = _normalize_region_host(host) if host and host.strip() else get_gradium_region_host()
    scheme = "ws" if _is_local_host(resolved) else "wss"
    return f"{scheme}://{resolved}/api/speech/asr"
