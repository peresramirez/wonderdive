"""On-demand part and selected-area explainer routes.

Endpoints:
- `POST /v1/lessons/{lesson_id}/parts/{part_key}/explainer` ("Dive in" on a named part)
- `POST /v1/lessons/{lesson_id}/explainer` (`{area: {scene_id, bbox: [x, y, w, h]}}` in the scene SVG's `viewBox` units)
- `GET  /v1/lessons/{lesson_id}/explainers/{job_id}` (status, placement, segments, error, timings)
- `GET  /v1/lessons/{lesson_id}/explainers/{job_id}/assets/{asset_name}` (local asset fallback when Storage is unconfigured)

Both `POST` routes start the same `build_explainer` background job (`202 Accepted`) and deliver
`explainer.ready` (with `placement`) over Supabase Realtime channel `lesson:{lesson_id}`.
"""
from __future__ import annotations

import math
import re
from typing import Any
from urllib.parse import unquote

from fastapi import APIRouter, Body, Depends, Query, Response
from pydantic import Field, field_validator

from app.core.config import Settings, get_settings
from app.core.errors import ApiError
from app.core.security import AuthUser, current_user, rate_limit
from app.jobs.build_explainer import (
    MAX_PART_KEY_LEN,
    MAX_RENDERS_IN_FLIGHT_PER_LEARNER,
    get_explainer_job_snapshot,
    get_local_explainer_asset,
    match_lesson_part,
    record_learner_playhead,
    resolve_lesson,
    resolve_scene_and_area_subject,
    start_build_explainer,
)
from app.models.animate import ExplainerCreateRequest, ExplainerCreateResponse
from app.models.common import ContractModel, JobStatus, SourceRef
from app.models.events import ExplainerPlacement, ExplainerSource
from app.models.lessons import Lesson, SegmentManifest
from app.routers._access import (
    assert_can_read_explainer_job_fallback,
    assert_can_read_lesson,
    get_private_explainer_status_if_tracked,
    start_player_aware_explainer,
)
from app.services.supabase import download_asset, is_supabase_configured

router = APIRouter(tags=["explainer"])

_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._\-]{1,128}$")
_SAFE_ASSET_RE = re.compile(r"^[A-Za-z0-9._\-]{1,96}$")
_ASSET_MIME_BY_EXT: dict[str, str] = {
    "svg": "image/svg+xml",
    "wav": "audio/wav",
    "js": "text/javascript",
}


class SelectedAreaSpec(ContractModel):
    """Selected rectangular region `[x, y, w, h]` in the scene SVG's `viewBox` user units."""

    scene_id: str | int
    bbox: tuple[float, float, float, float]

    @field_validator("scene_id")
    @classmethod
    def _validate_scene_id(cls, value: str | int) -> str | int:
        if isinstance(value, bool):
            raise ValueError("scene_id must be a string or non-negative integer")
        if isinstance(value, int):
            if value < 0:
                raise ValueError("scene_id integer must be >= 0")
            return value
        cleaned = value.strip()
        if not cleaned or len(cleaned) > 128 or ".." in cleaned:
            raise ValueError("scene_id must be a valid 1..128 character identifier")
        return cleaned

    @field_validator("bbox")
    @classmethod
    def _validate_bbox(
        cls, value: tuple[float, float, float, float]
    ) -> tuple[float, float, float, float]:
        x, y, w, h = (float(v) for v in value)
        if not all(math.isfinite(v) and abs(v) < 1e6 for v in (x, y, w, h)):
            raise ValueError("bbox values [x, y, w, h] must be finite coordinates with magnitude < 1e6")
        if w <= 0.0 or h <= 0.0:
            raise ValueError("bbox width and height must be > 0")
        return (x, y, w, h)


class AreaExplainerCreateRequest(ContractModel):
    """Request body for `POST /v1/lessons/{lesson_id}/explainer` (`{area: {scene_id, bbox}}`)."""

    area: SelectedAreaSpec
    question: str | None = Field(default=None, max_length=500)
    scene_idx: int | None = Field(default=None, ge=0)
    t: float | None = Field(default=None, ge=0.0)


class ExplainerStatusResponse(ContractModel):
    """Live status, placement, segments, and error details for `GET /v1/lessons/{id}/explainers/{job_id}`."""

    job_id: str = Field(min_length=1, max_length=128)
    lesson_id: str = Field(min_length=1, max_length=128)
    status: JobStatus
    stage: str | None = None
    pct: int | None = None
    source: ExplainerSource | None = None
    part_key: str | None = Field(default=None, max_length=120)
    title: str | None = None
    placement: ExplainerPlacement | None = None
    segments: list[SegmentManifest] = Field(default_factory=list)
    sources: list[SourceRef] = Field(default_factory=list)
    error: str | None = None
    sandbox_error: str | None = None
    duration_ms: int | None = None
    timings: dict[str, Any] = Field(default_factory=dict)


def _validate_lesson_id(lesson_id: str) -> str:
    lid = (lesson_id or "").strip()
    if not lid or not _SAFE_ID_RE.match(lid) or ".." in lid:
        raise ApiError("invalid_lesson_id", "Invalid lesson_id.", 400)
    return lid


