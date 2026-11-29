"""Google ADK 2.0 voice assistant route (`POST /v1/lessons/{lesson_id}/agent`), behind `FLAG_ADK_AGENT`.

Autodiscovered and mounted under `/v1` by `app/main.py:discover_routers`.
Uses the same auth (`Depends(current_user)`), rate limiting (`30 rpm / 10 burst`), lesson
resolution (`LESSON_STORE` -> `heart` fixture -> `SupabaseBridge`), lesson presentation voice
locking, and `/ask`-compatible response shape extended with ADK tool confirmation
(`confirmation_required`) and `log_event` stage timings (`agent.turn`, `agent.model`,
`agent.tool`, `agent.tts_queue`).
"""
from __future__ import annotations

import asyncio
from collections import OrderedDict
import hashlib
import logging
from pathlib import Path
import re
import threading
import time
from typing import cast

from fastapi import APIRouter, Depends, Request, Response

from app.agents.lesson_assistant import (
    AgentTurnRequest,
    AgentTurnResponse,
    FallbackAskFn,
    LessonAssistantRuntime,
    answer_via_ask_fallback,
    build_friendly_fallback_chit_chat,
    compute_turn_route,
    default_tavily_search,
    get_default_runtime,
    is_adk_agent_enabled,
    log_agent_event,
    run_lesson_assistant_turn,
    warmup_default_runtime,
)
from app.agents.lesson_assistant.tools import StartExplainerFn, TavilySearchFn
from app.core.config import REPO_ROOT, Settings, get_settings
from app.core.errors import ApiError
from app.core.security import AuthUser, current_user, rate_limit
from app.jobs.build_explainer import start_build_explainer
from app.jobs.build_lesson import LESSON_STORE, SupabaseBridge
from app.models.common import Audience
from app.models.lessons import Lesson
from app.routers._access import (
    assert_can_read_lesson,
    get_supabase_client_override,
    is_non_owner_player,
    make_agent_start_explainer_fn,
)
from app.routers.ask import (
    _call_gradium_tts_compat,
    _lookup_gradium_cached_wav,
    _resolve_ask_profile,
)
import app.services.gradium as gradium_module
from app.services.gradium import (
    GradiumError,
    GradiumService,
    SHORT_TTS_MAX_CHARS,
    get_gradium_service,
    resolve_voice_id,
)

logger = logging.getLogger("app.routers.agent")

# Build `SkillToolset`, `Agent`, and `Runner` once at startup (when router is mounted by `create_app`).
warmup_default_runtime()

router = APIRouter(tags=["agent"], on_startup=[warmup_default_runtime])

AGENT_RPM = 30
AGENT_BURST = 10
AGENT_TTS_INLINE_WAIT_S = 0.025
AGENT_TTS_TIMEOUT_S = 8.0
AUDIO_STORE_MAX_ENTRIES = 256

_SAFE_AUDIO_ID_RE = re.compile(r"^[A-Za-z0-9_\-]{6,96}$")
_HEART_FIXTURE_PATH: Path = REPO_ROOT / "apps" / "web" / "fixtures" / "lesson-heart.json"
_HEART_FIXTURE_CACHE: Lesson | None = None

_AUDIO_LOCK = threading.Lock()
_AUDIO_CLIPS: OrderedDict[str, bytes] = OrderedDict()
_PENDING_TTS_TEXTS: OrderedDict[str, tuple[str, Audience, str, str | None, float | None]] = OrderedDict()
_CLIP_TTS_INFLIGHT: dict[str, asyncio.Task[bytes]] = {}


def clear_agent_audio_cache() -> None:
    """Clear in-memory synthesized TTS cache for `/v1/agent/audio/*`."""
    with _AUDIO_LOCK:
        _AUDIO_CLIPS.clear()
        _PENDING_TTS_TEXTS.clear()
        for task in _CLIP_TTS_INFLIGHT.values():
            if not task.done():
                task.cancel()
        _CLIP_TTS_INFLIGHT.clear()


def _load_heart_fixture() -> Lesson | None:
    global _HEART_FIXTURE_CACHE
    if _HEART_FIXTURE_CACHE is not None:
        return _HEART_FIXTURE_CACHE
    if not _HEART_FIXTURE_PATH.is_file():
        return None
    _HEART_FIXTURE_CACHE = Lesson.model_validate_json(_HEART_FIXTURE_PATH.read_text(encoding="utf-8"))
    return _HEART_FIXTURE_CACHE


