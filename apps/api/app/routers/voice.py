"""Voice routes under `/v1`: single-use Gradium mic token (`POST /v1/voice/token`) and short TTS (`POST /v1/tts`)."""
from __future__ import annotations

import logging
import time

from fastapi import APIRouter, Body, Depends, Response
from pydantic import BaseModel, Field, field_validator

from app.core.config import Settings, get_settings
from app.core.errors import ApiError
from app.core.interaction_log import hash_user_id
from app.core.logging import safe_log
from app.core.security import AuthUser, current_user, rate_limit
from app.models.voice import VoiceTokenRequest
from app.routers._access import assert_can_issue_voice_token_for_lesson
from app.services.gradium import (
    Audience,
    GradiumService,
    SHORT_TTS_MAX_CHARS,
    get_gradium_service,
)
from app.services.gradium.config import get_gradium_stt_ws_url

logger = logging.getLogger("app.routers.voice")

router = APIRouter(tags=["voice"])

# Generous enough for interactive hover-to-pause + part conversations + single reconnect,
# while still bounding single-use token abuse per caller.
VOICE_TOKEN_RPM = 60
VOICE_TOKEN_BURST = 20
SHORT_TTS_RPM = 30
SHORT_TTS_BURST = 10


class VoiceTokenResponse(BaseModel):
    """Response contract for `POST /v1/voice/token` (`docs/api.md`)."""

    token: str
    expires_at: str
    ws_url: str


class ShortTTSRequest(BaseModel):
    """Request contract for `POST /v1/tts` (`docs/api.md`: short answers <= 400 chars)."""

    text: str = Field(..., min_length=1, max_length=SHORT_TTS_MAX_CHARS)
    voice: str | None = None
    audience: Audience | None = None

    @field_validator("text")
    @classmethod
    def _validate_non_blank_text(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("text must not be blank")
        if len(cleaned) > SHORT_TTS_MAX_CHARS:
            raise ValueError(f"text must be at most {SHORT_TTS_MAX_CHARS} characters")
        return cleaned


@router.post(
    "/voice/token",
    response_model=VoiceTokenResponse,
    dependencies=[
        Depends(
            rate_limit(
                "voice_token", per_minute=VOICE_TOKEN_RPM, burst=VOICE_TOKEN_BURST
            )
        )
    ],
)
async def create_voice_token(
    response: Response,
    body: VoiceTokenRequest | None = Body(default=None),
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
    gradium_svc: GradiumService = Depends(get_gradium_service),
) -> VoiceTokenResponse:
    """Issue a single-use Gradium token for the browser STT WebSocket (`GRADIUM_API_KEY` stays server-side)."""
    if not settings.FLAG_VOICE_AGENT:
        raise ApiError("voice_disabled", "Voice agent feature is disabled.", 503)

    await assert_can_issue_voice_token_for_lesson(
        body.lesson_id if body else None,
        user,
        settings=settings,
    )

    t0 = time.perf_counter()
    tok = await gradium_svc.issue_voice_token()
    elapsed_ms = round((time.perf_counter() - t0) * 1000)

    logger.info(
        "voice.token_issued user=%s lesson=%s ms=%d",
        safe_log(hash_user_id(user.id)),
        safe_log(body.lesson_id) if body and body.lesson_id else "-",
        elapsed_ms,
    )

    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"
    response.headers["X-Token-Ms"] = str(elapsed_ms)
    return VoiceTokenResponse(
        token=tok.token,
        expires_at=tok.expires_at,
        ws_url=get_gradium_stt_ws_url(),
    )


@router.post(
    "/tts",
    response_class=Response,
    dependencies=[
        Depends(rate_limit("tts", per_minute=SHORT_TTS_RPM, burst=SHORT_TTS_BURST))
    ],
)
async def synthesize_short_tts(
    body: ShortTTSRequest,
    _user: AuthUser = Depends(current_user),
    gradium_svc: GradiumService = Depends(get_gradium_service),
) -> Response:
    """Synthesize a short spoken answer (<= 400 chars) as `audio/wav` (`docs/api.md`)."""
    audio_bytes, duration = await gradium_svc.tts(
        body.text,
        voice_id=body.voice,
        fmt="wav",
        audience=body.audience,
    )
    return Response(
        content=audio_bytes,
        media_type="audio/wav",
        headers={"X-Audio-Duration": f"{duration:.3f}"},
    )