def _validate_job_id(job_id: str) -> str:
    jid = (job_id or "").strip()
    if not jid or not _SAFE_ID_RE.match(jid) or ".." in jid:
        raise ApiError("invalid_job_id", "Invalid job_id.", 400)
    return jid


def _normalize_part_key(part_key: str) -> str:
    """URL-decode `part_key` and enforce length/printable bounds (spaces & punctuation are valid)."""
    decoded = unquote(part_key or "").strip()
    if (
        not decoded
        or len(decoded) > MAX_PART_KEY_LEN
        or any(ord(ch) < 32 or ord(ch) == 127 for ch in decoded)
    ):
        raise ApiError(
            "invalid_part_key",
            f"Invalid part_key (must be 1..{MAX_PART_KEY_LEN} printable characters).",
            400,
        )
    return decoded


async def _load_authorized_lesson(
    lid: str,
    user: AuthUser,
    settings: Settings,
) -> tuple[Lesson, str]:
    lesson, meta = await resolve_lesson(lid, settings=settings)
    if lesson is None:
        raise ApiError("lesson_not_found", f"Lesson {lid!r} was not found.", 404)

    owner_id = str((meta or {}).get("owner_id") or "")
    authorized = await assert_can_read_lesson(lesson, owner_id, user, settings=settings)
    return authorized, owner_id


