"""Lessons routes under `/v1`: `POST /v1/lessons` and `GET /v1/lessons/{id}`."""
from __future__ import annotations

import uuid
from typing import Any

from fastapi import APIRouter, Depends, Response

from app.core.config import Settings, get_settings
from app.core.errors import ApiError
from app.core.jobs import get_job, submit
from app.core.security import AuthUser, current_user, rate_limit
from app.jobs.build_lesson import (
    LESSON_STORE,
    PipelineDeps,
    SupabaseBridge,
    block_build_mode,
    run_build_lesson,
)
from app.models import Lesson, LessonCreateRequest, LessonCreateResponse
from app.routers._access import (
    apply_player_private_overlays,
    assert_can_read_lesson,
    get_supabase_client_override,
)

router = APIRouter(tags=["lessons"])

LESSONS_CREATE_RPM = 10
LESSONS_CREATE_BURST = 5
LESSONS_READ_RPM = 120
LESSONS_READ_BURST = 40


def get_pipeline_deps() -> PipelineDeps | None:
    """FastAPI dependency hook allowing tests to inject stubbed `PipelineDeps`."""
    return None


def _assert_can_read(lesson: Lesson, owner_id: str, user: AuthUser) -> None:
    if lesson.visibility in ("public", "unlisted"):
        return
    if user.is_dev or not owner_id or owner_id == user.id:
        return
    raise ApiError("forbidden", "You do not have access to this lesson.", 403)


@router.post(
    "/lessons",
    status_code=202,
    response_model=LessonCreateResponse,
    dependencies=[
        Depends(rate_limit("lessons_create", per_minute=LESSONS_CREATE_RPM, burst=LESSONS_CREATE_BURST))
    ],
)
async def create_lesson(
    body: LessonCreateRequest,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
    deps: PipelineDeps | None = Depends(get_pipeline_deps),
) -> LessonCreateResponse:
    """Create a lesson and queue the progressive `build_lesson` job (`202 Accepted`)."""
    lesson_id = str(uuid.uuid4())
    job_id = str(uuid.uuid4())

    initial = Lesson(
        id=lesson_id,
        title=body.prompt[:120],
        prompt=body.prompt,
        audience=body.audience,
        style=body.style,
        language=body.language,
        status="queued",
        visibility="private",
    )
    LESSON_STORE.create(initial, owner_id=user.id, job_id=job_id)

    submit(
        "build_lesson",
        run_build_lesson(
            lesson_id,
            job_id,
            body,
            owner_id=user.id,
            settings=settings,
            deps=deps,
        ),
        job_id=job_id,
    )
    return LessonCreateResponse(lesson_id=lesson_id, job_id=job_id, status="queued")