async def resolve_lesson_with_owner(
    lesson_id: str,
    *,
    user: AuthUser,
    settings: Settings,
) -> tuple[Lesson, str]:
    """Resolve `(Lesson, owner_id)` with joined-player access verification."""
    cleaned_id = lesson_id.strip()
    if not cleaned_id:
        raise ApiError("lesson_not_found", f"Lesson {lesson_id!r} was not found.", 404)

    rec = LESSON_STORE.get(cleaned_id)
    if rec is not None:
        authorized = await assert_can_read_lesson(
            rec.lesson,
            rec.owner_id,
            user,
            settings=settings,
        )
        return authorized, rec.owner_id

    if cleaned_id in ("heart", "heart-demo"):
        fixture_lesson = _load_heart_fixture()
        if fixture_lesson is not None:
            return fixture_lesson, ""

    bridge = SupabaseBridge(settings, client=get_supabase_client_override())
    try:
        loaded = await bridge.fetch_lesson_from_db(cleaned_id)
    finally:
        await bridge.aclose()

    if loaded is not None:
        db_lesson, owner_id = loaded
        authorized = await assert_can_read_lesson(
            db_lesson,
            owner_id,
            user,
            settings=settings,
        )
        return authorized, owner_id

    raise ApiError("lesson_not_found", f"Lesson {cleaned_id!r} was not found.", 404)


async def resolve_lesson(
    lesson_id: str,
    *,
    user: AuthUser,
    settings: Settings,
) -> Lesson:
    """Resolve `Lesson` like `routers/lessons.py`: `LESSON_STORE` -> `heart` fixture -> `SupabaseBridge`."""
    lesson, _owner_id = await resolve_lesson_with_owner(
        lesson_id,
        user=user,
        settings=settings,
    )
    return lesson


# ── Dependency hooks (overridable in tests) ─────────────────────────────────────────────────────────────────


def get_agent_runtime() -> LessonAssistantRuntime:
    return get_default_runtime()


def get_agent_tavily_search() -> TavilySearchFn:
    return default_tavily_search


def get_agent_start_explainer() -> StartExplainerFn:
    return start_build_explainer


def get_agent_fallback_ask() -> FallbackAskFn:
    return answer_via_ask_fallback


def get_agent_rate_limit_config() -> tuple[int, int]:
    """Return `(per_minute, burst)` for `POST /v1/lessons/{lesson_id}/agent` (overridable in tests)."""
    return (AGENT_RPM, AGENT_BURST)


def _agent_rate_limit() -> object:
    """Return a FastAPI dependency enforcing `rate_limit('agent', ...)` with overridable config."""

    async def _enforce(
        request: Request,
        settings: Settings = Depends(get_settings),
        limits: tuple[int, int] = Depends(get_agent_rate_limit_config),
    ) -> None:
        per_minute, burst = limits
        limiter = rate_limit("agent", per_minute=per_minute, burst=burst)
        await limiter(request, settings)

    return _enforce


def _require_adk_agent_flag(settings: Settings = Depends(get_settings)) -> None:
    if not is_adk_agent_enabled(settings):
        raise ApiError(
            "adk_agent_disabled",
            "FLAG_ADK_AGENT is disabled. Set FLAG_ADK_AGENT=on to use the ADK voice assistant.",
            403,
        )


# ── Non-blocking Gradium TTS helper ─────────────────────────────────────────────────────────────────────────


def _is_tts_available(settings: Settings, gradium_svc: GradiumService) -> bool:
    default_svc = gradium_module.get_gradium_service()
    if gradium_svc is not default_svc:
        return True
    if getattr(gradium_svc, "_sdk_client", None) is not None:
        return True
    return bool(settings.GRADIUM_API_KEY.strip())


def _truncate_for_tts(text: str, max_chars: int = SHORT_TTS_MAX_CHARS) -> str:
    cleaned = re.sub(r"\s+", " ", text).strip()
    if len(cleaned) <= max_chars:
        return cleaned
    cut = cleaned[: max_chars - 1].rsplit(" ", 1)[0].rstrip(",;:")
    return f"{cut}." if cut and cut[-1] not in ".!?" else (cut or cleaned[:max_chars])


