"""Shared lesson visitor join (`POST /v1/play/{slug}/join`) and slug leaderboard (`GET /v1/play/{slug}/leaderboard`)."""
from __future__ import annotations

import os
import re
import unicodedata
from typing import Any

from fastapi import APIRouter, Depends

from app.core.config import Settings, get_settings
from app.core.errors import ApiError
from app.core.security import AuthUser, current_user, rate_limit
from app.models.share import (
    LeaderboardResponse,
    PlayerInfo,
    PlayJoinRequest,
    PlayJoinResponse,
)
from app.routers._access import record_joined_player
from app.routers.share import broadcast_leaderboard_safely, build_lesson_leaderboard
from app.services.supabase import lessons, players, points

router = APIRouter(prefix="/play", tags=["play"])

PLAY_JOIN_RPM = 10
PLAY_JOIN_BURST = 5
PLAY_LEADERBOARD_RPM = 60
PLAY_LEADERBOARD_BURST = 20
MAX_PLAYERS_PER_LESSON = 100

_INVISIBLE_OR_CTRL_RE = re.compile(
    r"[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]"
)
_LEET_MAP = str.maketrans(
    {
        "0": "o",
        "1": "i",
        "3": "e",
        "4": "a",
        "5": "s",
        "7": "t",
        "8": "b",
        "@": "a",
        "$": "s",
        "!": "i",
        "+": "t",
    }
)

# High-signal stems rejected anywhere inside a normalized display name.
_BLOCKED_SUBSTRINGS: tuple[str, ...] = (
    "fuck",
    "fuk",
    "shit",
    "bitch",
    "asshole",
    "bastard",
    "cunt",
    "whore",
    "faggot",
    "nigger",
    "nigga",
    "retard",
    "hitler",
    "nazi",
    "rapist",
    "hurensohn",
    "arschloch",
    "wichser",
    "scheisse",
    "connard",
)

# Shorter terms checked strictly on word boundaries to avoid Scunthorpe false positives
# (e.g. "Cassidy", "Dickens", "Hancock", "Classic", "Pass").
_BLOCKED_WORDS: frozenset[str] = frozenset(
    {
        "ass",
        "dick",
        "cock",
        "pussy",
        "slut",
        "fag",
        "kike",
        "spic",
        "chink",
        "penis",
        "vagina",
        "porn",
        "rape",
        "kys",
        "fotze",
        "puta",
        "merde",
    }
)

# Masked censor patterns (e.g. "f*ck", "f*ck_you", "sh*t", "b*tch", "c*nt").
_MASKED_PROFANITY_RE = re.compile(
    r"(?i)(?<![a-z0-9])(?:f[^a-z0-9]+c?k|s[^a-z0-9]*h[^a-z0-9]+t|b[^a-z0-9]+t?ch|c[^a-z0-9]+nt|d[^a-z0-9]+ck)(?![a-z])"
)


def _resolve_max_players() -> int:
    raw = os.environ.get("MAX_PLAYERS_PER_LESSON", "").strip()
    if raw.isdigit() and int(raw) > 0:
        return int(raw)
    return MAX_PLAYERS_PER_LESSON


