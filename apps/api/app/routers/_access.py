"""Shared access-control and private per-player dive-in helpers for API routers (`Issue #142`).

Enforces:
1. Joined-player read & interaction access on shared (`unlisted` / `public`) lessons across
   `/lessons/{id}`, `/lessons/{id}/assets/*`, `/lessons/{id}/agent`, `/lessons/{id}/ask`,
   `/voice/token`, `/lessons/{id}/parts/{part_key}/explainer`, `/lessons/{id}/explainer`,
   `/lessons/{id}/explainers/{job_id}`, `/quiz/*`, and `/lessons/{id}/leaderboard`, while
   denying unjoined callers on `unlisted` lessons and all non-owners on `private` lessons.
2. Zero write access to the lesson itself for joined players.
3. Per-user private dive-in isolation for non-owner players (same per-learner cap and rate
   limits as the creator; never writes to the creator's lesson rows or broadcasts on the
   shared Realtime channel; invisible to other players and the creator).
"""
from __future__ import annotations

import asyncio
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
import logging
import re
import threading
import time
from typing import Any

from app.core.config import Settings, get_settings, redact_secrets
from app.core.errors import ApiError
from app.core.jobs import Job, get_job
from app.core.logging import safe_log
from app.core.security import AuthUser
import app.jobs.build_explainer as build_explainer_module
from app.jobs.build_explainer import (
    ExplainerBuildResult,
    get_explainer_job_access_meta,
    get_explainer_job_snapshot,
)
from app.jobs.build_lesson import LESSON_STORE
from app.models.events import ExplainerReadyEvent, ExplainerSource
from app.models.lessons import Lesson, SegmentManifest
from app.services.supabase import (
    SupabaseNotConfiguredError,
    is_supabase_configured,
    lessons as lessons_repo,
    players as players_repo,
)
from app.services.supabase.client import _async_client_override_ctx

logger = logging.getLogger("app.routers._access")

PLAYER_STATE_TTL_SECONDS = 30 * 60
MAX_TRACKED_LESSON_PLAYERS = 1024
MAX_TRACKED_PRIVATE_JOBS = 2048
MAX_PRIVATE_USER_EVENTS = 64

_UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


def _normalize_part_token(raw: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (raw or "").strip().lower()).strip()


def get_supabase_client_override() -> Any | None:
    """Return active test override client (`override_async_service_client`) if set."""
    return _async_client_override_ctx.get()


def has_supabase_or_override(settings: Settings | None = None) -> bool:
    """Return True when Supabase credentials or an active test client override are present."""
    if _async_client_override_ctx.get() is not None:
        return True
    return is_supabase_configured(settings)


def is_non_owner_player(owner_id: str | None, user: AuthUser | None) -> bool:
    """Return True when `user` is an authenticated non-dev learner distinct from `owner_id`."""
    if user is None or user.is_dev:
        return False
    clean_owner = (owner_id or "").strip()
    return bool(clean_owner and clean_owner != user.id)


@dataclass
class _PrivateExplainerJobRecord:
    job_id: str
    lesson_id: str
    user_id: str
    source: ExplainerSource
    part_key: str | None = None
    created_at: float = field(default_factory=time.monotonic)