def _audio_id_for_line(text: str, voice_id: str) -> str:
    digest = hashlib.sha256(f"{voice_id}\0{text.strip()}".encode("utf-8")).hexdigest()[:32]
    return f"agent-tts-{digest}"


def _build_audio_url(request: Request, audio_id: str) -> str:
    base = str(request.base_url).rstrip("/")
    return f"{base}/v1/agent/audio/{audio_id}.wav"


def _store_audio_clip(audio_id: str, audio_bytes: bytes) -> None:
    if not audio_bytes:
        return
    with _AUDIO_LOCK:
        _AUDIO_CLIPS[audio_id] = audio_bytes
        _AUDIO_CLIPS.move_to_end(audio_id)
        while len(_AUDIO_CLIPS) > AUDIO_STORE_MAX_ENTRIES:
            _AUDIO_CLIPS.popitem(last=False)


async def _ensure_clip_audio_bytes(
    audio_id: str,
    tts_text: str,
    audience: Audience,
    gradium_svc: GradiumService,
    *,
    voice_id: str | None = None,
    language: str | None = None,
    speaking_rate: float | None = None,
) -> bytes:
    resolved_vid = (voice_id or "").strip() or resolve_voice_id(None, audience=audience, language=language)
    with _AUDIO_LOCK:
        cached = _AUDIO_CLIPS.get(audio_id)
        if cached is not None:
            _AUDIO_CLIPS.move_to_end(audio_id)
            return cached
        inflight = _CLIP_TTS_INFLIGHT.get(audio_id)

    if inflight is None:
        warm_wav = _lookup_gradium_cached_wav(
            gradium_svc,
            tts_text,
            resolved_vid,
            speaking_rate=speaking_rate,
        )
        if warm_wav:
            _store_audio_clip(audio_id, warm_wav)
            return warm_wav

        async def _produce() -> bytes:
            audio_bytes, _duration = await asyncio.wait_for(
                _call_gradium_tts_compat(
                    gradium_svc,
                    tts_text,
                    voice_id=resolved_vid,
                    audience=audience,
                    language=language,
                    speaking_rate=speaking_rate,
                ),
                timeout=AGENT_TTS_TIMEOUT_S,
            )
            if audio_bytes:
                _store_audio_clip(audio_id, audio_bytes)
            return audio_bytes

        task = asyncio.create_task(_produce(), name=f"agent-tts:{audio_id}")
        with _AUDIO_LOCK:
            existing = _CLIP_TTS_INFLIGHT.get(audio_id)
            if existing is None:
                _CLIP_TTS_INFLIGHT[audio_id] = task
                inflight = task
            else:
                task.cancel()
                inflight = existing

        def _cleanup(done_task: asyncio.Task[bytes]) -> None:
            with _AUDIO_LOCK:
                if _CLIP_TTS_INFLIGHT.get(audio_id) is done_task:
                    _CLIP_TTS_INFLIGHT.pop(audio_id, None)
            if not done_task.cancelled():
                try:
                    done_task.exception()
                except Exception:
                    pass

        inflight.add_done_callback(_cleanup)

    return await asyncio.shield(inflight)