@router.get(
    "/lessons/{lesson_id}",
    response_model=Lesson,
    dependencies=[
        Depends(rate_limit("lessons_read", per_minute=LESSONS_READ_RPM, burst=LESSONS_READ_BURST))
    ],
)
async def get_lesson(
    lesson_id: str,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> Lesson:
    """Return the lesson with the scenes, segment manifests, parts, checkpoints, and sources ready so far."""
    rec = LESSON_STORE.get(lesson_id)
    if rec is not None:
        authorized = await assert_can_read_lesson(
            rec.lesson,
            rec.owner_id,
            user,
            settings=settings,
        )
        return apply_player_private_overlays(authorized, user)

    bridge = SupabaseBridge(settings, client=get_supabase_client_override())
    try:
        loaded = await bridge.fetch_lesson_from_db(lesson_id)
    finally:
        await bridge.aclose()

    if loaded is None:
        raise ApiError("not_found", f"Lesson {lesson_id!r} was not found.", 404)

    lesson, owner_id = loaded
    authorized = await assert_can_read_lesson(lesson, owner_id, user, settings=settings)
    return apply_player_private_overlays(authorized, user)


@router.api_route(
    "/lessons/{lesson_id}",
    methods=["PUT", "PATCH", "DELETE"],
    include_in_schema=False,
    dependencies=[Depends(rate_limit("lesson_write_guard", per_minute=30, burst=10))],
)
async def reject_lesson_mutation(
    lesson_id: str,
    user: AuthUser = Depends(current_user),
) -> Response:
    """Lessons are immutable via HTTP; joined players never get write access to a lesson."""
    _ = (lesson_id, user)
    raise ApiError("forbidden", "Lessons cannot be modified directly.", 403)


@router.get(
    "/lessons/{lesson_id}/build",
    dependencies=[
        Depends(rate_limit("lessons_read", per_minute=LESSONS_READ_RPM, burst=LESSONS_READ_BURST))
    ],
)
async def get_lesson_build(
    lesson_id: str,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    """Return authoritative per-block build timing (`started_at`, `ready_at`, `planned_total`) for ETA calculation."""
    rec = LESSON_STORE.get(lesson_id)
    if rec is not None:
        _assert_can_read(rec.lesson, rec.owner_id, user)
        lesson = rec.lesson
        meta = dict(rec.timings)
        job = get_job(rec.job_id)
        job_active = bool(
            lesson.status in ("queued", "building")
            and (
                meta.get("job_running") is True
                or (job is not None and job.status in ("queued", "running"))
            )
        )
        started_at = meta.get("started_at")
        blocks_started_at = meta.get("blocks_started_at")

        ready_by_idx: dict[int, dict[str, Any]] = {}
        for bt in meta.get("block_timings") or []:
            if isinstance(bt, dict) and isinstance(bt.get("idx"), int):
                ready_by_idx[int(bt["idx"])] = bt

        started_by_idx: dict[int, dict[str, Any]] = {}
        for bs in meta.get("block_started") or []:
            if isinstance(bs, dict) and isinstance(bs.get("idx"), int):
                started_by_idx[int(bs["idx"])] = bs

        seg_by_idx = {seg.idx: seg for seg in lesson.segments}
        planned_raw = meta.get("planned_total_blocks")
        planned_total: int | None
        if lesson.status == "ready":
            planned_total = max(1, len(lesson.segments))
        elif isinstance(planned_raw, int) and planned_raw > 0:
            planned_total = max(planned_raw, len(lesson.segments))
        elif lesson.scenes:
            planned_total = max(len(lesson.scenes), len(lesson.segments))
        else:
            planned_total = None

        max_seen_idx = max(
            [-1, *seg_by_idx.keys(), *ready_by_idx.keys(), *started_by_idx.keys()]
        )
        slot_count = max(
            planned_total or 0,
            max_seen_idx + 1,
            len(lesson.segments),
        )

        blocks_out: list[dict[str, Any]] = []
        for idx in range(slot_count):
            seg = seg_by_idx.get(idx)
            rt = ready_by_idx.get(idx)
            st = started_by_idx.get(idx)
            if idx in rec.failed_segments:
                blk_status = "failed"
            elif seg is not None and seg.status == "ready":
                blk_status = "ready"
            elif rt is not None:
                blk_status = "ready"
            elif st is not None and job_active:
                blk_status = "building"
            else:
                blk_status = "queued"

            blk_mode = (rt or {}).get("mode") or (st or {}).get("mode") or block_build_mode(idx)
            blocks_out.append(
                {
                    "idx": idx,
                    "scene": (
                        seg.scene
                        if seg is not None
                        else int((rt or st or {}).get("scene", idx))
                    ),
                    "status": blk_status,
                    "mode": blk_mode,
                    "duration_ms": (
                        seg.duration_ms
                        if seg is not None
                        else (int(rt["duration_ms"]) if rt and rt.get("duration_ms") else None)
                    ),
                    "build_ms": int(rt["build_ms"]) if rt and isinstance(rt.get("build_ms"), (int, float)) else None,
                    "started_at": (rt or {}).get("started_at") or (st or {}).get("started_at"),
                    "ready_at": (rt or {}).get("ready_at"),
                    "started_at_ms": (rt or {}).get("started_at_ms") or (st or {}).get("started_at_ms"),
                    "ready_at_ms": (rt or {}).get("ready_at_ms"),
                }
            )

        planned_chapters = list(meta.get("planned_chapters") or []) or [
            sc.title for sc in sorted(lesson.scenes, key=lambda s: s.idx) if sc.title
        ]
        source_titles = [src.title for src in lesson.sources if src.title]

        return {
            "lesson_id": lesson.id,
            "status": lesson.status,
            "job_active": job_active,
            "stage": meta.get("stage") or ("ready" if lesson.status == "ready" else "starting"),
            "pct": int(meta.get("pct") or (100 if lesson.status == "ready" else 2)),
            "message": meta.get("message") or "",
            "has_uploads": bool(meta.get("has_uploads")),
            "started_at": started_at,
            "blocks_started_at": blocks_started_at,
            "planned_total": planned_total,
            "planned_chapters": planned_chapters,
            "sources": source_titles,
            "blocks": blocks_out,
        }

    bridge = SupabaseBridge(settings)
    try:
        loaded = await bridge.fetch_lesson_from_db(lesson_id)
    finally:
        await bridge.aclose()

    if loaded is None:
        raise ApiError("not_found", f"Lesson {lesson_id!r} was not found.", 404)

    db_lesson, owner_id = loaded
    _assert_can_read(db_lesson, owner_id, user)
    db_chapters = [sc.title for sc in sorted(db_lesson.scenes, key=lambda s: s.idx) if sc.title]
    db_total = (
        max(1, len(db_lesson.segments))
        if db_lesson.status == "ready"
        else (max(len(db_lesson.scenes), len(db_lesson.segments)) or None)
    )
    return {
        "lesson_id": db_lesson.id,
        "status": db_lesson.status,
        "job_active": False,
        "stage": "ready" if db_lesson.status == "ready" else "interrupted",
        "pct": 100 if db_lesson.status == "ready" else 0,
        "message": "",
        "has_uploads": False,
        "started_at": None,
        "blocks_started_at": None,
        "planned_total": db_total,
        "planned_chapters": db_chapters,
        "sources": [src.title for src in db_lesson.sources if src.title],
        "blocks": [
            {
                "idx": seg.idx,
                "scene": seg.scene,
                "status": seg.status,
                "mode": block_build_mode(seg.idx),
                "duration_ms": seg.duration_ms,
                "build_ms": None,
                "started_at": None,
                "ready_at": None,
                "started_at_ms": None,
                "ready_at_ms": None,
            }
            for seg in sorted(db_lesson.segments, key=lambda s: s.idx)
        ],
    }


@router.get("/lessons/{lesson_id}/assets/{asset_path:path}", include_in_schema=False)
async def get_lesson_asset(
    lesson_id: str,
    asset_path: str,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> Response:
    """Serve locally stored lesson assets (SVG, WAV, JS) when Supabase Storage signed URLs are not used."""
    clean_path = asset_path.strip().lstrip("/")
    if not clean_path or ".." in clean_path.split("/"):
        raise ApiError("invalid_path", "Invalid asset path.", 400)

    rec = LESSON_STORE.get(lesson_id)
    if rec is None:
        raise ApiError("not_found", f"Lesson {lesson_id!r} was not found.", 404)
    cfg = settings if isinstance(settings, Settings) else get_settings()
    await assert_can_read_lesson(rec.lesson, rec.owner_id, user, settings=cfg)

    asset = LESSON_STORE.get_asset(lesson_id, clean_path)
    if asset is None:
        raise ApiError("not_found", f"Asset {clean_path!r} was not found.", 404)

    data, content_type = asset
    return Response(
        content=data,
        media_type=content_type,
        headers={
            "Cache-Control": "private, max-age=3600",
            "X-Content-Type-Options": "nosniff",
        },
    )