def _strip_diacritics(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def contains_profanity(display_name: str) -> bool:
    """Return True if `display_name` contains English/multilingual profanity, slurs, or obfuscated variants."""
    if _MASKED_PROFANITY_RE.search(display_name):
        return True

    ascii_folded = _strip_diacritics(display_name).lower().translate(_LEET_MAP)
    # Collapse 3+ repeated characters ("fuuuuck" -> "fuck")
    deduped = re.sub(r"([a-z])\1{2,}", r"\1", ascii_folded)

    # Check word-boundary tokens first (preserves names like "Cassidy" or "Dickens")
    words = re.findall(r"[a-z]+", deduped)
    if any(word in _BLOCKED_WORDS for word in words):
        return True

    # Collapse single-letter spaced/dotted evasions ("f.u.c.k", "s h i t", "k.y.s")
    compact = re.sub(r"[^a-z]+", "", deduped)
    if any(stem in compact for stem in _BLOCKED_SUBSTRINGS):
        return True
    if len(words) >= 3 and all(len(w) == 1 for w in words) and compact in _BLOCKED_WORDS:
        return True

    return False


def validate_player_display_name(raw_name: str) -> str:
    """Validate length (`1..24`), strip invisible chars, block HTML tags, and enforce profanity filter."""
    if _INVISIBLE_OR_CTRL_RE.search(raw_name):
        raise ApiError(
            "invalid_display_name",
            "Display name must not contain control or invisible characters.",
            400,
        )

    cleaned = re.sub(r"\s+", " ", raw_name).strip()
    if not cleaned or len(cleaned) > 24:
        raise ApiError(
            "invalid_display_name",
            "Display name must be between 1 and 24 characters.",
            400,
        )

    if "<" in cleaned or ">" in cleaned:
        raise ApiError(
            "invalid_display_name",
            "Display name must not contain angle brackets.",
            400,
        )

    if contains_profanity(cleaned):
        raise ApiError(
            "profane_display_name",
            "Please choose a classroom-friendly display name.",
            400,
        )

    return cleaned


async def _resolve_shared_lesson_or_404(slug: str, viewer_user_id: str) -> dict[str, Any]:
    cleaned_slug = (slug or "").strip()
    if not cleaned_slug or len(cleaned_slug) > 128:
        raise ApiError("lesson_not_found", "Shared lesson not found.", 404)

    lesson_row = await lessons.get_by_slug(cleaned_slug, include_private=True)
    if lesson_row is None:
        raise ApiError("lesson_not_found", "Shared lesson not found.", 404)

    visibility = str(lesson_row.get("visibility") or "private")
    is_owner = str(lesson_row.get("owner_id")) == viewer_user_id
    if visibility not in ("unlisted", "public") and not is_owner:
        raise ApiError("lesson_not_found", "Shared lesson not found.", 404)

    return lesson_row


@router.post(
    "/{slug}/join",
    response_model=PlayJoinResponse,
    dependencies=[
        Depends(rate_limit("play_join", per_minute=PLAY_JOIN_RPM, burst=PLAY_JOIN_BURST))
    ],
)
async def join_shared_lesson(
    slug: str,
    body: PlayJoinRequest,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> PlayJoinResponse:
    """Join a shared lesson by slug (`<= 24` chars, profanity filter, per-lesson player cap)."""
    if not settings.FLAG_SHARE:
        raise ApiError("share_disabled", "Shared lessons are disabled.", 403)

    clean_name = validate_player_display_name(body.display_name)
    lesson_row = await _resolve_shared_lesson_or_404(slug, user.id)
    lesson_id = str(lesson_row["id"])

    existing_players = await players.list_for_lesson(lesson_id, include_hidden=True)
    existing_me = next(
        (row for row in existing_players if str(row.get("user_id")) == user.id),
        None,
    )

    max_players = _resolve_max_players()
    if existing_me is None and len(existing_players) >= max_players:
        raise ApiError(
            "lesson_full",
            f"This lesson has reached its player limit ({max_players}).",
            409,
        )

    # Preserve creator moderation: a hidden player cannot unhide or rename themselves by re-joining.
    if existing_me is not None and bool(existing_me.get("hidden")):
        record_joined_player(lesson_id, user.id)
        total = await points.get_lesson_total(lesson_id, user.id)
        streak = await points.get_user_streak(user.id, lesson_id=lesson_id)
        kept_name = str(existing_me.get("display_name") or clean_name)[:24]
        return PlayJoinResponse(
            lesson_id=lesson_id,
            player=PlayerInfo(
                user_id=user.id,
                display_name=kept_name,
                points=total,
                streak=streak,
                joined_at=existing_me.get("joined_at"),
            ),
        )

    player_info = await players.join(lesson_id, user.id, clean_name)
    record_joined_player(lesson_id, user.id)

    if settings.FLAG_LEADERBOARD:
        await broadcast_leaderboard_safely(lesson_row, settings=settings)

    return PlayJoinResponse(lesson_id=lesson_id, player=player_info)


@router.get(
    "/{slug}/leaderboard",
    response_model=LeaderboardResponse,
    dependencies=[
        Depends(
            rate_limit(
                "play_leaderboard",
                per_minute=PLAY_LEADERBOARD_RPM,
                burst=PLAY_LEADERBOARD_BURST,
            )
        )
    ],
)
async def get_shared_leaderboard(
    slug: str,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> LeaderboardResponse:
    """Return live leaderboard for a shared lesson slug (`creator sees all; visitors top 10 + me`)."""
    if not settings.FLAG_LEADERBOARD:
        raise ApiError("leaderboard_disabled", "Leaderboard feature is disabled.", 403)

    lesson_row = await _resolve_shared_lesson_or_404(slug, user.id)
    is_creator = str(lesson_row.get("owner_id")) == user.id

    return await build_lesson_leaderboard(
        lesson_row,
        viewer_user_id=user.id,
        is_creator=is_creator,
    )