async def _synthesize_line_url(
    request: Request,
    text: str,
    *,
    audience: Audience,
    voice_id: str | None = None,
    language: str | None = None,
    speaking_rate: float | None = None,
    settings: Settings,
    gradium_svc: GradiumService,
) -> tuple[str | None, str, bool]:
    """Synthesize or queue `text` in the lesson's voice, returning `(audio_url, tts_status, cached)`."""
    tts_text = _truncate_for_tts(text)
    if not tts_text:
        return None, "empty_text", False

    effective_voice = (voice_id or "").strip() or resolve_voice_id(None, audience=audience, language=language)
    audio_id = _audio_id_for_line(tts_text, effective_voice)
    with _AUDIO_LOCK:
        if audio_id in _AUDIO_CLIPS:
            _AUDIO_CLIPS.move_to_end(audio_id)
            return _build_audio_url(request, audio_id), "cache_hit", True

    warm_wav = _lookup_gradium_cached_wav(
        gradium_svc,
        tts_text,
        effective_voice,
        speaking_rate=speaking_rate,
    )
    if warm_wav:
        _store_audio_clip(audio_id, warm_wav)
        return _build_audio_url(request, audio_id), "cache_hit", True

    if not _is_tts_available(settings, gradium_svc):
        return None, "tts_unavailable", False

    pool = getattr(gradium_svc, "_pool", None)
    if pool is not None:
        active = getattr(pool, "active", 0)
        max_sessions = getattr(pool, "max_sessions", 2)
        waiting = getattr(pool, "waiting", 0)
        if (
            isinstance(active, int)
            and isinstance(max_sessions, int)
            and isinstance(waiting, int)
            and active >= max_sessions
            and waiting >= 1
        ):
            return None, "pool_busy", False

    with _AUDIO_LOCK:
        _PENDING_TTS_TEXTS[audio_id] = (tts_text, audience, effective_voice, language, speaking_rate)
        _PENDING_TTS_TEXTS.move_to_end(audio_id)
        while len(_PENDING_TTS_TEXTS) > AUDIO_STORE_MAX_ENTRIES:
            _PENDING_TTS_TEXTS.popitem(last=False)

    try:
        audio_bytes = await asyncio.wait_for(
            _ensure_clip_audio_bytes(
                audio_id,
                tts_text,
                audience,
                gradium_svc,
                voice_id=effective_voice,
                language=language,
                speaking_rate=speaking_rate,
            ),
            timeout=AGENT_TTS_INLINE_WAIT_S,
        )
    except asyncio.TimeoutError:
        return _build_audio_url(request, audio_id), "queued", False
    except (GradiumError, Exception):
        return None, "error", False

    if audio_bytes:
        return _build_audio_url(request, audio_id), "inline_ready", False
    return None, "empty_audio", False


# ── HTTP Endpoints ──────────────────────────────────────────────────────────────────────────────────────────


@router.get("/agent/audio/{audio_id}.wav", response_class=Response)
async def get_agent_audio(
    audio_id: str,
    settings: Settings = Depends(get_settings),
    gradium_svc: GradiumService = Depends(get_gradium_service),
) -> Response:
    """Serve cached or in-flight Gradium TTS WAV clips produced by `/v1/lessons/{lesson_id}/agent`."""
    cleaned = audio_id.strip()
    if not _SAFE_AUDIO_ID_RE.match(cleaned):
        raise ApiError("not_found", "Audio clip was not found.", 404)

    with _AUDIO_LOCK:
        wav_bytes = _AUDIO_CLIPS.get(cleaned)
        pending_meta = _PENDING_TTS_TEXTS.get(cleaned)

    if wav_bytes is None and pending_meta is not None and _is_tts_available(settings, gradium_svc):
        pending_text, pending_aud, pending_vid, pending_lang, pending_rate = pending_meta
        try:
            wav_bytes = await asyncio.wait_for(
                _ensure_clip_audio_bytes(
                    cleaned,
                    pending_text,
                    cast(Audience, pending_aud),
                    gradium_svc,
                    voice_id=pending_vid,
                    language=pending_lang,
                    speaking_rate=pending_rate,
                ),
                timeout=AGENT_TTS_TIMEOUT_S,
            )
        except Exception:
            wav_bytes = None

    if not wav_bytes:
        raise ApiError("not_found", "Audio clip was not found.", 404)

    return Response(
        content=wav_bytes,
        media_type="audio/wav",
        headers={"Cache-Control": "public, max-age=3600"},
    )


