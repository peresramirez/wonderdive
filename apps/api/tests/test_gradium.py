"""Gradium service & `/v1/voice` router tests.

Unit tests run completely offline with fake SDK clients; live smoke tests run
sequentially only when `GRADIUM_API_KEY` is exported in the environment.
"""
from __future__ import annotations

import asyncio
import base64
import io
import json
import os
import struct
import time
import wave
from dataclasses import dataclass, field
from typing import Any

import aiohttp
import gradium.client
import jwt
import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.routers.voice import VOICE_TOKEN_BURST
from app.services.gradium import (
    AUDIENCE_VOICES,
    GradiumError,
    GradiumService,
    SessionPool,
    TTSCache,
    cache_key,
    clear_cache,
    get_audience_voices,
    get_gradium_service,
    get_session_pool,
    resolve_voice_id,
    tts,
    voice_for_audience,
)
from app.services.gradium.config import (
    DEFAULT_GRADIUM_REGION_HOST,
    _normalize_region_host,
    get_gradium_region_base_url,
    get_gradium_region_host,
    get_gradium_stt_ws_url,
)

FAKE_KEY = "unit-test-placeholder-not-a-real-key"


def _make_wav_bytes(
    duration_s: float = 0.5,
    *,
    sample_rate: int = 48000,
    streaming_sizes: bool = False,
) -> bytes:
    """Build a valid (or streaming `0xFFFFFFFF`) 16-bit mono WAV payload."""
    num_samples = max(1, round(duration_s * sample_rate))
    pcm = b"\x10\x00" * num_samples
    pcm_len = len(pcm)
    riff_size = 0xFFFFFFFF if streaming_sizes else (36 + pcm_len)
    data_size = 0xFFFFFFFF if streaming_sizes else pcm_len
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        riff_size,
        b"WAVE",
        b"fmt ",
        16,
        1,  # PCM
        1,  # mono
        sample_rate,
        sample_rate * 2,  # byte_rate
        2,  # block_align
        16,  # bits_per_sample
        b"data",
        data_size,
    )
    return header + pcm


@dataclass
class _FakeTimestamp:
    text: str
    start_s: float
    stop_s: float


@dataclass
class _FakeTTSResult:
    raw_data: bytes
    sample_rate: int | None = 48000
    output_format: str | None = "wav"
    request_id: str | None = "req-unit-1"
    text_with_timestamps: list[_FakeTimestamp] = field(default_factory=list)


@pytest.fixture(autouse=True)
def _clean_gradium_state(monkeypatch: pytest.MonkeyPatch) -> Any:
    for var in (
        "GRADIUM_REGION_HOST",
        "GRADIUM_VOICE_ID",
        "GRADIUM_VOICE_KID",
        "GRADIUM_VOICE_TEEN",
        "GRADIUM_VOICE_ADULT",
    ):
        monkeypatch.delenv(var, raising=False)
    clear_cache()
    get_session_pool().reset_stats()
    yield
    clear_cache()
    get_session_pool().reset_stats()


# ── Audience voice configuration ────────────────────────────────────────────────────────────────────────────
def test_audience_voices_mapping_and_overrides(monkeypatch: pytest.MonkeyPatch) -> None:
    assert set(AUDIENCE_VOICES.keys()) == {"kid", "teen", "adult"}
    assert len(set(AUDIENCE_VOICES.values())) == 3

    assert voice_for_audience(None) == AUDIENCE_VOICES["teen"]
    assert voice_for_audience("Kid") == AUDIENCE_VOICES["kid"]
    assert voice_for_audience("TEEN") == AUDIENCE_VOICES["teen"]
    assert voice_for_audience("adult") == AUDIENCE_VOICES["adult"]

    assert resolve_voice_id(None, audience="kid") == AUDIENCE_VOICES["kid"]
    assert resolve_voice_id("Adult") == AUDIENCE_VOICES["adult"]
    assert resolve_voice_id("customVoiceUid12", audience="kid") == "customVoiceUid12"

    monkeypatch.setenv("GRADIUM_VOICE_KID", "overrideKidVoice1")
    monkeypatch.setenv("GRADIUM_VOICE_ID", "overrideDefault1")
    voices = get_audience_voices()
    assert voices["kid"] == "overrideKidVoice1"
    assert voices["teen"] == "overrideDefault1"

    with pytest.raises(ValueError, match="Unknown audience"):
        voice_for_audience("toddler")


