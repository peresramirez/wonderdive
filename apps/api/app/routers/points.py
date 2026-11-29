"""Learner XP total, streak, and append-only ledger history (`GET /v1/me/points`)."""
from __future__ import annotations

from fastapi import APIRouter, Depends

from app.core.config import Settings, get_settings
from app.core.security import AuthUser, current_user, rate_limit
from app.models.quiz import PointsResponse
from app.services.supabase import points

router = APIRouter(tags=["points"])

ME_POINTS_RPM = 60
ME_POINTS_BURST = 20


@router.get(
    "/me/points",
    response_model=PointsResponse,
    dependencies=[Depends(rate_limit("me_points", per_minute=ME_POINTS_RPM, burst=ME_POINTS_BURST))],
)
async def get_my_points(
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> PointsResponse:
    """Return the authenticated learner's summed XP, active streak, and recent ledger entries."""
    if not settings.FLAG_POINTS:
        return PointsResponse(total=0, streak=0, recent=[])

    return await points.get_summary(user.id)