@router.post(
    "/lessons/{lesson_id}/parts/{part_key}/explainer",
    status_code=202,
    response_model=ExplainerCreateResponse,
    dependencies=[Depends(rate_limit("explainer_create", per_minute=12))],
)
async def create_part_explainer(
    lesson_id: str,
    part_key: str,
    body: ExplainerCreateRequest | None = Body(default=None),
    scene_idx: int | None = Query(default=None, ge=0),
    t: float | None = Query(default=None, ge=0.0),
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> ExplainerCreateResponse:
    """Launch an on-demand `build_explainer(source='part')` bonus-level render (`202 Accepted`)."""
    if not settings.FLAG_PART_EXPLAINER:
        raise ApiError(
            "feature_disabled",
            "On-demand part explainers are currently disabled.",
            403,
        )

    lid = _validate_lesson_id(lesson_id)
    decoded_key = _normalize_part_key(part_key)
    lesson, owner_id = await _load_authorized_lesson(lid, user, settings)

    matched_part = match_lesson_part(lesson, decoded_key)
    if matched_part is None:
        raise ApiError(
            "part_not_found",
            f"Part {decoded_key!r} was not found in lesson {lid!r}.",
            404,
        )

    canonical_pk = matched_part.part_key
    if scene_idx is not None:
        effective_scene_idx = scene_idx
    elif t is not None:
        effective_scene_idx = 0
    else:
        effective_scene_idx = matched_part.scene_idx
    effective_t = t if t is not None else 0.0
    playhead = {"scene_idx": effective_scene_idx, "t": effective_t}
    record_learner_playhead(lid, playhead, user_id=user.id)

    question_text = body.question.strip() if (body and body.question and body.question.strip()) else None
    job = start_player_aware_explainer(
        owner_id=owner_id,
        user=user,
        lesson_id=lid,
        source="part",
        question=question_text,
        part=matched_part,
        part_key=canonical_pk,
        playhead=playhead,
        scene_idx=effective_scene_idx,
        t=effective_t,
        lesson=lesson,
        audience=lesson.audience,
        language=lesson.language,
        settings=settings,
    )
    if job is None:
        raise ApiError(
            "too_many_explainers",
            f"At most {MAX_RENDERS_IN_FLIGHT_PER_LEARNER} bonus level renders can run at once. Let one finish first.",
            429,
            headers={"Retry-After": "15"},
        )

    return ExplainerCreateResponse(
        job_id=job.id,
        lesson_id=lid,
        part_key=canonical_pk,
        status="queued",
    )


@router.post(
    "/lessons/{lesson_id}/explainer",
    status_code=202,
    response_model=ExplainerCreateResponse,
    dependencies=[Depends(rate_limit("explainer_create", per_minute=12))],
)
async def create_area_explainer(
    lesson_id: str,
    body: AreaExplainerCreateRequest,
    scene_idx: int | None = Query(default=None, ge=0),
    t: float | None = Query(default=None, ge=0.0),
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> ExplainerCreateResponse:
    """Launch `build_explainer` for a selected SVG area `{area: {scene_id, bbox: [x, y, w, h]}}` (`202 Accepted`)."""
    if not settings.FLAG_PART_EXPLAINER:
        raise ApiError(
            "feature_disabled",
            "On-demand part explainers are currently disabled.",
            403,
        )

    lid = _validate_lesson_id(lesson_id)
    lesson, owner_id = await _load_authorized_lesson(lid, user, settings)

    user_q = body.question.strip() if (body.question and body.question.strip()) else None
    area_res = await resolve_scene_and_area_subject(
        lid,
        lesson,
        scene_id=body.area.scene_id,
        bbox=body.area.bbox,
        question=user_q,
        settings=settings,
    )
    if area_res is None:
        raise ApiError(
            "scene_not_found",
            f"Scene {body.area.scene_id!r} was not found in lesson {lid!r}.",
            404,
        )

    eff_scene_idx = (
        body.scene_idx
        if body.scene_idx is not None
        else (scene_idx if scene_idx is not None else area_res.scene.idx)
    )
    eff_t = body.t if body.t is not None else (t if t is not None else 0.0)
    playhead: dict[str, Any] = {"scene_idx": eff_scene_idx, "t": eff_t}
    record_learner_playhead(lid, playhead, user_id=user.id)

    job = start_player_aware_explainer(
        owner_id=owner_id,
        user=user,
        lesson_id=lid,
        source="part",
        question=area_res.subject_question,
        part=area_res.primary_part,
        part_key=area_res.primary_part_key,
        selected_parts=area_res.matched_parts,
        area_metadata={
            "scene_idx": area_res.scene.idx,
            "scene_title": area_res.scene.title,
            "bbox": list(area_res.bbox),
            "region": area_res.region_description,
            "matched_parts": [p.part_key for p in area_res.matched_parts],
        },
        area={
            "scene_id": body.area.scene_id,
            "bbox": list(body.area.bbox),
        },
        playhead=playhead,
        scene_idx=eff_scene_idx,
        t=eff_t,
        lesson=lesson,
        audience=lesson.audience,
        language=lesson.language,
        settings=settings,
    )
    if job is None:
        raise ApiError(
            "too_many_explainers",
            f"At most {MAX_RENDERS_IN_FLIGHT_PER_LEARNER} bonus level renders can run at once. Let one finish first.",
            429,
            headers={"Retry-After": "15"},
        )

    return ExplainerCreateResponse(
        job_id=job.id,
        lesson_id=lid,
        part_key=area_res.primary_part_key,
        status="queued",
    )


@router.get(
    "/lessons/{lesson_id}/explainers/{job_id}",
    response_model=ExplainerStatusResponse,
    dependencies=[Depends(rate_limit("explainer_read", per_minute=120, burst=40))],
)
async def get_explainer_status(
    lesson_id: str,
    job_id: str,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> ExplainerStatusResponse:
    """Return status, placement, segments, and error for an on-demand bonus-level job."""
    lid = _validate_lesson_id(lesson_id)
    jid = _validate_job_id(job_id)
    _lesson, owner_id = await _load_authorized_lesson(lid, user, settings)

    private_snapshot = await get_private_explainer_status_if_tracked(
        lid,
        jid,
        user,
        settings=settings,
    )
    if private_snapshot is not None:
        return ExplainerStatusResponse.model_validate(private_snapshot)

    await assert_can_read_explainer_job_fallback(
        lid,
        jid,
        lesson_owner_id=owner_id,
        user=user,
        settings=settings,
    )

    snapshot = await get_explainer_job_snapshot(lid, jid, settings=settings)
    if snapshot is None:
        raise ApiError(
            "explainer_not_found",
            f"Explainer job {jid!r} was not found for lesson {lid!r}.",
            404,
        )
    return ExplainerStatusResponse.model_validate(snapshot)


@router.get("/lessons/{lesson_id}/explainers/{job_id}/assets/{asset_name}")
async def get_explainer_local_asset(
    lesson_id: str,
    job_id: str,
    asset_name: str,
    settings: Settings = Depends(get_settings),
) -> Response:
    """Serve cached SVG, WAV, or JS explainer assets (with Supabase Storage fallback when configured)."""
    if (
        not _SAFE_ID_RE.match(lesson_id)
        or not _SAFE_ID_RE.match(job_id)
        or not _SAFE_ASSET_RE.match(asset_name)
        or ".." in lesson_id
        or ".." in job_id
        or ".." in asset_name
    ):
        raise ApiError("invalid_asset_path", "Invalid explainer asset path.", 400)

    cached = get_local_explainer_asset(lesson_id, job_id, asset_name)
    if cached is None and is_supabase_configured(settings):
        safe_lesson = re.sub(r"[^a-zA-Z0-9_-]", "-", lesson_id)[:64] or "lesson"
        safe_job = re.sub(r"[^a-zA-Z0-9_-]", "-", job_id)[:64] or "exp"
        ext = asset_name.rsplit(".", 1)[-1].lower() if "." in asset_name else ""
        inferred_mime = _ASSET_MIME_BY_EXT.get(ext, "application/octet-stream")
        try:
            storage_bytes = await download_asset(
                f"lessons/{safe_lesson}/explainers/{safe_job}/{asset_name}",
                settings=settings,
            )
            cached = (storage_bytes, inferred_mime)
        except Exception:  # noqa: BLE001
            cached = None

    if cached is None:
        raise ApiError("asset_not_found", "Explainer asset not found.", 404)

    raw_bytes, content_type = cached
    return Response(
        content=raw_bytes,
        media_type=content_type,
        headers={
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
            "Cache-Control": "private, max-age=3600",
        },
    )