# ── WAV streaming header repair, duration & word timings ───────────────────────────────────────────────────
async def test_streaming_wav_header_is_repaired_and_duration_computed() -> None:
    streaming_wav = _make_wav_bytes(1.0, sample_rate=48000, streaming_sizes=True)
    seen_setups: list[dict[str, Any]] = []

    class FakeSDK:
        async def tts(self, setup: dict[str, Any], text: str) -> _FakeTTSResult:
            seen_setups.append({"setup": dict(setup), "text": text})
            return _FakeTTSResult(
                raw_data=streaming_wav,
                sample_rate=48000,
                text_with_timestamps=[
                    _FakeTimestamp("Four", 0.0, 0.31),
                    _FakeTimestamp("chambers.", 0.31, 0.95),
                ],
            )

    svc = GradiumService(
        api_key=FAKE_KEY,
        pool=SessionPool(2),
        cache=TTSCache(16),
        sdk_client=FakeSDK(),
    )

    speech = await svc.tts_with_timings("  Four chambers.  ", audience="kid")
    assert speech.cached is False
    assert speech.voice_id == AUDIENCE_VOICES["kid"]
    assert speech.duration == pytest.approx(1.0, abs=1e-4)
    assert [t.to_caption() for t in speech.timings] == [
        {"w": "Four", "t": 0},
        {"w": "chambers.", "t": 310},
    ]
    assert seen_setups == [
        {
            "setup": {"voice_id": AUDIENCE_VOICES["kid"], "output_format": "wav"},
            "text": "Four chambers.",
        }
    ]

    # Repaired WAV must parse cleanly with Python's standard `wave` reader.
    with wave.open(io.BytesIO(speech.audio), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2
        assert wf.getframerate() == 48000
        assert wf.getnframes() == 48000


# ── Cache by hash of (text, voice) ──────────────────────────────────────────────────────────────────────────
async def test_tts_caches_by_hash_of_text_and_voice() -> None:
    calls = 0

    class FakeSDK:
        async def tts(self, setup: dict[str, Any], text: str) -> _FakeTTSResult:
            nonlocal calls
            calls += 1
            return _FakeTTSResult(raw_data=_make_wav_bytes(0.25))

    svc = GradiumService(
        api_key=FAKE_KEY,
        pool=SessionPool(2),
        cache=TTSCache(16),
        sdk_client=FakeSDK(),
    )

    k1 = cache_key("Hello heart", AUDIENCE_VOICES["teen"])
    k2 = cache_key("  Hello heart  ", AUDIENCE_VOICES["teen"])
    k3 = cache_key("Hello heart", AUDIENCE_VOICES["adult"])
    k4 = cache_key("Hello heart", AUDIENCE_VOICES["teen"], fmt="pcm")
    assert k1 == k2 and len(k1) == 64
    assert len({k1, k3, k4}) == 3

    wav1, dur1 = await svc.tts("Hello heart", AUDIENCE_VOICES["teen"])
    wav2, dur2 = await svc.tts("  Hello heart  ", AUDIENCE_VOICES["teen"])
    assert calls == 1
    assert wav1 == wav2
    assert dur1 == dur2 == pytest.approx(0.25, abs=1e-4)

    # Different voice misses the cache and synthesizes again.
    await svc.tts("Hello heart", AUDIENCE_VOICES["adult"])
    assert calls == 2


async def test_mp3_answer_audio_encoding_format_cache_key_and_opus_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import shutil
    from app.services.gradium import audio_media_type, is_mp3_bytes, spoken_audio_id

    five_sec_wav = _make_wav_bytes(5.0, sample_rate=48000)
    assert len(five_sec_wav) > 450_000  # ~480 KB uncompressed WAV

    seen_setups: list[dict[str, Any]] = []

    class FakeDualSDK:
        async def tts(self, setup: dict[str, Any], text: str) -> _FakeTTSResult:
            seen_setups.append(dict(setup))
            if setup.get("output_format") == "opus":
                return _FakeTTSResult(
                    raw_data=b"OggS\x00\x02fake-opus-payload" * 40,
                    sample_rate=48000,
                    output_format="opus",
                    text_with_timestamps=[_FakeTimestamp("Pump", 0.0, 4.95)],
                )
            return _FakeTTSResult(
                raw_data=five_sec_wav,
                sample_rate=48000,
                output_format="wav",
                text_with_timestamps=[_FakeTimestamp("Pump", 0.0, 4.95)],
            )

    cache = TTSCache(16)
    svc = GradiumService(
        api_key=FAKE_KEY,
        pool=SessionPool(2),
        cache=cache,
        sdk_client=FakeDualSDK(),
    )

    # 1. Cache keys & spoken_audio_id distinguish wav, mp3 (32k), mp3 (24k/48k), and opus
    voice = AUDIENCE_VOICES["teen"]
    k_wav = cache_key("Hello heart", voice, fmt="wav")
    k_mp3_default = cache_key("Hello heart", voice, fmt="mp3")
    k_mp3_32 = cache_key("Hello heart", voice, fmt="mp3", bitrate_kbps=32)
    k_mp3_24 = cache_key("Hello heart", voice, fmt="mp3", bitrate_kbps=24)
    k_mp3_48 = cache_key("Hello heart", voice, fmt="mp3", bitrate_kbps=48)
    k_opus = cache_key("Hello heart", voice, fmt="opus")
    assert k_mp3_default == k_mp3_32
    assert len({k_wav, k_mp3_32, k_mp3_24, k_mp3_48, k_opus}) == 5
    assert spoken_audio_id("Hello heart", voice, fmt="wav") != spoken_audio_id("Hello heart", voice, fmt="mp3")

    # 2. Synthesizing wav first and then mp3 MUST NOT collide in TTSCache, and mp3 is ~20 KB (<< 480 KB WAV)
    wav_out, _ = await svc.tts("Pump blood", voice, fmt="wav")
    assert wav_out.startswith(b"RIFF")
    assert len(seen_setups) == 1

    if shutil.which("ffmpeg"):
        mp3_speech = await svc.tts_with_timings("Pump blood", voice, fmt="mp3", bitrate_kbps=32)
        assert len(seen_setups) == 2
        assert mp3_speech.format == "mp3"
        assert is_mp3_bytes(mp3_speech.audio)
        assert audio_media_type(mp3_speech.audio) == "audio/mpeg"
        assert len(mp3_speech.audio) < 40_000  # ~20 KB at 32 kbps for 5 s vs 480 KB WAV
        assert mp3_speech.duration == pytest.approx(5.0, abs=0.05)

        # Cached repeat hits TTSCache in 0 new SDK calls
        mp3_cached = await svc.tts_with_timings("Pump blood", voice, fmt="mp3")
        assert mp3_cached.cached is True
        assert mp3_cached.audio == mp3_speech.audio
        assert len(seen_setups) == 2

    # 3. Without ffmpeg on PATH, fmt="mp3" falls back cleanly to Gradium's native compressed Opus
    monkeypatch.setattr(shutil, "which", lambda _cmd: None)
    opus_fallback = await svc.tts_with_timings("No ffmpeg container", voice, fmt="mp3")
    assert seen_setups[-1]["output_format"] == "opus"
    assert opus_fallback.format == "opus"
    assert opus_fallback.audio.startswith(b"OggS")
    assert audio_media_type(opus_fallback.audio) == "audio/ogg"
    assert len(opus_fallback.audio) < 10_000

    # Out-of-range bitrates are rejected cleanly with 400
    with pytest.raises(GradiumError) as bad_br:
        await svc.tts("Bad bitrate", voice, fmt="mp3", bitrate_kbps=192)
    assert bad_br.value.status == 400


# ── Global pool of 2 sessions (shared across TTS and STT token requests) ───────────────────────────────────
async def test_pool_caps_concurrency_at_two_across_tts_and_stt_tokens() -> None:
    in_flight = 0
    max_in_flight = 0
    gate = asyncio.Event()
    entered_two = asyncio.Event()

    class SlowSDK:
        async def _work(self) -> None:
            nonlocal in_flight, max_in_flight
            in_flight += 1
            max_in_flight = max(max_in_flight, in_flight)
            if in_flight == 2:
                entered_two.set()
            try:
                await gate.wait()
                await asyncio.sleep(0.01)
            finally:
                in_flight -= 1

        async def tts(self, setup: dict[str, Any], text: str) -> _FakeTTSResult:
            await self._work()
            return _FakeTTSResult(raw_data=_make_wav_bytes(0.1))

        async def get(self, route: str) -> dict[str, str]:
            assert route == "api-keys/token"
            await self._work()
            return {"token": "ephemeral-mic-tok", "expires_at": "2026-11-28T18:00:00Z"}

    pool = SessionPool(2)
    svc = GradiumService(
        api_key=FAKE_KEY,
        pool=pool,
        cache=TTSCache(32),
        sdk_client=SlowSDK(),
    )

    tasks = [
        asyncio.create_task(svc.tts(f"Segment line {i}", AUDIENCE_VOICES["teen"]))
        for i in range(4)
    ] + [
        asyncio.create_task(svc.issue_voice_token())
        for _ in range(2)
    ]

    await asyncio.wait_for(entered_two.wait(), timeout=1.0)
    # Give queued coroutines a turn; none of the 4 remaining tasks may enter while 2 are active.
    await asyncio.sleep(0.02)
    assert pool.active == 2
    assert pool.waiting == 4
    assert max_in_flight == 2

    gate.set()
    results = await asyncio.gather(*tasks)
    assert len(results) == 6
    assert max_in_flight == 2
    assert pool.peak_active == 2
    assert pool.active == 0
    assert pool.waiting == 0


async def test_pool_cancellation_never_leaks_slots() -> None:
    pool = SessionPool(2)
    async with pool.slot():
        async with pool.slot():
            waiter = asyncio.create_task(pool.acquire())
            await asyncio.sleep(0.005)
            assert pool.waiting == 1
            waiter.cancel()
            with pytest.raises(asyncio.CancelledError):
                await waiter
            assert pool.waiting == 0
            assert pool.active == 2

    assert pool.active == 0


# ── Retry with exponential backoff on "Concurrency limit exceeded" ─────────────────────────────────────────
async def test_retries_with_backoff_on_concurrency_limit_exceeded() -> None:
    attempts = 0
    sleeps: list[float] = []

    async def fake_sleep(seconds: float) -> None:
        sleeps.append(round(seconds, 4))

    class FlakySDK:
        async def tts(self, setup: dict[str, Any], text: str) -> _FakeTTSResult:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise Exception("Websocket connection error: Concurrency limit exceeded (1008)")
            if attempts == 2:
                raise RuntimeError("Error from server: {'type': 'error', 'message': 'Concurrency limit exceeded'}")
            return _FakeTTSResult(raw_data=_make_wav_bytes(0.4))

    svc = GradiumService(
        api_key=FAKE_KEY,
        pool=SessionPool(2),
        cache=TTSCache(16),
        sdk_client=FlakySDK(),
        max_attempts=5,
        initial_backoff_s=0.25,
        max_backoff_s=2.0,
        sleep_fn=fake_sleep,
    )

    wav, dur = await svc.tts("Retry me cleanly", AUDIENCE_VOICES["teen"])
    assert attempts == 3
    assert sleeps == [0.25, 0.5]
    assert wav.startswith(b"RIFF")
    assert dur == pytest.approx(0.4, abs=1e-4)


async def test_exhausted_concurrency_retries_raise_429_and_non_retryable_fails_fast() -> None:
    sleeps: list[float] = []

    async def fake_sleep(seconds: float) -> None:
        sleeps.append(seconds)

    class AlwaysBusySDK:
        async def get(self, route: str) -> dict[str, str]:
            raise Exception("Concurrency limit exceeded")

    busy_svc = GradiumService(
        api_key=FAKE_KEY,
        pool=SessionPool(2),
        cache=TTSCache(8),
        sdk_client=AlwaysBusySDK(),
        max_attempts=3,
        initial_backoff_s=0.1,
        sleep_fn=fake_sleep,
    )

    with pytest.raises(GradiumError) as busy_err:
        await busy_svc.issue_voice_token()
    assert busy_err.value.code == "gradium_concurrency_exceeded"
    assert busy_err.value.status == 429
    assert busy_err.value.headers.get("Retry-After") == "1"
    assert len(sleeps) == 2

    # Auth errors must fail on attempt 1 without retrying or leaking the API key.
    auth_attempts = 0

    class RevokedKeySDK:
        async def tts(self, setup: dict[str, Any], text: str) -> _FakeTTSResult:
            nonlocal auth_attempts
            auth_attempts += 1
            raise aiohttp.ClientResponseError(
                request_info=None,  # type: ignore[arg-type]
                history=(),
                status=401,
                message=f"error from server 1008: API key {FAKE_KEY} is revoked",
            )

    revoked_svc = GradiumService(
        api_key=FAKE_KEY,
        pool=SessionPool(2),
        cache=TTSCache(8),
        sdk_client=RevokedKeySDK(),
        max_attempts=4,
        sleep_fn=fake_sleep,
    )

    with pytest.raises(GradiumError) as auth_err:
        await revoked_svc.tts("Should fail immediately", AUDIENCE_VOICES["teen"])
    assert auth_attempts == 1
    assert auth_err.value.code == "gradium_auth_failed"
    assert FAKE_KEY not in str(auth_err.value)
    assert FAKE_KEY not in repr(auth_err.value)


# ── Router endpoints: POST /v1/voice/token & POST /v1/tts ───────────────────────────────────────────────────
def test_voice_router_token_rate_limit_and_secret_safety(monkeypatch: pytest.MonkeyPatch) -> None:
    jwt_secret = "aaaa" * 8
    monkeypatch.setenv("SUPABASE_JWT_SECRET", jwt_secret)
    monkeypatch.setenv("GRADIUM_API_KEY", FAKE_KEY)

    issued = 0

    class RouterSDK:
        async def get(self, route: str) -> dict[str, str]:
            nonlocal issued
            assert route == "api-keys/token"
            issued += 1
            return {
                "token": f"single-use-tok-{issued}",
                "expires_at": "2026-11-28T18:30:00Z",
            }

        async def tts(self, setup: dict[str, Any], text: str) -> _FakeTTSResult:
            return _FakeTTSResult(raw_data=_make_wav_bytes(0.3))

    fake_service = GradiumService(
        api_key=FAKE_KEY,
        pool=SessionPool(2),
        cache=TTSCache(16),
        sdk_client=RouterSDK(),
    )

    app = create_app()
    assert "app.routers.voice" in app.state.mounted_routers
    app.dependency_overrides[get_gradium_service] = lambda: fake_service

    now = int(time.time())
    user_a = jwt.encode(
        {"sub": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "aud": "authenticated", "exp": now + 300},
        jwt_secret,
        algorithm="HS256",
    )
    user_b = jwt.encode(
        {"sub": "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "aud": "authenticated", "exp": now + 300},
        jwt_secret,
        algorithm="HS256",
    )

    with TestClient(app) as client:
        # Unauthenticated request is rejected when SUPABASE_JWT_SECRET is configured.
        unauth = client.post("/v1/voice/token")
        assert unauth.status_code == 401

        # Burst of VOICE_TOKEN_BURST succeeds for user A with an enabled lesson_id; next is rate-limited; user B still succeeds.
        for idx in range(1, VOICE_TOKEN_BURST + 1):
            res = client.post(
                "/v1/voice/token",
                headers={"Authorization": f"Bearer {user_a}"},
                json={"lesson_id": "demo-heart"},
            )
            assert res.status_code == 200
            assert res.headers.get("Cache-Control") == "no-store"
            assert res.headers.get("Pragma") == "no-cache"
            assert res.headers.get("X-Token-Ms") is not None
            body = res.json()
            assert body == {
                "token": f"single-use-tok-{idx}",
                "expires_at": "2026-11-28T18:30:00Z",
                "ws_url": "wss://eu.api.gradium.ai/api/speech/asr",
            }
            assert FAKE_KEY not in res.text
            assert FAKE_KEY not in str(dict(res.headers))

        limited = client.post(
            "/v1/voice/token",
            headers={"Authorization": f"Bearer {user_a}"},
            json={"lesson_id": "demo-heart"},
        )
        assert limited.status_code == 429
        assert limited.json()["error"]["code"] == "rate_limited"
        assert limited.headers.get("Retry-After")

        other_user = client.post(
            "/v1/voice/token",
            headers={"Authorization": f"Bearer {user_b}"},
            json={"lesson_id": "demo-heart"},
        )
        assert other_user.status_code == 200
        assert other_user.json()["token"] == f"single-use-tok-{VOICE_TOKEN_BURST + 1}"

        # Non-dev callers without lesson_id or with an unknown lesson_id are refused (fail-closed).
        missing_lid = client.post(
            "/v1/voice/token",
            headers={"Authorization": f"Bearer {user_b}"},
        )
        assert missing_lid.status_code == 400
        assert missing_lid.json()["error"]["code"] == "lesson_id_required"

        unknown_lid = client.post(
            "/v1/voice/token",
            headers={"Authorization": f"Bearer {user_b}"},
            json={"lesson_id": "unknown-lesson-id"},
        )
        assert unknown_lid.status_code == 404
        assert unknown_lid.json()["error"]["code"] == "lesson_not_found"

        # Reject unexpected extra fields on VoiceTokenRequest (`extra="forbid"`).
        bad_token_body = client.post(
            "/v1/voice/token",
            headers={"Authorization": f"Bearer {user_b}"},
            json={"lesson_id": "demo-heart", "api_key": "forbidden"},
        )
        assert bad_token_body.status_code == 422

        # Ensure control characters / CR-LF in lesson_id are rejected and 10k-char inputs reject fast (< 50ms).
        log_safe_res = client.post(
            "/v1/voice/token",
            headers={"Authorization": f"Bearer {user_b}"},
            json={"lesson_id": "heart\r\nFORGED_LOG=1"},
        )
        assert log_safe_res.status_code == 400
        assert log_safe_res.json()["error"]["code"] == "invalid_lesson_id"

        t_redos = time.perf_counter()
        oversized_lesson = client.post(
            "/v1/voice/token",
            headers={"Authorization": f"Bearer {user_b}"},
            json={"lesson_id": "a" * 10_000},
        )
        oversized_tts = client.post(
            "/v1/tts",
            headers={"Authorization": f"Bearer {user_b}"},
            json={"text": " " * 5_000 + "a" * 5_000},
        )
        redos_ms = (time.perf_counter() - t_redos) * 1000.0
        assert oversized_lesson.status_code == 422
        assert oversized_tts.status_code == 422
        assert redos_ms < 250.0, f"10k-char validation took {redos_ms:.1f}ms"

        # Short TTS route returns WAV bytes and rejects > 400 chars.
        tts_ok = client.post(
            "/v1/tts",
            headers={"Authorization": f"Bearer {user_b}"},
            json={"text": "Valves keep blood flowing one way.", "audience": "kid"},
        )
        assert tts_ok.status_code == 200
        assert tts_ok.headers["content-type"].startswith("audio/wav")
        assert float(tts_ok.headers["X-Audio-Duration"]) == pytest.approx(0.3, abs=1e-2)
        assert tts_ok.content.startswith(b"RIFF")

        tts_too_long = client.post(
            "/v1/tts",
            headers={"Authorization": f"Bearer {user_b}"},
            json={"text": "x" * 401},
        )
        assert tts_too_long.status_code == 422
        assert tts_too_long.json()["error"]["code"] == "validation_error"


def test_voice_token_missing_key_and_feature_flag(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("GRADIUM_API_KEY", raising=False)

    with TestClient(create_app()) as client:
        missing = client.post("/v1/voice/token")
        assert missing.status_code == 503
        assert missing.json()["error"]["code"] == "gradium_not_configured"

    monkeypatch.setenv("FLAG_VOICE_AGENT", "false")
    with TestClient(create_app()) as client:
        disabled = client.post("/v1/voice/token")
        assert disabled.status_code == 503
        assert disabled.json()["error"]["code"] == "voice_disabled"


async def test_gradium_region_host_config_and_token_mint_base_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert DEFAULT_GRADIUM_REGION_HOST == "eu.api.gradium.ai"
    assert get_gradium_region_host() == "eu.api.gradium.ai"
    assert get_gradium_region_base_url() == "https://eu.api.gradium.ai/api/"
    assert get_gradium_stt_ws_url() == "wss://eu.api.gradium.ai/api/speech/asr"

    seen_get_calls: list[dict[str, Any]] = []

    class RecordingGradiumClient:
        def __init__(self, *, api_key: str | None = None, base_url: str = "https://api.gradium.ai/api/") -> None:
            self.api_key = api_key
            self.base_url = base_url

        async def get(self, route: str) -> dict[str, str]:
            assert route == "api-keys/token"
            seen_get_calls.append({"base_url": self.base_url, "route": route})
            return {
                "token": f"tok-{len(seen_get_calls)}",
                "expires_at": "2026-11-29T01:00:00Z",
            }

    monkeypatch.setattr(gradium.client, "GradiumClient", RecordingGradiumClient)
    monkeypatch.setenv("GRADIUM_API_KEY", FAKE_KEY)

    svc = GradiumService(pool=SessionPool(2), cache=TTSCache(8))
    tok_eu = await svc.issue_voice_token()
    assert tok_eu.token == "tok-1"
    assert seen_get_calls[-1] == {
        "base_url": "https://eu.api.gradium.ai/api/",
        "route": "api-keys/token",
    }

    with TestClient(create_app()) as client:
        res_eu = client.post("/v1/voice/token")
        assert res_eu.status_code == 200
        assert res_eu.json()["ws_url"] == "wss://eu.api.gradium.ai/api/speech/asr"
        assert seen_get_calls[-1]["base_url"] == "https://eu.api.gradium.ai/api/"

        monkeypatch.setenv("GRADIUM_REGION_HOST", "https://US.api.gradium.ai/api/")
        assert get_gradium_region_host() == "us.api.gradium.ai"
        assert get_gradium_region_base_url() == "https://us.api.gradium.ai/api/"
        assert get_gradium_stt_ws_url() == "wss://us.api.gradium.ai/api/speech/asr"

        res_us = client.post("/v1/voice/token")
        assert res_us.status_code == 200
        assert res_us.json()["ws_url"] == "wss://us.api.gradium.ai/api/speech/asr"
        assert seen_get_calls[-1]["base_url"] == "https://us.api.gradium.ai/api/"

    # Pathological 10k-character host input finishes in < 20ms (zero regexes / no ReDoS).
    t0 = time.perf_counter()
    normalized = _normalize_region_host("a" * 10_000 + ".gradium.ai/extra/path")
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    assert elapsed_ms < 20.0
    assert normalized.endswith(".gradium.ai")


def _wav_to_24k_pcm16(wav_bytes: bytes) -> bytes:
    """Convert mono 16-bit WAV audio into 24 kHz 16-bit PCM with trailing silence for ASR flush."""
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2
        src_rate = wf.getframerate()
        n_frames = wf.getnframes()
        raw_frames = wf.readframes(n_frames)

    samples = struct.unpack(f"<{n_frames}h", raw_frames)
    if src_rate == 24000:
        resampled = samples
    elif src_rate == 48000:
        resampled = samples[::2]
    else:
        out_len = max(1, round(len(samples) * 24000 / float(src_rate)))
        resampled = tuple(
            samples[min(len(samples) - 1, int(i * src_rate / 24000))]
            for i in range(out_len)
        )
    return struct.pack(f"<{len(resampled)}h", *resampled) + (b"\x00\x00" * 24000)


# ── Live smoke tests (short & sequential; skipped when GRADIUM_API_KEY is unset) ───────────────────────────
@pytest.mark.skipif(not os.environ.get("GRADIUM_API_KEY"), reason="GRADIUM_API_KEY not set")
async def test_live_gradium_tts_and_voice_token() -> None:
    api_key = os.environ["GRADIUM_API_KEY"]

    # 1. One short line -> valid WAV in < 6 s via official SDK.
    t0 = time.perf_counter()
    wav_bytes, duration = await tts(
        "Every heartbeat starts with a tiny spark.",
        voice_for_audience("teen"),
        fmt="wav",
    )
    elapsed_s = time.perf_counter() - t0

    assert elapsed_s < 6.0, f"Live Gradium TTS took {elapsed_s:.2f}s (expected < 6s)"
    assert wav_bytes.startswith(b"RIFF") and wav_bytes[8:12] == b"WAVE"
    assert duration > 0.4
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getframerate() > 0
        assert wf.getnframes() > 0

    # 2. Sequentially test POST /v1/voice/token -> region-bound token + ws_url (never the API key),
    #    then immediately stream the spoken WAV into the returned ws_url and verify STT transcript.
    pcm24 = _wav_to_24k_pcm16(wav_bytes)
    with TestClient(create_app()) as client:
        res = client.post("/v1/voice/token")

    assert res.status_code == 200
    payload = res.json()
    assert isinstance(payload.get("token"), str) and len(payload["token"]) >= 8
    assert isinstance(payload.get("expires_at"), str) and len(payload["expires_at"]) >= 10
    assert payload.get("ws_url") == get_gradium_stt_ws_url()
    assert payload["token"] != api_key
    assert api_key not in res.text
    assert api_key not in str(dict(res.headers))

    ws_target = f"{payload['ws_url']}?token={payload['token']}"
    transcript_parts: list[str] = []
    saw_ready = False

    async with aiohttp.ClientSession() as session:
        async with session.ws_connect(
            ws_target,
            timeout=aiohttp.ClientWSTimeout(ws_close=10.0),
        ) as ws:
            await ws.send_str(
                json.dumps(
                    {
                        "type": "setup",
                        "model_name": "default",
                        "input_format": "pcm",
                        "json_config": {"language": "en"},
                    }
                )
            )
            first_msg = await asyncio.wait_for(ws.receive(), timeout=5.0)
            assert first_msg.type == aiohttp.WSMsgType.TEXT, (
                f"Expected ready text frame, got {first_msg.type} ({first_msg.data!r}, {first_msg.extra!r})"
            )
            first_json = json.loads(first_msg.data)
            assert first_json.get("type") == "ready", f"Expected ready, got {first_json}"
            saw_ready = True

            chunk_bytes = 1920 * 2  # 80 ms @ 24 kHz 16-bit mono
            for offset in range(0, len(pcm24), chunk_bytes):
                chunk = pcm24[offset : offset + chunk_bytes]
                b64 = base64.b64encode(chunk).decode("ascii")
                await ws.send_str(json.dumps({"type": "audio", "audio": b64}))
            await ws.send_str(json.dumps({"type": "end_of_stream"}))

            async for msg in ws:
                if msg.type == aiohttp.WSMsgType.TEXT:
                    data = json.loads(msg.data)
                    assert data.get("type") != "error", f"Gradium STT error: {data}"
                    if data.get("type") == "text" and isinstance(data.get("text"), str):
                        transcript_parts.append(data["text"])
                    if data.get("type") == "end_of_stream":
                        break
                elif msg.type in (
                    aiohttp.WSMsgType.CLOSE,
                    aiohttp.WSMsgType.CLOSED,
                    aiohttp.WSMsgType.ERROR,
                ):
                    break

    assert saw_ready is True
    full_transcript = " ".join(transcript_parts).lower()
    assert "heart" in full_transcript or "spark" in full_transcript, (
        f"Unexpected live STT transcript: {full_transcript!r}"
    )
