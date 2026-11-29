"""Lesson sharing (`POST /v1/lessons/{id}/share`) and lesson leaderboard (`GET /v1/lessons/{id}/leaderboard`)."""
from __future__ import annotations

import logging
import secrets
import uuid
from collections.abc import Mapping, Sequence
from typing import Any

from fastapi import APIRouter, Body, Depends, Request

from app.core.config import Settings, get_settings
from app.core.errors import ApiError
from app.core.security import AuthUser, current_user, rate_limit
from app.models.events import LeaderboardUpdatedEvent
from app.models.share import (
    LeaderboardEntry,
    LeaderboardResponse,
    ShareRequest,
    ShareResponse,
)
from app.routers._access import assert_can_access_lesson_row, sync_lesson_store_share
from app.services.supabase import SupabaseError, emit, lessons, players, points

logger = logging.getLogger("app.routers.share")

router = APIRouter(tags=["share"])

SHARE_RPM = 20
SHARE_BURST = 8
LEADERBOARD_RPM = 60
LEADERBOARD_BURST = 20
VISITOR_LEADERBOARD_LIMIT = 10

_SLUG_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"
_TRANSIENT_REALTIME_CODES = frozenset(
    {"realtime_timeout", "realtime_network_error", "realtime_emit_failed"}
)


def generate_share_slug(length: int = 10) -> str:
    """Generate a URL-safe lowercase alphanumeric share slug (`^[a-z0-9]{3,64}$`)."""
    size = max(6, min(32, length))
    return "".join(secrets.choice(_SLUG_ALPHABET) for _ in range(size))


def resolve_share_url(slug: str, request: Request, settings: Settings) -> str:
    """Build a shareable `/play/{slug}` URL using an allow-listed web origin (never raw untrusted Origin)."""
    allowed = [origin.strip().rstrip("/") for origin in settings.WEB_ORIGINS if origin.strip()]
    req_origin = (request.headers.get("origin") or "").strip().rstrip("/")
    if req_origin and req_origin in allowed:
        return f"{req_origin}/play/{slug}"
    if allowed:
        return f"{allowed[0]}/play/{slug}"
    return f"/play/{slug}"


async def build_lesson_leaderboard(
    lesson_row: Mapping[str, Any],
    *,
    viewer_user_id: str | None,
    is_creator: bool,
    visitor_limit: int = VISITOR_LEADERBOARD_LIMIT,
) -> LeaderboardResponse:
    """Query `public.leaderboard` and ensure streaks remain accurate on `unlisted` lessons."""
    lesson_id = str(lesson_row["id"])
    lb = await players.get_leaderboard(
        lesson_id,
        viewer_user_id=viewer_user_id,
        is_creator=is_creator,
        visitor_limit=visitor_limit,
    )

    # On live Postgres (`security_invoker = true`), `player_lesson_streak` checks `can_read_lesson`
    # using `auth.uid()`, which is NULL under `service_role` on non-public lessons. Refresh any
    # zero-streak scored entries from `attempts` directly so `unlisted` leaderboards stay exact.
    if str(lesson_row.get("visibility") or "private") != "public":
        needs_refresh = [
            entry.user_id
            for entry in lb.players
            if entry.user_id and entry.points > 0 and entry.streak == 0
        ]
        if lb.me and lb.me.user_id and lb.me.points > 0 and lb.me.streak == 0:
            if lb.me.user_id not in needs_refresh:
                needs_refresh.append(lb.me.user_id)

        if needs_refresh:
            refreshed: dict[str, int] = {}
            for uid in needs_refresh:
                refreshed[uid] = await points.get_user_streak(uid, lesson_id=lesson_id)

            updated_players = [
                entry.model_copy(update={"streak": refreshed[entry.user_id]})
                if entry.user_id and entry.user_id in refreshed
                else entry
                for entry in lb.players
            ]
            updated_me = (
                lb.me.model_copy(update={"streak": refreshed[lb.me.user_id]})
                if lb.me and lb.me.user_id and lb.me.user_id in refreshed
                else lb.me
            )
            return LeaderboardResponse(
                lesson_id=lb.lesson_id,
                players=updated_players,
                me=updated_me,
            )

    return lb