class _JoinedPlayerAccessState:
    """Thread-safe fallback membership & per-player private dive-in overlay store."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._joined_at: dict[tuple[str, str], float] = {}
        self._private_jobs: dict[tuple[str, str], _PrivateExplainerJobRecord] = {}
        self._user_overlays: dict[tuple[str, str], list[ExplainerReadyEvent]] = {}
        self._user_overlay_updated_at: dict[tuple[str, str], float] = {}
        self._user_events: dict[tuple[str, str], deque[dict[str, Any]]] = {}
        self._user_events_updated_at: dict[tuple[str, str], float] = {}

    def clear(self) -> None:
        with self._lock:
            self._joined_at.clear()
            self._private_jobs.clear()
            self._user_overlays.clear()
            self._user_overlay_updated_at.clear()
            self._user_events.clear()
            self._user_events_updated_at.clear()

    def _prune_locked(self, now: float) -> None:
        ttl = PLAYER_STATE_TTL_SECONDS

        stale_joins = [k for k, ts in self._joined_at.items() if now - ts >= ttl]
        for k in stale_joins:
            self._joined_at.pop(k, None)
        if len(self._joined_at) > MAX_TRACKED_LESSON_PLAYERS:
            oldest = sorted(self._joined_at, key=lambda k: self._joined_at[k])
            for k in oldest[: len(self._joined_at) - MAX_TRACKED_LESSON_PLAYERS]:
                self._joined_at.pop(k, None)

        stale_jobs = [k for k, rec in self._private_jobs.items() if now - rec.created_at >= ttl]
        for k in stale_jobs:
            self._private_jobs.pop(k, None)
        if len(self._private_jobs) > MAX_TRACKED_PRIVATE_JOBS:
            oldest_jobs = sorted(self._private_jobs, key=lambda k: self._private_jobs[k].created_at)
            for k in oldest_jobs[: len(self._private_jobs) - MAX_TRACKED_PRIVATE_JOBS]:
                self._private_jobs.pop(k, None)

        stale_ov = [
            k
            for k in list(self._user_overlays.keys())
            if now - self._user_overlay_updated_at.get(k, 0.0) >= ttl
        ]
        for k in stale_ov:
            self._user_overlays.pop(k, None)
            self._user_overlay_updated_at.pop(k, None)

        stale_ev = [
            k
            for k in list(self._user_events.keys())
            if now - self._user_events_updated_at.get(k, 0.0) >= ttl
        ]
        for k in stale_ev:
            self._user_events.pop(k, None)
            self._user_events_updated_at.pop(k, None)

    def record_joined(self, lesson_id: str, user_id: str) -> None:
        lid = (lesson_id or "").strip()
        uid = (user_id or "").strip()
        if not lid or not uid:
            return
        now = time.monotonic()
        with self._lock:
            self._prune_locked(now)
            self._joined_at[(lid, uid)] = now

    def has_joined_in_memory(self, lesson_id: str, user_id: str) -> bool:
        lid = (lesson_id or "").strip()
        uid = (user_id or "").strip()
        if not lid or not uid:
            return False
        now = time.monotonic()
        with self._lock:
            self._prune_locked(now)
            return (lid, uid) in self._joined_at

    def record_private_job(
        self,
        *,
        lesson_id: str,
        job_id: str,
        user_id: str,
        source: ExplainerSource,
        part_key: str | None = None,
    ) -> None:
        now = time.monotonic()
        with self._lock:
            self._prune_locked(now)
            self._private_jobs[(lesson_id, job_id)] = _PrivateExplainerJobRecord(
                job_id=job_id,
                lesson_id=lesson_id,
                user_id=user_id,
                source=source,
                part_key=part_key,
                created_at=now,
            )

    def get_private_job(self, lesson_id: str, job_id: str) -> _PrivateExplainerJobRecord | None:
        with self._lock:
            return self._private_jobs.get((lesson_id, job_id))

    def record_private_event(self, user_id: str, lesson_id: str, payload: dict[str, Any]) -> None:
        now = time.monotonic()
        key = (user_id, lesson_id)
        with self._lock:
            self._prune_locked(now)
            buf = self._user_events.get(key)
            if buf is None:
                buf = deque(maxlen=MAX_PRIVATE_USER_EVENTS)
                self._user_events[key] = buf
            buf.append(dict(payload))
            self._user_events_updated_at[key] = now

    def get_private_events(self, user_id: str, lesson_id: str) -> list[dict[str, Any]]:
        with self._lock:
            buf = self._user_events.get((user_id, lesson_id))
            return [dict(item) for item in buf] if buf else []

    def store_overlay_explainer(
        self,
        user_id: str,
        lesson_id: str,
        ready_event: ExplainerReadyEvent,
    ) -> None:
        now = time.monotonic()
        key = (user_id, lesson_id)
        cloned = ready_event.model_copy(deep=True)
        with self._lock:
            self._prune_locked(now)
            items = self._user_overlays.setdefault(key, [])
            for idx, existing in enumerate(items):
                if existing.job_id == cloned.job_id:
                    items[idx] = cloned
                    self._user_overlay_updated_at[key] = now
                    return
            items.append(cloned)
            if len(items) > 16:
                del items[:-16]
            self._user_overlay_updated_at[key] = now

    def get_overlay_explainers(self, user_id: str, lesson_id: str) -> list[ExplainerReadyEvent]:
        with self._lock:
            items = self._user_overlays.get((user_id, lesson_id), [])
            return [ev.model_copy(deep=True) for ev in items]

    def get_overlay_job(
        self,
        user_id: str,
        lesson_id: str,
        job_id: str,
    ) -> ExplainerReadyEvent | None:
        with self._lock:
            for ev in self._user_overlays.get((user_id, lesson_id), []):
                if ev.job_id == job_id:
                    return ev.model_copy(deep=True)
            return None


PLAYER_ACCESS_STATE = _JoinedPlayerAccessState()


def clear_player_access_state() -> None:
    """Clear in-memory joined-player fallback and private dive-in overlays (for tests)."""
    PLAYER_ACCESS_STATE.clear()


def record_joined_player(lesson_id: str, user_id: str) -> None:
    """Record that `user_id` joined `lesson_id` via `/v1/play/{slug}/join`."""
    PLAYER_ACCESS_STATE.record_joined(lesson_id, user_id)


def sync_lesson_store_share(
    lesson_id: str,
    *,
    visibility: str,
    share_slug: str | None,
) -> None:
    """Keep `LESSON_STORE` visibility/slug synced when `POST /v1/lessons/{id}/share` updates DB."""
    rec = LESSON_STORE.get((lesson_id or "").strip())
    if rec is None:
        return
    updates: dict[str, Any] = {"visibility": visibility}
    if share_slug is not None:
        updates["share_slug"] = share_slug
    rec.lesson = rec.lesson.model_copy(update=updates)


async def has_player_joined_lesson(
    lesson_id: str,
    user_id: str,
    *,
    settings: Settings | None = None,
) -> bool:
    """Return True if `user_id` has a `lesson_players` record for `lesson_id`."""
    lid = (lesson_id or "").strip()
    uid = (user_id or "").strip()
    if not lid or not uid:
        return False

    cfg = settings or get_settings()
    if has_supabase_or_override(cfg):
        try:
            row = await players_repo.get_player(lid, uid, include_hidden=True)
            return row is not None
        except SupabaseNotConfiguredError:
            pass
        except Exception:  # noqa: BLE001
            # Fall back to in-memory join record only when `lid` is non-UUID / in-memory store
            if _UUID_RE.match(lid):
                return False

    return PLAYER_ACCESS_STATE.has_joined_in_memory(lid, uid)


async def assert_can_read_lesson(
    lesson: Lesson,
    owner_id: str,
    user: AuthUser | None,
    *,
    settings: Settings | None = None,
) -> Lesson:
    """Verify `user` may read/interact with `lesson` (owner, `public`, or joined player on `unlisted`)."""
    if user is None or user.is_dev:
        return lesson
    clean_owner = (owner_id or "").strip()
    if not clean_owner or clean_owner == user.id:
        return lesson

    cfg = settings or get_settings()
    effective_lesson = lesson

    # If `LESSON_STORE` still holds the initial `private` snapshot from `build_lesson` after the
    # creator shared the lesson in Supabase, refresh visibility/share_slug once from `lessons`.
    if effective_lesson.visibility == "private" and has_supabase_or_override(cfg):
        try:
            row = await lessons_repo.get_row(effective_lesson.id)
        except Exception:  # noqa: BLE001
            row = None
        if row is not None:
            db_vis = str(row.get("visibility") or "private").strip().lower()
            db_slug = str(row.get("share_slug") or "").strip() or None
            if db_vis in ("unlisted", "public"):
                sync_lesson_store_share(
                    effective_lesson.id,
                    visibility=db_vis,
                    share_slug=db_slug,
                )
                effective_lesson = effective_lesson.model_copy(
                    update={"visibility": db_vis, "share_slug": db_slug}  # type: ignore[arg-type]
                )

    if effective_lesson.visibility == "public":
        return effective_lesson

    if effective_lesson.visibility == "unlisted":
        if await has_player_joined_lesson(effective_lesson.id, user.id, settings=cfg):
            return effective_lesson
        raise ApiError(
            "forbidden",
            "Join this shared lesson through its share link before accessing it.",
            403,
        )

    raise ApiError("forbidden", "You do not have access to this lesson.", 403)


async def assert_can_access_lesson_row(
    lesson_row: Mapping[str, Any],
    user: AuthUser,
    *,
    settings: Settings | None = None,
    error_message: str = "You do not have access to this lesson.",
) -> None:
    """Verify `user` may interact with a raw DB `lessons` row (owner, `public`, or joined `unlisted` player)."""
    if user.is_dev:
        return
    owner_id = str(lesson_row.get("owner_id") or "").strip()
    if not owner_id or owner_id == user.id:
        return

    vis = str(lesson_row.get("visibility") or "private").strip().lower()
    if vis == "public":
        return

    lesson_id = str(lesson_row.get("id") or "").strip()
    if vis == "unlisted" and lesson_id:
        if await has_player_joined_lesson(lesson_id, user.id, settings=settings):
            return
        raise ApiError(
            "forbidden",
            "Join this shared lesson through its share link before accessing it.",
            403,
        )

    raise ApiError("forbidden", error_message, 403)


async def assert_can_issue_voice_token_for_lesson(
    lesson_id: str | None,
    user: AuthUser,
    *,
    settings: Settings | None = None,
) -> None:
    """Require a valid `lesson_id` for non-dev callers on `POST /v1/voice/token` and fail closed."""
    if user.is_dev:
        return
    lid = (lesson_id or "").strip()
    if not lid:
        raise ApiError(
            "lesson_id_required",
            "lesson_id is required to request a voice token.",
            400,
        )
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in lid) or ".." in lid:
        raise ApiError("invalid_lesson_id", "Invalid lesson_id.", 400)

    cfg = settings or get_settings()
    rec = LESSON_STORE.get(lid)
    if rec is not None:
        await assert_can_read_lesson(rec.lesson, rec.owner_id, user, settings=cfg)
        return

    from app.routers.demo import is_demo_lesson_enabled

    if is_demo_lesson_enabled(lid, cfg):
        return

    if not _UUID_RE.match(lid) or not has_supabase_or_override(cfg):
        raise ApiError("lesson_not_found", "Lesson was not found.", 404)

    try:
        row = await lessons_repo.get_row(lid)
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "voice.lesson_lookup_failed lesson=%s err=%s",
            safe_log(lid),
            safe_log(redact_secrets(str(exc), cfg) or type(exc).__name__),
        )
        raise ApiError(
            "lesson_lookup_failed",
            "Could not verify access to this lesson.",
            503,
        ) from None

    if row is None:
        raise ApiError("lesson_not_found", "Lesson was not found.", 404)

    await assert_can_access_lesson_row(row, user, settings=cfg)


def apply_player_private_overlays(lesson: Lesson, user: AuthUser | None) -> Lesson:
    """Merge `user`'s own private live dive-in segments onto a fresh `Lesson` copy on read."""
    if user is None:
        return lesson
    overlays = PLAYER_ACCESS_STATE.get_overlay_explainers(user.id, lesson.id)
    if not overlays:
        return lesson

    cloned = lesson.model_copy(deep=True)
    segments = list(cloned.segments)
    overlay_part_keys: set[str] = set()
    extra_sources = list(cloned.sources)
    seen_source_urls = {src.url for src in extra_sources}

    for ev in overlays:
        if ev.part_key:
            overlay_part_keys.add(ev.part_key)
            overlay_part_keys.add(_normalize_part_token(ev.part_key))
        for src in ev.sources:
            if src.url not in seen_source_urls:
                seen_source_urls.add(src.url)
                extra_sources.append(src)

        insert_at = len(segments)
        anchor_scene_idx = cloned.scenes[-1].idx if cloned.scenes else 0
        if not ev.placement.at_end and ev.placement.after_segment_id:
            req_id = ev.placement.after_segment_id
            found_idx = next((i for i, s in enumerate(segments) if s.id == req_id), -1)
            if found_idx != -1:
                sc_val = segments[found_idx].scene
                anchor_scene_idx = sc_val
                while found_idx + 1 < len(segments) and segments[found_idx + 1].scene == sc_val:
                    found_idx += 1
                insert_at = found_idx + 1

        bonus_segs = [
            seg.model_copy(
                deep=True,
                update={
                    "id": seg.id or f"bonus-{ev.job_id}-{pos}",
                    "scene": anchor_scene_idx,
                    "status": "ready",
                },
            )
            for pos, seg in enumerate(ev.segments)
        ]
        segments[insert_at:insert_at] = bonus_segs

    running_ms = 0
    reindexed: list[SegmentManifest] = []
    for idx, seg in enumerate(segments):
        reindexed.append(seg.model_copy(update={"idx": idx, "start_ms": running_ms}))
        running_ms += seg.duration_ms

    scenes = cloned.scenes
    if overlay_part_keys:
        scenes = [
            sc.model_copy(
                update={
                    "parts": [
                        pt.model_copy(
                            update={
                                "has_explainer": bool(
                                    pt.has_explainer
                                    or pt.part_key in overlay_part_keys
                                    or _normalize_part_token(pt.part_key) in overlay_part_keys
                                )
                            }
                        )
                        for pt in sc.parts
                    ]
                }
            )
            for sc in cloned.scenes
        ]

    return cloned.model_copy(
        update={
            "scenes": scenes,
            "parts": [pt for sc in scenes for pt in sc.parts],
            "segments": reindexed,
            "sources": extra_sources,
        }
    )


