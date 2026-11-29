"""Lesson sharing, visitor join, and live leaderboard models."""

from __future__ import annotations

from datetime import datetime

from pydantic import Field, field_validator

from .common import ContractModel, ShareVisibility


class ShareRequest(ContractModel):
    """Request body for `POST /v1/lessons/{id}/share` (creator only)."""

    visibility: ShareVisibility = "unlisted"


class ShareResponse(ContractModel):
    """Share URL and slug returned by `POST /v1/lessons/{id}/share`."""

    url: str = Field(min_length=1, max_length=2048)
    slug: str = Field(min_length=1, max_length=128)
    visibility: ShareVisibility = "unlisted"


class PlayJoinRequest(ContractModel):
    """Visitor display name for `POST /v1/play/{slug}/join` (max 24 chars)."""

    display_name: str = Field(min_length=1, max_length=24)

    @field_validator("display_name")
    @classmethod
    def _clean_display_name(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("display_name must not be blank")
        if any(ord(ch) < 32 for ch in stripped):
            raise ValueError("display_name must not contain control characters")
        return stripped


class PlayerInfo(ContractModel):
    """Joined player profile for a shared lesson."""

    user_id: str = Field(min_length=1, max_length=128)
    display_name: str = Field(min_length=1, max_length=24)
    points: int = Field(default=0, ge=0)
    streak: int = Field(default=0, ge=0)
    joined_at: datetime | None = None


class PlayJoinResponse(ContractModel):
    """Response for `POST /v1/play/{slug}/join`."""

    lesson_id: str = Field(min_length=1, max_length=128)
    player: PlayerInfo


class LeaderboardEntry(ContractModel):
    """Single row on a lesson's live leaderboard."""

    rank: int = Field(ge=1)
    user_id: str | None = Field(default=None, max_length=128)
    name: str = Field(min_length=1, max_length=24)
    points: int = Field(ge=0)
    streak: int = Field(default=0, ge=0)
    is_me: bool = False


class LeaderboardResponse(ContractModel):
    """Response for `GET /v1/lessons/{id}/leaderboard` (and `/v1/play/{slug}/leaderboard`)."""

    lesson_id: str | None = Field(default=None, max_length=128)
    players: list[LeaderboardEntry] = Field(default_factory=list)
    me: LeaderboardEntry | None = None
