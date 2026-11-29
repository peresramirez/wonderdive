"""Gradium single-use browser mic token (`POST /v1/voice/token`) and short TTS (`POST /v1/tts`)."""

from __future__ import annotations

from datetime import datetime

from pydantic import Field, field_validator

from .common import Audience, ContractModel


class VoiceTokenRequest(ContractModel):
    """Optional scope context when requesting a single-use Gradium STT token."""

    lesson_id: str | None = Field(default=None, max_length=128)


class VoiceTokenResponse(ContractModel):
    """Single-use Gradium token for the browser microphone WebSocket."""

    token: str = Field(min_length=1, max_length=1024)
    expires_at: datetime
    ws_url: str | None = Field(default=None, max_length=2048)


class TtsRequest(ContractModel):
    """Short spoken line request (`POST /v1/tts`, returns `audio/wav`, max 400 chars)."""

    text: str = Field(min_length=1, max_length=400)
    voice: str | None = Field(default=None, max_length=128)
    audience: Audience | None = None

    @field_validator("text")
    @classmethod
    def _non_blank_text(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("text must not be blank")
        return stripped