def start_player_aware_explainer(
    *,
    owner_id: str,
    user: AuthUser,
    lesson_id: str,
    lesson: Lesson,
    source: ExplainerSource,
    settings: Settings,
    **kwargs: Any,
) -> Job[ExplainerBuildResult] | None:
    """Start `build_explainer`, isolating non-owner players into a private per-user overlay."""
    if not is_non_owner_player(owner_id, user):
        return build_explainer_module.start_build_explainer(
            lesson_id=lesson_id,
            lesson=lesson,
            source=source,
            user_id=user.id,
            settings=settings,
            **kwargs,
        )

    lesson_copy = lesson.model_copy(deep=True)
    part_key = kwargs.get("part_key")

    async def _private_player_emit(_lid: str, ev: Any) -> dict[str, Any]:
        """Store joined-player dive-in events strictly per-user — never broadcast or mutate lesson."""
        if hasattr(ev, "model_dump"):
            payload = ev.model_dump(mode="json", exclude_none=True)
        elif isinstance(ev, Mapping):
            payload = dict(ev)
        else:
            payload = {"type": "unknown"}
        PLAYER_ACCESS_STATE.record_private_event(user.id, lesson_id, payload)
        if isinstance(ev, ExplainerReadyEvent):
            PLAYER_ACCESS_STATE.store_overlay_explainer(
                user.id,
                lesson_id,
                ev.model_copy(deep=True, update={"lesson_id": lesson_id}),
            )
        return payload

    call_kwargs = dict(kwargs)
    call_kwargs.pop("emit_fn", None)
    call_kwargs.pop("private_overlay", None)

    job = build_explainer_module.start_build_explainer(
        lesson_id=lesson_id,
        lesson=lesson_copy,
        source=source,
        user_id=user.id,
        private_overlay=True,
        emit_fn=_private_player_emit,
        settings=settings,
        **call_kwargs,
    )
    if job is None:
        return None

    PLAYER_ACCESS_STATE.record_private_job(
        lesson_id=lesson_id,
        job_id=job.id,
        user_id=user.id,
        source=source,
        part_key=str(part_key) if part_key else None,
    )

    if job._task is not None:

        def _capture_ready(done_task: asyncio.Task[Any]) -> None:
            if done_task.cancelled():
                return
            try:
                res = done_task.result()
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "player.private_dive_failed lesson=%s job=%s err=%s",
                    safe_log(lesson_id),
                    safe_log(job.id),
                    safe_log(redact_secrets(str(exc), settings)),
                )
                return
            if res is None:
                return
            try:
                ready_ev = ExplainerReadyEvent(
                    lesson_id=lesson_id,
                    job_id=res.job_id,
                    source=res.source,
                    part_key=res.part_key,
                    title=res.title,
                    segments=res.segments,
                    placement=res.placement,
                    sources=res.sources,
                )
                PLAYER_ACCESS_STATE.store_overlay_explainer(user.id, lesson_id, ready_ev)
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "player.private_dive_overlay_error job=%s err=%s",
                    safe_log(job.id),
                    safe_log(type(exc).__name__),
                )

        job._task.add_done_callback(_capture_ready)

    return job


