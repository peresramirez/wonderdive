"""Gradium TTS & browser single-use STT token service.

Server-only (`GRADIUM_API_KEY` never leaves this process):
- Uses the official `gradium` Python SDK (`gradium.client.GradiumClient`).
- Enforces one process-wide pool of 2 concurrent sessions shared by TTS and STT token calls.
- Retries with exponential backoff on `"Concurrency limit exceeded"` and transient 429/5xx errors.
- Caches synthesized audio in memory by SHA-256 hash of `(text, voice)` (and output format).
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import shutil
import struct
import threading
from collections import OrderedDict, deque
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any, AsyncIterator

import aiohttp
import gradium.client

from app.core.config import get_settings, redact_secrets
from app.core.errors import ApiError
from app.services.gradium.config import (
    ANSWER_MP3_BITRATE_KBPS,
    Audience,
    CACHE_MAX_ENTRIES,
    DEFAULT_BASE_URL,
    INITIAL_BACKOFF_S,
    MAX_ATTEMPTS,
    MAX_BACKOFF_S,
    MAX_CONCURRENT_SESSIONS,
    MAX_TTS_CHARS,
    SUPPORTED_OUTPUT_FORMATS,
    TOKEN_TIMEOUT_S,
    TTS_TIMEOUT_S,
    resolve_audio_bitrate_kbps,
    resolve_speaking_rate,
    resolve_voice_id,
)

logger = logging.getLogger("app.services.gradium")

SleepFn = Callable[[float], Awaitable[None]]

_CONCURRENCY_MARKERS: tuple[str, ...] = (
    "concurrency limit exceeded",
    "concurrency limit",
    "concurrency",
    "too many concurrent",
    "session limit",
    "rate limit",
    "too many requests",
)

_NON_RETRYABLE_MARKERS: tuple[str, ...] = (
    "api key is revoked",
    "api key is invalid",
    "invalid api key",
    "missing api-key",
    "session is too long",
    "unauthorized",
)


class GradiumError(ApiError):
    """Domain error for Gradium TTS and token operations (renders standard `docs/api.md` JSON)."""

    def __init__(
        self,
        code: str,
        message: str,
        status: int = 502,
        *,
        retry_after: float | None = None,
        secret: str | None = None,
    ) -> None:
        cleaned = message.replace(secret, "[REDACTED]") if secret and len(secret) >= 4 else message
        cleaned = redact_secrets(cleaned)
        headers: dict[str, str] = {}
        if retry_after is not None:
            headers["Retry-After"] = str(max(1, round(retry_after)))
        norm_code = code if code.startswith("gradium_") else f"gradium_{code}"
        super().__init__(norm_code, cleaned, status=status, headers=headers)
        self.retry_after = retry_after

    def __repr__(self) -> str:
        return f"GradiumError(code={self.code!r}, status={self.status}, message={self.message!r})"


@dataclass(frozen=True)
class WordTiming:
    """Word/phrase timing returned by Gradium TTS (`start_s` / `stop_s` in seconds)."""

    text: str
    start_s: float
    stop_s: float

    def to_caption(self) -> dict[str, str | int]:
        """Convert to segment-manifest caption entry (`{"w": ..., "t": ms}`)."""
        return {"w": self.text, "t": max(0, round(self.start_s * 1000))}


@dataclass(frozen=True)
class SynthesizedSpeech:
    """Complete TTS synthesis output with audio bytes, duration in seconds, and word timings."""

    audio: bytes
    duration: float
    voice_id: str
    format: str
    sample_rate: int | None = None
    timings: tuple[WordTiming, ...] = ()
    cached: bool = False

    def __repr__(self) -> str:
        return (
            f"SynthesizedSpeech(voice_id={self.voice_id!r}, format={self.format!r}, "
            f"bytes={len(self.audio)}, duration={self.duration:.3f}s, "
            f"timings={len(self.timings)}, cached={self.cached})"
        )


@dataclass(frozen=True)
class VoiceToken:
    """Single-use Gradium token for browser microphone STT WebSocket connections."""

    token: str
    expires_at: str

    def __repr__(self) -> str:
        return f"VoiceToken(token='[REDACTED]', expires_at={self.expires_at!r})"


class SessionPool:
    """Process-wide async session pool (default 2) safe across multiple event loops and threads."""

    def __init__(self, max_sessions: int = MAX_CONCURRENT_SESSIONS) -> None:
        if max_sessions < 1:
            raise ValueError("max_sessions must be >= 1")
        self._max_sessions = max_sessions
        self._lock = threading.Lock()
        self._active = 0
        self._peak_active = 0
        self._waiters: deque[tuple[asyncio.AbstractEventLoop, asyncio.Future[None]]] = deque()

    @property
    def max_sessions(self) -> int:
        return self._max_sessions

    @property
    def active(self) -> int:
        with self._lock:
            return self._active

    @property
    def peak_active(self) -> int:
        with self._lock:
            return self._peak_active

    @property
    def waiting(self) -> int:
        with self._lock:
            return len(self._waiters)

    def reset_stats(self) -> None:
        """Reset peak concurrency counter (for tests)."""
        with self._lock:
            self._peak_active = self._active

    async def acquire(self) -> None:
        loop = asyncio.get_running_loop()
        with self._lock:
            if self._active < self._max_sessions and not self._waiters:
                self._active += 1
                if self._active > self._peak_active:
                    self._peak_active = self._active
                return
            fut: asyncio.Future[None] = loop.create_future()
            entry = (loop, fut)
            self._waiters.append(entry)

        try:
            await fut
        except BaseException:
            should_release = False
            with self._lock:
                try:
                    self._waiters.remove(entry)
                except ValueError:
                    # Slot was already handed off to this waiter before cancellation arrived.
                    should_release = True
            if should_release:
                self.release()
            raise

    def release(self) -> None:
        with self._lock:
            while self._waiters:
                waiter_loop, fut = self._waiters.popleft()
                if waiter_loop.is_closed() or fut.done():
                    continue
                # Hand the active slot directly to the next queued waiter.
                try:
                    waiter_loop.call_soon_threadsafe(_wake_waiter, fut, self)
                    return
                except RuntimeError:
                    continue
            self._active = max(0, self._active - 1)

    @asynccontextmanager
    async def slot(self) -> AsyncIterator[None]:
        await self.acquire()
        try:
            yield
        finally:
            self.release()


def _wake_waiter(fut: asyncio.Future[None], pool: SessionPool) -> None:
    if fut.done():
        pool.release()
    else:
        fut.set_result(None)


class TTSCache:
    """Thread-safe bounded LRU cache keyed by SHA-256 hash of `(text, voice)` (+ format)."""

    def __init__(self, max_entries: int = CACHE_MAX_ENTRIES) -> None:
        if max_entries < 1:
            raise ValueError("max_entries must be >= 1")
        self._max_entries = max_entries
        self._lock = threading.Lock()
        self._entries: OrderedDict[str, SynthesizedSpeech] = OrderedDict()

    def get(self, key: str) -> SynthesizedSpeech | None:
        with self._lock:
            entry = self._entries.get(key)
            if entry is None:
                return None
            self._entries.move_to_end(key)
            return SynthesizedSpeech(
                audio=entry.audio,
                duration=entry.duration,
                voice_id=entry.voice_id,
                format=entry.format,
                sample_rate=entry.sample_rate,
                timings=entry.timings,
                cached=True,
            )

    def put(self, key: str, value: SynthesizedSpeech) -> None:
        stored = SynthesizedSpeech(
            audio=value.audio,
            duration=value.duration,
            voice_id=value.voice_id,
            format=value.format,
            sample_rate=value.sample_rate,
            timings=value.timings,
            cached=False,
        )
        with self._lock:
            self._entries[key] = stored
            self._entries.move_to_end(key)
            while len(self._entries) > self._max_entries:
                self._entries.popitem(last=False)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()

    def __len__(self) -> int:
        with self._lock:
            return len(self._entries)


def cache_key(
    text: str,
    voice_id: str,
    fmt: str = "wav",
    *,
    speaking_rate: float | None = None,
    bitrate_kbps: int | None = None,
) -> str:
    """Compute a deterministic SHA-256 cache key for `(text, voice, fmt)` (+ optional rate/bitrate)."""
    norm_text = text.strip()
    norm_voice = voice_id.strip()
    norm_fmt = fmt.strip().lower() or "wav"
    rate_suffix = ""
    if speaking_rate is not None and abs(float(speaking_rate) - 1.0) > 1e-3:
        rate_suffix = f"\0rate={float(speaking_rate):.3f}"
    if norm_fmt == "wav" and bitrate_kbps is None:
        payload = f"{norm_voice}{rate_suffix}\0{norm_text}".encode("utf-8")
    else:
        fmt_token = (
            f"{norm_fmt}:{int(bitrate_kbps)}k"
            if bitrate_kbps is not None and int(bitrate_kbps) != ANSWER_MP3_BITRATE_KBPS
            else norm_fmt
        )
        payload = f"{norm_voice}\0{fmt_token}{rate_suffix}\0{norm_text}".encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def is_mp3_bytes(data: bytes | bytearray) -> bool:
    """Return True if `data` starts with an ID3v2 header or MPEG audio frame sync word."""
    if len(data) >= 3 and data[:3] == b"ID3":
        return True
    return len(data) >= 2 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0


def audio_media_type(fmt_or_bytes: str | bytes | bytearray) -> str:
    """Resolve the HTTP `Content-Type` for synthesized audio bytes or a format identifier."""
    if isinstance(fmt_or_bytes, (bytes, bytearray)):
        if is_mp3_bytes(fmt_or_bytes):
            return "audio/mpeg"
        if len(fmt_or_bytes) >= 4 and fmt_or_bytes[:4] == b"OggS":
            return "audio/ogg"
        if len(fmt_or_bytes) >= 12 and fmt_or_bytes[:4] == b"RIFF" and fmt_or_bytes[8:12] == b"WAVE":
            return "audio/wav"
        return "audio/mpeg"
    norm = fmt_or_bytes.strip().lower().lstrip(".")
    if norm == "mp3":
        return "audio/mpeg"
    if norm in ("opus", "ogg"):
        return "audio/ogg"
    if norm == "wav":
        return "audio/wav"
    return "application/octet-stream"


def audio_extension(fmt_or_bytes: str | bytes | bytearray) -> str:
    """Return the URL file extension (`'mp3'`, `'ogg'`, or `'wav'`) matching `fmt_or_bytes`."""
    media = audio_media_type(fmt_or_bytes)
    if media == "audio/mpeg":
        return "mp3"
    if media == "audio/ogg":
        return "ogg"
    return "wav"


async def _encode_mp3_bytes(
    raw_data: bytes,
    *,
    sample_rate: int | None = 24000,
    bitrate_kbps: int = ANSWER_MP3_BITRATE_KBPS,
) -> bytes:
    """Transcode WAV/Ogg/s16le-PCM bytes into compact 24 kHz mono MP3 at `bitrate_kbps` via `ffmpeg`."""
    if is_mp3_bytes(raw_data):
        return bytes(raw_data)

    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        raise FileNotFoundError("ffmpeg binary is not available on PATH")

    if len(raw_data) >= 12 and raw_data[:4] == b"RIFF" and raw_data[8:12] == b"WAVE":
        in_args = ["-f", "wav", "-i", "pipe:0"]
    elif len(raw_data) >= 4 and raw_data[:4] == b"OggS":
        in_args = ["-f", "ogg", "-i", "pipe:0"]
    else:
        sr = sample_rate if sample_rate and sample_rate > 0 else 24000
        in_args = ["-f", "s16le", "-ar", str(sr), "-ac", "1", "-i", "pipe:0"]

    proc = await asyncio.create_subprocess_exec(
        ffmpeg_bin,
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        *in_args,
        "-ac",
        "1",
        "-ar",
        "24000",
        "-codec:a",
        "libmp3lame",
        "-b:a",
        f"{int(bitrate_kbps)}k",
        "-f",
        "mp3",
        "pipe:1",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(raw_data), timeout=10.0)
    except (asyncio.TimeoutError, asyncio.CancelledError):
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
        raise
    if proc.returncode != 0 or not stdout_b:
        err_msg = stderr_b.decode("utf-8", errors="replace").strip()[:200]
        raise GradiumError(
            "mp3_encode_failed",
            f"MP3 encoding failed ({proc.returncode}): {err_msg or 'empty output'}",
            status=502,
        )
    return bytes(stdout_b)


def _finalize_audio_and_duration(
    raw_data: bytes,
    fmt: str,
    sample_rate: int | None,
    timings: Sequence[WordTiming],
) -> tuple[bytes, float]:
    """Ensure streaming WAV headers carry exact chunk sizes and compute audio duration in seconds."""
    norm_fmt = fmt.lower()
    duration = 0.0

    if norm_fmt == "wav" and len(raw_data) >= 44 and raw_data[:4] == b"RIFF" and raw_data[8:12] == b"WAVE":
        pos = 12
        byte_rate = 0
        data_offset: int | None = None

        while pos + 8 <= len(raw_data):
            chunk_id = raw_data[pos : pos + 4]
            chunk_size = struct.unpack_from("<I", raw_data, pos + 4)[0]
            if chunk_id == b"fmt " and pos + 8 + 16 <= len(raw_data):
                _audio_fmt, _channels, hdr_sr, byte_rate, _align, _bps = struct.unpack_from(
                    "<HHIIHH", raw_data, pos + 8
                )
                if not sample_rate and hdr_sr > 0:
                    sample_rate = hdr_sr
            elif chunk_id == b"data":
                data_offset = pos
                break
            # Advance to next chunk (word-aligned); guard against 0xFFFFFFFF streaming sizes.
            if chunk_size >= 0x7FFFFFFF or pos + 8 + chunk_size > len(raw_data):
                break
            pos += 8 + chunk_size + (chunk_size & 1)

        if data_offset is not None:
            pcm_bytes = max(0, len(raw_data) - (data_offset + 8))
            expected_riff_size = len(raw_data) - 8
            cur_riff_size = struct.unpack_from("<I", raw_data, 4)[0]
            cur_data_size = struct.unpack_from("<I", raw_data, data_offset + 4)[0]
            if (
                expected_riff_size <= 0xFFFFFFFF
                and (cur_riff_size != expected_riff_size or cur_data_size != pcm_bytes)
            ):
                buf = bytearray(raw_data)
                struct.pack_into("<I", buf, 4, expected_riff_size)
                struct.pack_into("<I", buf, data_offset + 4, pcm_bytes)
                raw_data = bytes(buf)
            if byte_rate > 0:
                duration = pcm_bytes / float(byte_rate)

    elif norm_fmt == "pcm" or norm_fmt.startswith("pcm_"):
        rate = sample_rate or 48000
        if norm_fmt.startswith("pcm_"):
            try:
                rate = int(norm_fmt.split("_", 1)[1])
            except ValueError:
                pass
        if rate > 0:
            duration = len(raw_data) / float(2 * rate)

    elif norm_fmt in ("ulaw_8000", "mulaw_8000", "alaw_8000"):
        duration = len(raw_data) / 8000.0

    if duration <= 0.0 and timings:
        duration = max((seg.stop_s for seg in timings), default=0.0)
    if duration <= 0.0 and sample_rate and sample_rate > 0 and raw_data and norm_fmt == "wav":
        pcm_est = max(0, len(raw_data) - 44)
        duration = pcm_est / float(2 * sample_rate)

    return raw_data, max(0.0, duration)


def _extract_error_text(exc: BaseException) -> str:
    parts: list[str] = []
    try:
        rendered = str(exc)
        if rendered:
            parts.append(rendered)
    except Exception:
        pass
    for attr in ("message", "reason"):
        val = getattr(exc, attr, None)
        if isinstance(val, str) and val and val not in parts:
            parts.append(val)
    return " ".join(p for p in parts if p).strip()


def _extract_status_code(exc: BaseException) -> int | None:
    status = getattr(exc, "status", None)
    if isinstance(status, int):
        return status
    resp = getattr(exc, "response", None)
    resp_status = getattr(resp, "status_code", None)
    if isinstance(resp_status, int):
        return resp_status
    return None


def _extract_retry_after(exc: BaseException) -> float | None:
    headers = getattr(exc, "headers", None)
    if isinstance(headers, Mapping):
        raw = headers.get("Retry-After") or headers.get("retry-after")
        if raw is not None:
            try:
                return max(0.05, float(raw))
            except (TypeError, ValueError):
                return None
    return None


def _is_concurrency_error(exc: BaseException) -> bool:
    text = _extract_error_text(exc).lower()
    if any(marker in text for marker in _CONCURRENCY_MARKERS):
        return True
    return _extract_status_code(exc) == 429


_TRANSIENT_WS_MARKERS: tuple[str, ...] = (
    "websocket",
    "connection reset",
    "connection closed",
    "disconnected",
    "timed out",
    "temporarily unavailable",
    "server error",
    "empty audio",
)


def _is_retryable_error(exc: BaseException) -> bool:
    if isinstance(exc, (asyncio.CancelledError, ValueError)):
        return False
    text = _extract_error_text(exc).lower()
    if any(marker in text for marker in _NON_RETRYABLE_MARKERS):
        return False
    status = _extract_status_code(exc)
    if status in (400, 401, 403, 404, 422):
        return False
    if isinstance(exc, GradiumError):
        if exc.status in (400, 401, 403, 404, 422) or exc.code in (
            "gradium_auth_failed",
            "gradium_invalid_request",
            "gradium_invalid_format",
            "gradium_invalid_audience",
            "gradium_text_too_long",
            "gradium_not_configured",
        ):
            return False
        return True
    if isinstance(exc, asyncio.TimeoutError):
        return True
    if _is_concurrency_error(exc):
        return True
    if status in (408, 429, 500, 502, 503, 504):
        return True
    if isinstance(exc, (aiohttp.ServerDisconnectedError, aiohttp.ClientOSError, aiohttp.ClientError)):
        return True
    if any(marker in text for marker in _TRANSIENT_WS_MARKERS):
        return True
    return False


def _map_exception(exc: BaseException, *, secret: str | None = None) -> GradiumError:
    if isinstance(exc, GradiumError):
        return exc
    if isinstance(exc, asyncio.TimeoutError):
        return GradiumError(
            "timeout",
            "Gradium request timed out.",
            status=504,
            secret=secret,
        )
    text = _extract_error_text(exc)
    lower = text.lower()
    status = _extract_status_code(exc)
    if _is_concurrency_error(exc):
        return GradiumError(
            "concurrency_exceeded",
            "Gradium concurrency limit exceeded.",
            status=429,
            retry_after=_extract_retry_after(exc) or 1.0,
            secret=secret,
        )
    if status in (401, 403) or "api key" in lower or "unauthorized" in lower:
        return GradiumError(
            "auth_failed",
            "Gradium authentication failed.",
            status=502,
            secret=secret,
        )
    if status == 400 or "session is too long" in lower:
        return GradiumError(
            "invalid_request",
            text[:240] or "Invalid Gradium request.",
            status=400,
            secret=secret,
        )
    return GradiumError(
        "upstream_error",
        text[:240] or "Gradium request failed.",
        status=502,
        secret=secret,
    )


GRADIUM_POOL = SessionPool(MAX_CONCURRENT_SESSIONS)
TTS_CACHE = TTSCache(CACHE_MAX_ENTRIES)


def get_session_pool() -> SessionPool:
    """Return the global 2-session Gradium concurrency pool."""
    return GRADIUM_POOL


def clear_cache() -> None:
    """Clear the global in-memory TTS cache."""
    TTS_CACHE.clear()


class GradiumService:
    """High-level async Gradium client with 2-session pooling, backoff retries, and caching."""

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str = DEFAULT_BASE_URL,
        pool: SessionPool | None = None,
        cache: TTSCache | None = None,
        sdk_client: Any | None = None,
        max_attempts: int = MAX_ATTEMPTS,
        initial_backoff_s: float = INITIAL_BACKOFF_S,
        max_backoff_s: float = MAX_BACKOFF_S,
        tts_timeout_s: float = TTS_TIMEOUT_S,
        token_timeout_s: float = TOKEN_TIMEOUT_S,
        sleep_fn: SleepFn = asyncio.sleep,
    ) -> None:
        self._explicit_api_key = api_key
        self._base_url = base_url
        self._pool = pool if pool is not None else GRADIUM_POOL
        self._cache = cache if cache is not None else TTS_CACHE
        self._sdk_client = sdk_client
        self._max_attempts = max(1, max_attempts)
        self._initial_backoff_s = max(0.0, initial_backoff_s)
        self._max_backoff_s = max(self._initial_backoff_s, max_backoff_s)
        self._tts_timeout_s = tts_timeout_s
        self._token_timeout_s = token_timeout_s
        self._sleep = sleep_fn

    def __repr__(self) -> str:
        return (
            f"GradiumService(base_url={self._base_url!r}, "
            f"max_sessions={self._pool.max_sessions}, cache_size={len(self._cache)})"
        )

    def _resolve_api_key(self) -> str:
        if self._explicit_api_key and self._explicit_api_key.strip():
            return self._explicit_api_key.strip()
        env_key = (os.environ.get("GRADIUM_API_KEY") or "").strip()
        if env_key:
            return env_key
        cfg_key = get_settings().GRADIUM_API_KEY.strip()
        if cfg_key:
            return cfg_key
        raise GradiumError(
            "not_configured",
            "GRADIUM_API_KEY is not set (configure it in server .env).",
            status=503,
        )

    def _get_sdk_client(self) -> tuple[Any, str]:
        if self._sdk_client is not None:
            secret = (self._explicit_api_key or os.environ.get("GRADIUM_API_KEY") or "").strip()
            return self._sdk_client, secret

        key = self._resolve_api_key()
        # When GRADIUM_API_KEY is already in os.environ and default base_url is used,
        # `GradiumClient()` reads `GRADIUM_API_KEY` directly per the SDK contract.
        if os.environ.get("GRADIUM_API_KEY") == key and self._base_url == DEFAULT_BASE_URL:
            return gradium.client.GradiumClient(), key
        return gradium.client.GradiumClient(api_key=key, base_url=self._base_url), key

    async def _run_with_pool_and_retry(
        self,
        op_name: str,
        fn: Callable[[Any], Awaitable[Any]],
        *,
        timeout_s: float,
    ) -> Any:
        sdk, secret = self._get_sdk_client()
        last_exc: BaseException | None = None

        for attempt in range(1, self._max_attempts + 1):
            try:
                async with self._pool.slot():
                    return await asyncio.wait_for(fn(sdk), timeout=timeout_s)
            except BaseException as exc:
                if isinstance(exc, asyncio.CancelledError):
                    raise
                last_exc = exc
                if attempt < self._max_attempts and _is_retryable_error(exc):
                    retry_hint = _extract_retry_after(exc)
                    computed = min(
                        self._max_backoff_s,
                        self._initial_backoff_s * (2 ** (attempt - 1)),
                    )
                    delay = max(computed, retry_hint) if retry_hint is not None else computed
                    logger.warning(
                        "Gradium %s attempt %d/%d hit transient/concurrency limit (%s); retrying in %.2fs",
                        op_name,
                        attempt,
                        self._max_attempts,
                        type(exc).__name__,
                        delay,
                    )
                    await self._sleep(delay)
                    continue
                raise _map_exception(exc, secret=secret) from None

        assert last_exc is not None
        raise _map_exception(last_exc, secret=secret)

    async def tts_with_timings(
        self,
        text: str,
        voice_id: str | None = None,
        fmt: str = "wav",
        *,
        audience: Audience | str | None = None,
        language: str | None = None,
        speaking_rate: float | None = None,
        bitrate_kbps: int | None = None,
    ) -> SynthesizedSpeech:
        """Synthesize speech with word timings via `GradiumClient.tts` (pooled, retried, cached)."""
        if not isinstance(text, str) or not text.strip():
            raise GradiumError("invalid_request", '"text" must be a non-empty string.', status=400)
        cleaned_text = text.strip()
        if len(cleaned_text) > MAX_TTS_CHARS:
            raise GradiumError(
                "text_too_long",
                f'"text" exceeds the {MAX_TTS_CHARS}-character per-session limit.',
                status=400,
            )

        if not isinstance(fmt, str) or not fmt.strip():
            raise GradiumError("invalid_request", '"fmt" must be a non-empty string.', status=400)
        norm_fmt = fmt.strip().lower()
        if norm_fmt not in SUPPORTED_OUTPUT_FORMATS:
            raise GradiumError(
                "invalid_format",
                f'Unsupported output format {fmt!r}.',
                status=400,
            )

        try:
            resolved_voice = resolve_voice_id(voice_id, audience=audience, language=language)
        except ValueError as exc:
            raise GradiumError("invalid_audience", str(exc), status=400) from None

        try:
            resolved_rate = resolve_speaking_rate(speaking_rate)
        except ValueError as exc:
            raise GradiumError("invalid_request", str(exc), status=400) from None

        eff_bitrate: int | None = None
        if norm_fmt in ("mp3", "opus", "ogg") or bitrate_kbps is not None:
            try:
                eff_bitrate = resolve_audio_bitrate_kbps(bitrate_kbps)
            except ValueError as exc:
                raise GradiumError("invalid_request", str(exc), status=400) from None

        key = cache_key(
            cleaned_text,
            resolved_voice,
            norm_fmt,
            speaking_rate=resolved_rate,
            bitrate_kbps=eff_bitrate,
        )
        cached = self._cache.get(key)
        if cached is not None:
            return cached

        # Gradium's upstream WebSocket supports wav/pcm/pcm_24000/opus/ogg natively (not mp3).
        # For `fmt="mp3"`, fetch compact 24 kHz PCM (or WAV in unit-test SDK doubles) and encode
        # 24–48 kbps MP3 via ffmpeg outside the 2-session Gradium pool; if ffmpeg is unavailable
        # in a slim container, fall back to Gradium's native compressed Opus stream.
        has_ffmpeg = norm_fmt == "mp3" and bool(shutil.which("ffmpeg"))
        if norm_fmt == "mp3":
            if has_ffmpeg:
                upstream_fmt = "pcm_24000" if self._sdk_client is None else "wav"
            else:
                upstream_fmt = "opus"
        else:
            upstream_fmt = norm_fmt

        setup: dict[str, Any] = {
            "voice_id": resolved_voice,
            "output_format": upstream_fmt,
        }

        async def _call(sdk: Any) -> Any:
            res = await sdk.tts(setup=setup, text=cleaned_text)
            raw = getattr(res, "raw_data", None)
            if not isinstance(raw, (bytes, bytearray)) or len(raw) == 0:
                raise GradiumError(
                    "empty_audio",
                    "Gradium returned empty audio data.",
                    status=502,
                )
            return res

        result = await self._run_with_pool_and_retry("tts", _call, timeout_s=self._tts_timeout_s)
        raw_bytes = getattr(result, "raw_data", None)
        if not isinstance(raw_bytes, (bytes, bytearray)) or len(raw_bytes) == 0:
            raise GradiumError(
                "empty_audio",
                "Gradium returned empty audio data.",
                status=502,
            )

        raw_timings = getattr(result, "text_with_timestamps", None) or []
        timings = tuple(
            WordTiming(
                text=str(getattr(item, "text", "")),
                start_s=float(getattr(item, "start_s", 0.0)),
                stop_s=float(getattr(item, "stop_s", getattr(item, "start_s", 0.0))),
            )
            for item in raw_timings
            if str(getattr(item, "text", "")).strip()
        )
        sample_rate = getattr(result, "sample_rate", None)
        sr_int = sample_rate if isinstance(sample_rate, int) else (24000 if upstream_fmt == "pcm_24000" else None)
        final_bytes, duration = _finalize_audio_and_duration(
            bytes(raw_bytes),
            upstream_fmt,
            sr_int,
            timings,
        )

        stored_fmt = norm_fmt
        if norm_fmt == "mp3":
            if has_ffmpeg:
                final_bytes = await _encode_mp3_bytes(
                    final_bytes,
                    sample_rate=sr_int or 24000,
                    bitrate_kbps=eff_bitrate or ANSWER_MP3_BITRATE_KBPS,
                )
                sr_int = 24000
                stored_fmt = "mp3"
            elif is_mp3_bytes(final_bytes):
                stored_fmt = "mp3"
            elif len(final_bytes) >= 4 and final_bytes[:4] == b"OggS":
                stored_fmt = "opus"
            else:
                stored_fmt = "wav"

        synthesized = SynthesizedSpeech(
            audio=final_bytes,
            duration=duration,
            voice_id=resolved_voice,
            format=stored_fmt,
            sample_rate=sr_int,
            timings=timings,
            cached=False,
        )
        self._cache.put(key, synthesized)
        return synthesized

    async def tts(
        self,
        text: str,
        voice_id: str | None = None,
        fmt: str = "wav",
        *,
        audience: Audience | str | None = None,
        language: str | None = None,
        speaking_rate: float | None = None,
        bitrate_kbps: int | None = None,
    ) -> tuple[bytes, float]:
        """Synthesize `text` into `(audio_bytes, duration_seconds)`."""
        synthesized = await self.tts_with_timings(
            text,
            voice_id,
            fmt=fmt,
            audience=audience,
            language=language,
            speaking_rate=speaking_rate,
            bitrate_kbps=bitrate_kbps,
        )
        return synthesized.audio, synthesized.duration

    async def issue_voice_token(self) -> VoiceToken:
        """Exchange the server API key for a single-use browser STT WebSocket token."""
        from app.services.gradium.config import get_gradium_region_base_url

        _, secret = self._get_sdk_client()

        async def _call(sdk: Any) -> Any:
            if self._sdk_client is not None:
                return await sdk.get("api-keys/token")
            token_base_url = (
                get_gradium_region_base_url()
                if self._base_url == DEFAULT_BASE_URL
                else self._base_url
            )
            region_sdk = gradium.client.GradiumClient(api_key=secret, base_url=token_base_url)
            return await region_sdk.get("api-keys/token")

        payload = await self._run_with_pool_and_retry(
            "voice_token",
            _call,
            timeout_s=self._token_timeout_s,
        )
        if not isinstance(payload, Mapping):
            raise GradiumError(
                "invalid_token_response",
                "Gradium returned an unexpected token payload.",
                status=502,
                secret=secret,
            )

        token = str(payload.get("token") or "").strip()
        expires_at = str(payload.get("expires_at") or "").strip()
        if not token or not expires_at:
            raise GradiumError(
                "invalid_token_response",
                "Gradium token response is missing 'token' or 'expires_at'.",
                status=502,
                secret=secret,
            )
        if secret and token == secret:
            raise GradiumError(
                "unsafe_token",
                "Refusing to expose server API key as browser token.",
                status=500,
                secret=secret,
            )
        return VoiceToken(token=token, expires_at=expires_at)


_DEFAULT_SERVICE = GradiumService()


def get_gradium_service() -> GradiumService:
    """Return the default process-wide `GradiumService` instance."""
    return _DEFAULT_SERVICE


async def tts(
    text: str,
    voice_id: str | None = None,
    fmt: str = "wav",
    *,
    audience: Audience | str | None = None,
    language: str | None = None,
    speaking_rate: float | None = None,
    bitrate_kbps: int | None = None,
) -> tuple[bytes, float]:
    """Synthesize speech using the global 2-session Gradium pool and cache.

    Args:
        text: Spoken line to synthesize.
        voice_id: Gradium voice UID (or audience name `'kid'|'teen'|'adult'`). Defaults to `'teen'`.
        fmt: Output audio format (`'wav'`, `'mp3'`, `'pcm'`, `'opus'`, etc.). Defaults to `'wav'`.
        audience: Optional audience selector when `voice_id` is omitted.
        language: Optional lesson language code when `voice_id` is omitted.
        speaking_rate: Optional speaking rate factor (`0.25 < rate <= 4.0`).
        bitrate_kbps: Optional target bitrate in kbps (`24..48`, default `32`) for compressed formats.

    Returns:
        `(audio_bytes, duration_seconds)` tuple.
    """
    return await _DEFAULT_SERVICE.tts(
        text,
        voice_id,
        fmt=fmt,
        audience=audience,
        language=language,
        speaking_rate=speaking_rate,
        bitrate_kbps=bitrate_kbps,
    )


async def tts_with_timings(
    text: str,
    voice_id: str | None = None,
    fmt: str = "wav",
    *,
    audience: Audience | str | None = None,
    language: str | None = None,
    speaking_rate: float | None = None,
    bitrate_kbps: int | None = None,
) -> SynthesizedSpeech:
    """Synthesize speech and return `SynthesizedSpeech` including word-level timings."""
    return await _DEFAULT_SERVICE.tts_with_timings(
        text,
        voice_id,
        fmt=fmt,
        audience=audience,
        language=language,
        speaking_rate=speaking_rate,
        bitrate_kbps=bitrate_kbps,
    )


async def issue_voice_token() -> VoiceToken:
    """Issue a single-use Gradium token for the browser STT WebSocket."""
    return await _DEFAULT_SERVICE.issue_voice_token()