@router.post(
    "/lessons/{lesson_id}/agent",
    response_model=AgentTurnResponse,
    dependencies=[
        Depends(_require_adk_agent_flag),
        Depends(_agent_rate_limit()),
    ],
)
async def lesson_agent_turn(
    lesson_id: str,
    body: AgentTurnRequest,
    request: Request,
    response: Response,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
    runtime: LessonAssistantRuntime = Depends(get_agent_runtime),
    gradium_svc: GradiumService = Depends(get_gradium_service),
    tavily_search_fn: TavilySearchFn = Depends(get_agent_tavily_search),
    start_explainer_fn: StartExplainerFn = Depends(get_agent_start_explainer),
    fallback_ask_fn: FallbackAskFn = Depends(get_agent_fallback_ask),
) -> AgentTurnResponse:
    """Run one voice-assistant turn on the Google ADK 2.0 Lesson Assistant (behind `FLAG_ADK_AGENT`)."""
    t0 = time.perf_counter()
    lesson, owner_id = await resolve_lesson_with_owner(
        lesson_id,
        user=user,
        settings=settings,
    )
    resolve_ms = round((time.perf_counter() - t0) * 1000)
    profile = _resolve_ask_profile(lesson)

    effective_start_explainer: StartExplainerFn = (
        make_agent_start_explainer_fn(owner_id=owner_id, user=user)
        if start_explainer_fn is start_build_explainer and is_non_owner_player(owner_id, user)
        else start_explainer_fn
    )

    try:
        agent_reply, trace = await run_lesson_assistant_turn(
            lesson=lesson,
            body=body,
            user=user,
            settings=settings,
            runtime=runtime,
            tavily_search_fn=tavily_search_fn,
            start_explainer_fn=effective_start_explainer,
            fallback_ask_fn=fallback_ask_fn,
            emit_turn_log=False,
        )
    except ApiError:
        raise
    except Exception as exc:
        fallback_session_id = LessonAssistantRuntime.make_session_id(user.id, lesson.id)
        agent_reply = build_friendly_fallback_chit_chat(session_id=fallback_session_id)
        trace = {
            "path": "fallback_ask",
            "reason": f"unexpected_error:{type(exc).__name__}"[:60],
            "fallback_degraded": True,
            "fallback_error": type(exc).__name__,
            "adk_error": exc,
            "model_calls": [],
            "tool_calls": [],
            "agent_ms": round((time.perf_counter() - t0) * 1000),
        }

    first_text_ms = round((time.perf_counter() - t0) * 1000)
    turn_path = str(trace.get("path") or "adk")
    turn_route = str(trace.get("route") or compute_turn_route(turn_path, agent_reply, trace))

    t_tts = time.perf_counter()
    raw_note_audio = trace.get("raw_note_audio_url")
    if agent_reply.audio_url is None and isinstance(raw_note_audio, str) and raw_note_audio.startswith("/v1/"):
        agent_reply = agent_reply.model_copy(
            update={"audio_url": f"{str(request.base_url).rstrip('/')}{raw_note_audio}"}
        )
        tts_status = "reused_part_audio"
        tts_cached = True
    elif agent_reply.audio_url is not None:
        tts_status = "reused_part_audio"
        tts_cached = True
    elif agent_reply.text:
        audio_url, tts_status, tts_cached = await _synthesize_line_url(
            request,
            agent_reply.text,
            audience=profile.audience,
            voice_id=profile.voice_id,
            language=profile.language,
            speaking_rate=profile.speaking_rate,
            settings=settings,
            gradium_svc=gradium_svc,
        )
        if audio_url:
            agent_reply = agent_reply.model_copy(update={"audio_url": audio_url})
    else:
        tts_status = "empty_text"
        tts_cached = False

    tts_ms = round((time.perf_counter() - t_tts) * 1000)
    log_agent_event(
        "agent.tts_queue",
        lesson_id=lesson.id,
        user_id=user.id,
        path=turn_path,
        status=tts_status,
        cached=tts_cached,
        ms=tts_ms,
    )

    total_ms = round((time.perf_counter() - t0) * 1000)
    log_agent_event(
        "agent.turn",
        lesson_id=lesson.id,
        user_id=user.id,
        session_id=agent_reply.session_id,
        path=turn_path,
        route=turn_route,
        reason=trace.get("reason"),
        fallback_error=trace.get("fallback_error"),
        err=trace.get("adk_error"),
        kind=agent_reply.kind,
        action=agent_reply.action,
        part_key=agent_reply.part_key,
        target_label=agent_reply.target_label,
        confirmed=(body.confirmation.confirmed if body.confirmation is not None else None),
        model_calls=len(trace.get("model_calls", [])),
        tool_count=len(trace.get("tool_calls", [])),
        resolve_ms=resolve_ms,
        agent_ms=int(trace.get("agent_ms", first_text_ms)),
        tts_ms=tts_ms,
        ms=total_ms,
    )

    response.headers["X-First-Text-Ms"] = str(first_text_ms)
    response.headers["X-Total-Ms"] = str(total_ms)
    response.headers["X-Agent-Path"] = turn_path
    response.headers["X-Agent-Route"] = turn_route
    return agent_reply