def make_agent_start_explainer_fn(
    *,
    owner_id: str,
    user: AuthUser,
) -> Callable[..., Any]:
    """Wrap `start_build_explainer` for ADK `LessonAssistant` turns by non-owner joined players."""

    def _wrapped(
        *,
        lesson_id: str,
        lesson: Lesson,
        source: ExplainerSource = "part",
        settings: Settings | None = None,
        **kwargs: Any,
    ) -> Job[ExplainerBuildResult] | None:
        kwargs.pop("user_id", None)
        return start_player_aware_explainer(
            owner_id=owner_id,
            user=user,
            lesson_id=lesson_id,
            lesson=lesson,
            source=source,
            settings=settings or get_settings(),
            **kwargs,
        )

    return _wrapped


async def get_private_explainer_status_if_tracked(
    lesson_id: str,
    job_id: str,
    user: AuthUser,
    *,
    settings: Settings | None = None,
) -> dict[str, Any] | None:
    """Return per-user private explainer snapshot if `(lesson_id, job_id)` belongs to a non-owner player.

    Raises `404 explainer_not_found` if another user (including the creator or another joiner)
    attempts to read a non-owner player's private dive-in. Returns `None` for non-private jobs.
    """
    rec = PLAYER_ACCESS_STATE.get_private_job(lesson_id, job_id)
    if rec is None:
        return None

    if not user.is_dev and rec.user_id != user.id:
        raise ApiError(
            "explainer_not_found",
            f"Explainer job {job_id!r} was not found for lesson {lesson_id!r}.",
            404,
        )

    overlay_ev = PLAYER_ACCESS_STATE.get_overlay_job(rec.user_id, lesson_id, job_id)
    if overlay_ev is not None:
        return {
            "job_id": job_id,
            "lesson_id": lesson_id,
            "status": "ready",
            "stage": "ready",
            "pct": 100,
            "source": overlay_ev.source,
            "part_key": overlay_ev.part_key,
            "title": overlay_ev.title,
            "placement": overlay_ev.placement,
            "segments": overlay_ev.segments,
            "sources": overlay_ev.sources,
            "timings": {"private_overlay": True},
        }

    snapshot = await get_explainer_job_snapshot(lesson_id, job_id, settings=settings)
    if snapshot is None:
        job_obj = get_job(job_id)
        if job_obj is not None:
            raw_status = job_obj.status
            norm_status = (
                "ready"
                if raw_status == "ready"
                else ("failed" if raw_status in ("failed", "cancelled") else raw_status)
            )
            return {
                "job_id": job_id,
                "lesson_id": lesson_id,
                "status": norm_status,
                "stage": norm_status,
                "pct": 100 if norm_status == "ready" else 10,
                "source": rec.source,
                "part_key": rec.part_key,
                "segments": [],
                "sources": [],
                "timings": {"private_overlay": True},
            }
        raise ApiError(
            "explainer_not_found",
            f"Explainer job {job_id!r} was not found for lesson {lesson_id!r}.",
            404,
        )
    return snapshot


async def assert_can_read_explainer_job_fallback(
    lesson_id: str,
    job_id: str,
    *,
    lesson_owner_id: str,
    user: AuthUser,
    settings: Settings | None = None,
) -> None:
    """Enforce dive-in ownership on the shared job-status fallback path even if `_private_jobs` evicted."""
    if user.is_dev:
        return

    job_owner_id, is_private = await get_explainer_job_access_meta(
        lesson_id,
        job_id,
        settings=settings,
    )
    clean_job_owner = (job_owner_id or "").strip()
    clean_lesson_owner = (lesson_owner_id or "").strip()

    owned_by_non_creator = bool(
        clean_job_owner
        and clean_job_owner != "anon"
        and clean_lesson_owner
        and clean_job_owner != clean_lesson_owner
    )
    if is_private or owned_by_non_creator:
        if not clean_job_owner or clean_job_owner != user.id:
            raise ApiError(
                "explainer_not_found",
                f"Explainer job {job_id!r} was not found for lesson {lesson_id!r}.",
                404,
            )