async def broadcast_leaderboard_safely(
    lesson_row: Mapping[str, Any],
    *,
    settings: Settings,
) -> list[LeaderboardEntry]:
    """Emit `leaderboard.updated` on channel `lesson:{id}` with top-10 viewer-neutral entries."""
    lesson_id = str(lesson_row["id"])
    public_lb = await build_lesson_leaderboard(
        lesson_row,
        viewer_user_id=None,
        is_creator=False,
        visitor_limit=VISITOR_LEADERBOARD_LIMIT,
    )
    event = LeaderboardUpdatedEvent(
        lesson_id=lesson_id,
        players=public_lb.players,
    )
    try:
        await emit(lesson_id, event, settings=settings)
    except SupabaseError as exc:
        if exc.code in _TRANSIENT_REALTIME_CODES:
            logger.warning(
                "Realtime leaderboard broadcast skipped for lesson %s (%s)",
                lesson_id,
                exc.code,
            )
        else:
            raise
    return public_lb.players


@router.post(
    "/lessons/{lesson_id}/share",
    response_model=ShareResponse,
    dependencies=[Depends(rate_limit("lesson_share", per_minute=SHARE_RPM, burst=SHARE_BURST))],
)
async def share_lesson(
    lesson_id: str,
    request: Request,
    body: ShareRequest | None = Body(default=None),
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> ShareResponse:
    """Configure a lesson's share visibility and return its `/play/{slug}` link (creator only)."""
    if not settings.FLAG_SHARE:
        raise ApiError("share_disabled", "Lesson sharing is disabled.", 403)

    lesson_row = await lessons.get_row(lesson_id)
    if lesson_row is None:
        raise ApiError("lesson_not_found", f"Lesson {lesson_id} not found.", 404)

    if str(lesson_row.get("owner_id")) != user.id:
        raise ApiError("forbidden", "Only the lesson creator can update share settings.", 403)

    req = body or ShareRequest()
    existing_slug = str(lesson_row.get("share_slug") or "").strip() or None

    updated: Mapping[str, Any] | None = None
    for attempt in range(3):
        candidate_slug = existing_slug if (existing_slug and attempt == 0) else generate_share_slug()
        try:
            updated = await lessons.set_share(
                lesson_id,
                visibility=req.visibility,
                share_slug=candidate_slug,
            )
            break
        except SupabaseError as exc:
            if exc.code == "conflict" and attempt < 2:
                existing_slug = None
                continue
            raise

    if updated is None:
        fallback_slug = uuid.uuid4().hex[:12]
        updated = await lessons.set_share(
            lesson_id,
            visibility=req.visibility,
            share_slug=fallback_slug,
        )

    final_slug = str(updated.get("share_slug") or "").strip()
    final_visibility = updated.get("visibility") or req.visibility
    sync_lesson_store_share(
        lesson_id,
        visibility=str(final_visibility),
        share_slug=final_slug or None,
    )
    return ShareResponse(
        url=resolve_share_url(final_slug, request, settings),
        slug=final_slug,
        visibility=final_visibility,
    )


@router.get(
    "/lessons/{lesson_id}/leaderboard",
    response_model=LeaderboardResponse,
    dependencies=[
        Depends(rate_limit("lesson_leaderboard", per_minute=LEADERBOARD_RPM, burst=LEADERBOARD_BURST))
    ],
)
async def get_lesson_leaderboard(
    lesson_id: str,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> LeaderboardResponse:
    """Return live leaderboard for `lesson_id` (`creator sees all; visitors top 10 + me`)."""
    if not settings.FLAG_LEADERBOARD:
        raise ApiError("leaderboard_disabled", "Leaderboard feature is disabled.", 403)

    lesson_row = await lessons.get_row(lesson_id)
    if lesson_row is None:
        raise ApiError("lesson_not_found", f"Lesson {lesson_id} not found.", 404)

    is_creator = str(lesson_row.get("owner_id")) == user.id
    await assert_can_access_lesson_row(
        lesson_row,
        user,
        settings=settings,
        error_message="Leaderboard is private to the lesson creator.",
    )

    return await build_lesson_leaderboard(
        lesson_row,
        viewer_user_id=user.id,
        is_creator=is_creator,
    )
