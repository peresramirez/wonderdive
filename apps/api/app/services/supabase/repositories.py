"""Small server-side repository helpers for Wonderdive routes and background jobs.

Repositories (`Issue #8`, `docs/architecture.md` §8):
- `lessons`: create/get/update/share lessons, scenes, parts, explainers, quizzes, attempts, and full `Lesson` assembly
- `segments`: create/upsert/update progressive 5–10 s segment rows and `SegmentManifest` conversion
- `jobs`: create, update stage progress/pct, complete, and fail background job records
- `sources`: store and query Tavily-grounded `SourceRef` rows (`lesson_sources`)
- `players`: join shared lessons (`lesson_players`), moderate visibility, query `leaderboard` view
- `points`: append-only `points_ledger` awards, lesson totals, streaks, and `GET /v1/me/points` summary
- `uploads`: lookup, ownership-checked attachment to lessons, and analysis persistence
"""
from __future__ import annotations

import secrets
import urllib.parse
import uuid
from collections.abc import Mapping, Sequence
from typing import Any

from app.models.common import (
    Audience,
    JobStatus,
    LessonStatus,
    SegmentStatus,
    ShareVisibility,
    SourceRef,
    VisualStyle,
)
from app.models.lessons import (
    CameraSpec,
    CaptionWord,
    Checkpoint,
    Lesson,
    LessonCreateRequest,
    PartHighlight,
    QuizReplay,
    Scene,
    ScenePart,
    SegmentManifest,
)
from app.models.quiz import PointsEntry, PointsResponse
from app.models.share import (
    LeaderboardEntry,
    LeaderboardResponse,
    PlayerInfo,
    PlayJoinRequest,
)
from app.services.supabase.client import (
    SupabaseError,
    get_async_service_client,
    redact_secrets,
    translate_supabase_error,
)
from app.services.supabase.storage import (
    DEFAULT_ASSET_EXPIRES_IN,
    sign_asset_urls,
)


def _rows(response: Any) -> list[dict[str, Any]]:
    data = getattr(response, "data", None)
    if isinstance(data, list):
        return [dict(item) for item in data if isinstance(item, dict)]
    if isinstance(data, dict):
        return [dict(data)]
    return []


def _first_row(response: Any) -> dict[str, Any] | None:
    rows = _rows(response)
    return rows[0] if rows else None


def _extract_domain(url: str) -> str | None:
    try:
        parsed = urllib.parse.urlparse(url.strip())
        host = (parsed.hostname or "").lower()
        if host.startswith("www."):
            host = host[4:]
        return host or None
    except ValueError:
        return None


def _normalize_camera(raw: Any) -> CameraSpec:
    """Convert stored `segments.camera` JSONB (including `seed.sql` `'part:<key>'` holds) to `CameraSpec`."""
    if isinstance(raw, CameraSpec):
        return raw
    if not isinstance(raw, Mapping):
        return CameraSpec()

    data = dict(raw)
    hold_val = data.get("hold", "full")
    if isinstance(hold_val, str) and hold_val.startswith("part:"):
        if not data.get("push_to"):
            data["push_to"] = hold_val
        data["hold"] = "part"
    elif hold_val not in ("full", "part", "tight"):
        data["hold"] = "full"

    return CameraSpec.model_validate(
        {
            "hold": data.get("hold", "full"),
            "push_to": data.get("push_to"),
            "dive_at_end": bool(data.get("dive_at_end", False)),
            "zoom": data.get("zoom"),
        }
    )


def normalize_job_status(raw_status: str | None) -> JobStatus:
    """Map DB `jobs.status` (`queued|running|ready|succeeded|failed`) onto contract `JobStatus`."""
    if raw_status == "succeeded":
        return "ready"
    if raw_status in ("queued", "running", "ready", "failed"):
        return raw_status  # type: ignore[return-value]
    return "queued"


async def ensure_profile(
    user_id: str,
    *,
    display_name: str | None = None,
    audience: Audience = "teen",
    is_anonymous: bool = True,
    client: Any | None = None,
) -> dict[str, Any]:
    """Ensure a `public.profiles` row exists for `user_id` (provisioning via Auth admin when needed)."""
    supa = client or await get_async_service_client()
    try:
        existing = await supa.table("profiles").select("*").eq("id", user_id).limit(1).execute()
        row = _first_row(existing)
        if row is not None:
            return row

        # `profiles.id` references `auth.users(id)`. Provision auth user if absent so FK holds.
        try:
            user_meta: dict[str, Any] = {"audience": audience}
            if display_name:
                user_meta["display_name"] = display_name[:24]
            await supa.auth.admin.create_user(
                {
                    "id": user_id,
                    "email": f"user-{user_id}@wonderdive.internal",
                    "email_confirm": True,
                    "user_metadata": user_meta,
                }
            )
        except Exception:
            pass

        recheck = await supa.table("profiles").select("*").eq("id", user_id).limit(1).execute()
        row = _first_row(recheck)
        if row is not None:
            return row

        inserted = (
            await supa.table("profiles")
            .upsert(
                {
                    "id": user_id,
                    "display_name": display_name[:24] if display_name else None,
                    "audience": audience,
                },
                on_conflict="id",
            )
            .execute()
        )
        return _first_row(inserted) or {
            "id": user_id,
            "display_name": display_name,
            "audience": audience,
            "is_anonymous": is_anonymous,
        }
    except Exception as exc:
        raise translate_supabase_error(exc, default_code="profile_provision_failed") from None


class UploadsRepository:
    """Helper methods for `public.uploads` rows created by `POST /v1/uploads/sign`."""

    async def get(
        self,
        upload_id: str,
        *,
        client: Any | None = None,
    ) -> dict[str, Any] | None:
        supa = client or await get_async_service_client()
        try:
            res = await supa.table("uploads").select("*").eq("id", upload_id).limit(1).execute()
            return _first_row(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def list_for_lesson(
        self,
        lesson_id: str,
        *,
        client: Any | None = None,
    ) -> list[dict[str, Any]]:
        supa = client or await get_async_service_client()
        try:
            res = (
                await supa.table("uploads")
                .select("*")
                .eq("lesson_id", lesson_id)
                .order("created_at")
                .execute()
            )
            return _rows(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def attach_to_lesson(
        self,
        lesson_id: str,
        upload_ids: Sequence[str],
        *,
        owner_id: str,
        client: Any | None = None,
    ) -> list[dict[str, Any]]:
        """Attach previously signed uploads to `lesson_id`, enforcing uploader ownership."""
        clean_ids = [uid.strip() for uid in upload_ids if uid and uid.strip()]
        if not clean_ids:
            return []

        supa = client or await get_async_service_client()
        try:
            found_res = await supa.table("uploads").select("*").in_("id", clean_ids).execute()
            found = _rows(found_res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

        by_id = {str(r["id"]): r for r in found}
        missing = [uid for uid in clean_ids if uid not in by_id]
        if missing:
            raise SupabaseError(
                "upload_not_found",
                f"Unknown upload_id: {missing[0]}",
                status=404,
            )

        for row in found:
            row_owner = row.get("owner_id")
            if row_owner is not None and str(row_owner) != owner_id:
                raise SupabaseError(
                    "forbidden",
                    "Cannot attach an upload owned by another user.",
                    status=403,
                )
            existing_lesson = row.get("lesson_id")
            if existing_lesson is not None and str(existing_lesson) != lesson_id:
                raise SupabaseError(
                    "upload_already_attached",
                    f"Upload {row['id']} is already attached to another lesson.",
                    status=409,
                )

        try:
            updated = (
                await supa.table("uploads")
                .update({"lesson_id": lesson_id, "owner_id": owner_id})
                .in_("id", clean_ids)
                .execute()
            )
            return _rows(updated)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def save_analysis(
        self,
        upload_id: str,
        analysis: Mapping[str, Any],
        *,
        client: Any | None = None,
    ) -> dict[str, Any]:
        supa = client or await get_async_service_client()
        try:
            res = (
                await supa.table("uploads")
                .update({"analysis": dict(analysis)})
                .eq("id", upload_id)
                .execute()
            )
            row = _first_row(res)
            if row is None:
                raise SupabaseError("upload_not_found", f"Upload {upload_id} not found.", status=404)
            return row
        except Exception as exc:
            raise translate_supabase_error(exc) from None


class SegmentsRepository:
    """Repository helpers for `public.segments` and progressive `SegmentManifest` blocks."""

    async def upsert(
        self,
        *,
        scene_id: str,
        idx: int,
        start_ms: int = 0,
        duration_ms: int = 5000,
        narration: str = "",
        audio_path: str | None = None,
        animation_path: str | None = None,
        camera: CameraSpec | Mapping[str, Any] | None = None,
        highlights: Sequence[PartHighlight | Mapping[str, Any]] | None = None,
        captions: Sequence[CaptionWord | Mapping[str, Any]] | None = None,
        status: SegmentStatus = "queued",
        timings: Mapping[str, Any] | None = None,
        explainer_id: str | None = None,
        lesson_id: str | None = None,
        segment_id: str | None = None,
        client: Any | None = None,
    ) -> dict[str, Any]:
        supa = client or await get_async_service_client()
        cam_json = (
            camera.model_dump(mode="json")
            if isinstance(camera, CameraSpec)
            else dict(camera or {})
        )
        hl_json = [
            h.model_dump(mode="json", exclude_none=True) if isinstance(h, PartHighlight) else dict(h)
            for h in (highlights or ())
        ]
        cap_json = [
            c.model_dump(mode="json", exclude_none=True) if isinstance(c, CaptionWord) else dict(c)
            for c in (captions or ())
        ]

        payload: dict[str, Any] = {
            "scene_id": scene_id,
            "idx": idx,
            "start_ms": max(0, int(start_ms)),
            "duration_ms": max(0, int(duration_ms)),
            "narration": narration,
            "audio_path": audio_path,
            "animation_path": animation_path,
            "camera": cam_json,
            "highlights": hl_json,
            "captions": cap_json,
            "status": status,
            "timings": dict(timings or {}),
        }
        if segment_id is not None:
            payload["id"] = segment_id
        if explainer_id is not None:
            payload["explainer_id"] = explainer_id
        if lesson_id is not None:
            payload["lesson_id"] = lesson_id

        try:
            res = (
                await supa.table("segments")
                .upsert(payload, on_conflict="scene_id,idx")
                .execute()
            )
            row = _first_row(res)
            return row if row is not None else payload
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def update(
        self,
        segment_id: str,
        *,
        status: SegmentStatus | None = None,
        start_ms: int | None = None,
        duration_ms: int | None = None,
        narration: str | None = None,
        audio_path: str | None = None,
        animation_path: str | None = None,
        camera: CameraSpec | Mapping[str, Any] | None = None,
        highlights: Sequence[PartHighlight | Mapping[str, Any]] | None = None,
        captions: Sequence[CaptionWord | Mapping[str, Any]] | None = None,
        timings: Mapping[str, Any] | None = None,
        client: Any | None = None,
    ) -> dict[str, Any]:
        patch: dict[str, Any] = {}
        if status is not None:
            patch["status"] = status
        if start_ms is not None:
            patch["start_ms"] = max(0, int(start_ms))
        if duration_ms is not None:
            patch["duration_ms"] = max(0, int(duration_ms))
        if narration is not None:
            patch["narration"] = narration
        if audio_path is not None:
            patch["audio_path"] = audio_path
        if animation_path is not None:
            patch["animation_path"] = animation_path
        if camera is not None:
            patch["camera"] = (
                camera.model_dump(mode="json") if isinstance(camera, CameraSpec) else dict(camera)
            )
        if highlights is not None:
            patch["highlights"] = [
                h.model_dump(mode="json", exclude_none=True)
                if isinstance(h, PartHighlight)
                else dict(h)
                for h in highlights
            ]
        if captions is not None:
            patch["captions"] = [
                c.model_dump(mode="json", exclude_none=True)
                if isinstance(c, CaptionWord)
                else dict(c)
                for c in captions
            ]
        if timings is not None:
            patch["timings"] = dict(timings)

        supa = client or await get_async_service_client()
        try:
            res = await supa.table("segments").update(patch).eq("id", segment_id).execute()
            row = _first_row(res)
            if row is None:
                raise SupabaseError("segment_not_found", f"Segment {segment_id} not found.", status=404)
            return row
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def get(
        self,
        segment_id: str,
        *,
        client: Any | None = None,
    ) -> dict[str, Any] | None:
        supa = client or await get_async_service_client()
        try:
            res = await supa.table("segments").select("*").eq("id", segment_id).limit(1).execute()
            return _first_row(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def list_for_lesson(
        self,
        lesson_id: str,
        *,
        status: SegmentStatus | None = None,
        include_explainers: bool = False,
        client: Any | None = None,
    ) -> list[dict[str, Any]]:
        supa = client or await get_async_service_client()
        try:
            query = supa.table("segments").select("*").eq("lesson_id", lesson_id)
            if status is not None:
                query = query.eq("status", status)
            if not include_explainers:
                query = query.is_("explainer_id", "null")
            res = await query.order("idx").execute()
            return _rows(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    def to_manifest(
        self,
        row: Mapping[str, Any],
        *,
        scene_idx: int,
        svg_url: str,
        signed_urls: Mapping[str, str] | None = None,
        animation_code: str | None = None,
    ) -> SegmentManifest:
        """Convert a DB `segments` row into a contract-validated `SegmentManifest`."""
        url_map = signed_urls or {}
        raw_audio = row.get("audio_path")
        raw_anim = row.get("animation_path")

        resolved_svg = url_map.get(svg_url, svg_url) if svg_url else "/fixtures/heart/b1-body.svg"
        resolved_audio = (
            url_map.get(raw_audio, raw_audio) if isinstance(raw_audio, str) and raw_audio else None
        )
        resolved_anim = (
            url_map.get(raw_anim, raw_anim) if isinstance(raw_anim, str) and raw_anim else None
        )

        raw_duration = int(row.get("duration_ms") or 0)
        safe_duration = min(60_000, max(1, raw_duration if raw_duration > 0 else 5000))

        raw_captions = row.get("captions")
        captions = [CaptionWord.model_validate(c) for c in raw_captions] if isinstance(raw_captions, list) else []

        raw_highlights = row.get("highlights")
        highlights = (
            [PartHighlight.model_validate(h) for h in raw_highlights]
            if isinstance(raw_highlights, list)
            else []
        )

        return SegmentManifest(
            id=str(row["id"]) if row.get("id") is not None else f"seg-{row.get('idx', 0)}",
            idx=int(row.get("idx", 0)),
            scene=scene_idx,
            start_ms=max(0, int(row.get("start_ms", 0))),
            duration_ms=safe_duration,
            status=row.get("status") if row.get("status") in ("queued", "building", "ready", "failed") else "ready",
            narration=str(row.get("narration") or ""),
            svg=resolved_svg,
            audio=resolved_audio,
            captions=captions,
            camera=_normalize_camera(row.get("camera")),
            animation=resolved_anim,
            animation_code=animation_code,
            highlights=highlights,
        )

    async def list_manifests(
        self,
        lesson_id: str,
        *,
        ready_only: bool = True,
        sign_urls: bool = True,
        expires_in: int = DEFAULT_ASSET_EXPIRES_IN,
        client: Any | None = None,
    ) -> list[SegmentManifest]:
        supa = client or await get_async_service_client()
        try:
            scenes_res = (
                await supa.table("scenes")
                .select("id,idx,svg_path,animation_code")
                .eq("lesson_id", lesson_id)
                .order("idx")
                .execute()
            )
            scene_rows = _rows(scenes_res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

        seg_rows = await self.list_for_lesson(
            lesson_id,
            status="ready" if ready_only else None,
            include_explainers=False,
            client=supa,
        )
        if not seg_rows:
            return []

        scene_by_id = {str(s["id"]): s for s in scene_rows}
        paths_to_sign: list[str] = []
        for s in scene_rows:
            if s.get("svg_path"):
                paths_to_sign.append(str(s["svg_path"]))
        for seg in seg_rows:
            if seg.get("audio_path"):
                paths_to_sign.append(str(seg["audio_path"]))
            if seg.get("animation_path"):
                paths_to_sign.append(str(seg["animation_path"]))

        signed_map = (
            await sign_asset_urls(paths_to_sign, expires_in=expires_in, client=supa)
            if (sign_urls and paths_to_sign)
            else {}
        )

        manifests: list[SegmentManifest] = []
        for seg in seg_rows:
            scene = scene_by_id.get(str(seg.get("scene_id")), {})
            svg_path = str(scene.get("svg_path") or "")
            if not svg_path and ready_only:
                continue
            manifests.append(
                self.to_manifest(
                    seg,
                    scene_idx=int(scene.get("idx", 0)),
                    svg_url=svg_path,
                    signed_urls=signed_map,
                    animation_code=scene.get("animation_code"),
                )
            )
        return manifests


class JobsRepository:
    """Repository helpers for `public.jobs` (`build_lesson`, `build_explainer`, `verify_animation`, `make_clip`)."""

    async def create(
        self,
        *,
        lesson_id: str,
        kind: str,
        status: str = "queued",
        stage: str | None = None,
        pct: int = 0,
        message: str | None = None,
        input_data: Mapping[str, Any] | None = None,
        job_id: str | None = None,
        client: Any | None = None,
    ) -> dict[str, Any]:
        supa = client or await get_async_service_client()
        payload: dict[str, Any] = {
            "lesson_id": lesson_id,
            "kind": kind,
            "status": status,
            "stage": stage,
            "pct": max(0, min(100, int(pct))),
            "message": message,
            "input": dict(input_data or {}),
        }
        if job_id is not None:
            payload["id"] = job_id

        try:
            res = await supa.table("jobs").insert(payload).execute()
            return _first_row(res) or payload
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def get(
        self,
        job_id: str,
        *,
        client: Any | None = None,
    ) -> dict[str, Any] | None:
        supa = client or await get_async_service_client()
        try:
            res = await supa.table("jobs").select("*").eq("id", job_id).limit(1).execute()
            return _first_row(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def list_for_lesson(
        self,
        lesson_id: str,
        *,
        kind: str | None = None,
        client: Any | None = None,
    ) -> list[dict[str, Any]]:
        supa = client or await get_async_service_client()
        try:
            query = supa.table("jobs").select("*").eq("lesson_id", lesson_id)
            if kind is not None:
                query = query.eq("kind", kind)
            res = await query.order("created_at").execute()
            return _rows(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def update_progress(
        self,
        job_id: str,
        *,
        status: str = "running",
        stage: str | None = None,
        pct: int | None = None,
        message: str | None = None,
        timings: Mapping[str, Any] | None = None,
        client: Any | None = None,
    ) -> dict[str, Any]:
        patch: dict[str, Any] = {"status": status}
        if stage is not None:
            patch["stage"] = stage
        if pct is not None:
            patch["pct"] = max(0, min(100, int(pct)))
        if message is not None:
            patch["message"] = redact_secrets(message)[:500]
        if timings is not None:
            patch["timings"] = dict(timings)

        supa = client or await get_async_service_client()
        try:
            res = await supa.table("jobs").update(patch).eq("id", job_id).execute()
            row = _first_row(res)
            if row is None:
                raise SupabaseError("job_not_found", f"Job {job_id} not found.", status=404)
            return row
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def complete(
        self,
        job_id: str,
        *,
        output: Mapping[str, Any] | None = None,
        timings: Mapping[str, Any] | None = None,
        message: str | None = "Completed",
        status: str = "ready",
        client: Any | None = None,
    ) -> dict[str, Any]:
        patch: dict[str, Any] = {
            "status": status,
            "stage": "done",
            "pct": 100,
        }
        if message is not None:
            patch["message"] = redact_secrets(message)[:500]
        if output is not None:
            patch["output"] = dict(output)
        if timings is not None:
            patch["timings"] = dict(timings)

        supa = client or await get_async_service_client()
        try:
            res = await supa.table("jobs").update(patch).eq("id", job_id).execute()
            row = _first_row(res)
            if row is None:
                raise SupabaseError("job_not_found", f"Job {job_id} not found.", status=404)
            return row
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def fail(
        self,
        job_id: str,
        *,
        code: str,
        message: str,
        timings: Mapping[str, Any] | None = None,
        client: Any | None = None,
    ) -> dict[str, Any]:
        safe_message = redact_secrets(message)[:1000]
        patch: dict[str, Any] = {
            "status": "failed",
            "message": safe_message[:500],
            "error": {"code": code[:64], "message": safe_message},
        }
        if timings is not None:
            patch["timings"] = dict(timings)

        supa = client or await get_async_service_client()
        try:
            res = await supa.table("jobs").update(patch).eq("id", job_id).execute()
            row = _first_row(res)
            if row is None:
                raise SupabaseError("job_not_found", f"Job {job_id} not found.", status=404)
            return row
        except Exception as exc:
            raise translate_supabase_error(exc) from None


class SourcesRepository:
    """Repository helpers for Tavily-grounded `public.lesson_sources` rows (`SourceRef`)."""

    @staticmethod
    def to_model(row: Mapping[str, Any]) -> SourceRef:
        url = str(row["url"]).strip()
        raw_title = str(row.get("title") or "").strip()
        domain = _extract_domain(url)
        return SourceRef(
            id=str(row["id"]) if row.get("id") is not None else None,
            title=(raw_title or domain or url)[:300],
            url=url,
            snippet=(str(row["snippet"])[:1000] if row.get("snippet") else None),
            domain=domain,
            used_for=(str(row["used_for"])[:120] if row.get("used_for") else None),
        )

    async def add_many(
        self,
        lesson_id: str,
        items: Sequence[SourceRef | Mapping[str, Any]],
        *,
        used_for: str | None = None,
        part_key: str | None = None,
        client: Any | None = None,
    ) -> list[SourceRef]:
        if not items:
            return []

        rows_to_insert: list[dict[str, Any]] = []
        for item in items:
            item_part_key = part_key
            if isinstance(item, SourceRef):
                ref = item
            else:
                raw_dict = dict(item)
                extracted_pk = raw_dict.pop("part_key", None)
                if item_part_key is None and isinstance(extracted_pk, str):
                    item_part_key = extracted_pk
                ref = SourceRef.model_validate(raw_dict)
            row: dict[str, Any] = {
                "lesson_id": lesson_id,
                "url": ref.url,
                "title": ref.title,
                "snippet": ref.snippet or "",
                "used_for": ref.used_for or used_for,
                "part_key": item_part_key,
            }
            if ref.id is not None:
                row["id"] = ref.id
            rows_to_insert.append(row)

        supa = client or await get_async_service_client()
        try:
            res = await supa.table("lesson_sources").insert(rows_to_insert).execute()
            inserted = _rows(res) or rows_to_insert
            return [self.to_model(r) for r in inserted]
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def add(
        self,
        lesson_id: str,
        source: SourceRef | Mapping[str, Any],
        *,
        used_for: str | None = None,
        part_key: str | None = None,
        client: Any | None = None,
    ) -> SourceRef:
        added = await self.add_many(
            lesson_id,
            [source],
            used_for=used_for,
            part_key=part_key,
            client=client,
        )
        return added[0]

    async def list_for_lesson(
        self,
        lesson_id: str,
        *,
        part_key: str | None = None,
        used_for: str | None = None,
        client: Any | None = None,
    ) -> list[SourceRef]:
        supa = client or await get_async_service_client()
        try:
            query = supa.table("lesson_sources").select("*").eq("lesson_id", lesson_id)
            if part_key is not None:
                query = query.eq("part_key", part_key)
            if used_for is not None:
                query = query.eq("used_for", used_for)
            res = await query.order("created_at").execute()
            return [self.to_model(r) for r in _rows(res)]
        except Exception as exc:
            raise translate_supabase_error(exc) from None


class PointsRepository:
    """Append-only `public.points_ledger` awards, lesson XP totals, streaks, and `/v1/me/points`."""

    @staticmethod
    def to_entry(row: Mapping[str, Any]) -> PointsEntry:
        reason = str(row.get("reason") or "checkpoint").strip() or "checkpoint"
        return PointsEntry(
            id=str(row["id"]) if row.get("id") is not None else None,
            lesson_id=str(row["lesson_id"]),
            delta=int(row["delta"]),
            reason=reason[:120],
            created_at=row.get("created_at"),
        )

    async def award(
        self,
        *,
        user_id: str,
        lesson_id: str,
        delta: int,
        reason: str,
        quiz_id: str | None = None,
        ensure_user_profile: bool = False,
        client: Any | None = None,
    ) -> PointsEntry:
        clean_reason = (reason or "").strip()
        if not clean_reason:
            raise SupabaseError("invalid_points_reason", "reason must not be blank.", status=400)

        supa = client or await get_async_service_client()
        if ensure_user_profile:
            await ensure_profile(user_id, client=supa)

        payload: dict[str, Any] = {
            "user_id": user_id,
            "lesson_id": lesson_id,
            "delta": int(delta),
            "reason": clean_reason[:120],
        }
        if quiz_id is not None:
            payload["quiz_id"] = quiz_id

        try:
            res = await supa.table("points_ledger").insert(payload).execute()
            row = _first_row(res) or payload
            return self.to_entry(row)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def get_lesson_total(
        self,
        lesson_id: str,
        user_id: str,
        *,
        client: Any | None = None,
    ) -> int:
        supa = client or await get_async_service_client()
        try:
            res = (
                await supa.table("points_ledger")
                .select("delta")
                .eq("lesson_id", lesson_id)
                .eq("user_id", user_id)
                .execute()
            )
            total = sum(int(r.get("delta", 0)) for r in _rows(res))
            return max(0, total)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def get_user_streak(
        self,
        user_id: str,
        *,
        lesson_id: str | None = None,
        client: Any | None = None,
    ) -> int:
        supa = client or await get_async_service_client()
        try:
            quiz_ids: list[str] | None = None
            if lesson_id is not None:
                q_res = await supa.table("quizzes").select("id").eq("lesson_id", lesson_id).execute()
                quiz_ids = [str(r["id"]) for r in _rows(q_res) if r.get("id") is not None]
                if not quiz_ids:
                    return 0

            query = (
                supa.table("attempts")
                .select("id,correct,created_at")
                .eq("user_id", user_id)
            )
            if quiz_ids is not None:
                query = query.in_("quiz_id", quiz_ids)
            res = await query.order("created_at", desc=True).limit(100).execute()

            streak = 0
            for row in _rows(res):
                if bool(row.get("correct")):
                    streak += 1
                else:
                    break
            return streak
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def get_summary(
        self,
        user_id: str,
        *,
        limit: int = 20,
        client: Any | None = None,
    ) -> PointsResponse:
        supa = client or await get_async_service_client()
        try:
            res = (
                await supa.table("points_ledger")
                .select("*")
                .eq("user_id", user_id)
                .order("created_at", desc=True)
                .execute()
            )
            all_rows = _rows(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

        total = max(0, sum(int(r.get("delta", 0)) for r in all_rows))
        recent = [self.to_entry(r) for r in all_rows[: max(0, limit)]]
        streak = await self.get_user_streak(user_id, client=supa)
        return PointsResponse(total=total, streak=streak, recent=recent)


class PlayersRepository:
    """Shared-lesson player join, moderation, and live `public.leaderboard` queries."""

    def __init__(self, points_repo: PointsRepository) -> None:
        self._points = points_repo

    async def join(
        self,
        lesson_id: str,
        user_id: str,
        display_name: str,
        *,
        ensure_user_profile: bool = True,
        client: Any | None = None,
    ) -> PlayerInfo:
        validated = PlayJoinRequest(display_name=display_name)
        supa = client or await get_async_service_client()
        if ensure_user_profile:
            await ensure_profile(user_id, display_name=validated.display_name, client=supa)

        try:
            res = (
                await supa.table("lesson_players")
                .upsert(
                    {
                        "lesson_id": lesson_id,
                        "user_id": user_id,
                        "display_name": validated.display_name,
                        "hidden": False,
                    },
                    on_conflict="lesson_id,user_id",
                )
                .execute()
            )
            row = _first_row(res) or {}
        except Exception as exc:
            raise translate_supabase_error(exc) from None

        total = await self._points.get_lesson_total(lesson_id, user_id, client=supa)
        streak = await self._points.get_user_streak(user_id, lesson_id=lesson_id, client=supa)
        return PlayerInfo(
            user_id=user_id,
            display_name=str(row.get("display_name") or validated.display_name)[:24],
            points=total,
            streak=streak,
            joined_at=row.get("joined_at"),
        )

    async def set_hidden(
        self,
        lesson_id: str,
        user_id: str,
        *,
        hidden: bool = True,
        client: Any | None = None,
    ) -> dict[str, Any] | None:
        supa = client or await get_async_service_client()
        try:
            res = (
                await supa.table("lesson_players")
                .update({"hidden": hidden})
                .eq("lesson_id", lesson_id)
                .eq("user_id", user_id)
                .execute()
            )
            return _first_row(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def get_player(
        self,
        lesson_id: str,
        user_id: str,
        *,
        include_hidden: bool = True,
        client: Any | None = None,
    ) -> dict[str, Any] | None:
        supa = client or await get_async_service_client()
        try:
            query = (
                supa.table("lesson_players")
                .select("*")
                .eq("lesson_id", lesson_id)
                .eq("user_id", user_id)
            )
            if not include_hidden:
                query = query.eq("hidden", False)
            res = await query.limit(1).execute()
            return _first_row(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def list_for_lesson(
        self,
        lesson_id: str,
        *,
        include_hidden: bool = False,
        client: Any | None = None,
    ) -> list[dict[str, Any]]:
        supa = client or await get_async_service_client()
        try:
            query = supa.table("lesson_players").select("*").eq("lesson_id", lesson_id)
            if not include_hidden:
                query = query.eq("hidden", False)
            res = await query.order("joined_at").execute()
            return _rows(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def get_leaderboard(
        self,
        lesson_id: str,
        *,
        viewer_user_id: str | None = None,
        is_creator: bool = False,
        visitor_limit: int = 10,
        client: Any | None = None,
    ) -> LeaderboardResponse:
        """Query `public.leaderboard` (`creator sees all; visitors top 10 + me`)."""
        supa = client or await get_async_service_client()
        try:
            res = (
                await supa.table("leaderboard")
                .select("*")
                .eq("lesson_id", lesson_id)
                .order("rank")
                .execute()
            )
            rows = _rows(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

        entries: list[LeaderboardEntry] = []
        me_entry: LeaderboardEntry | None = None

        for idx, row in enumerate(rows):
            uid = str(row["user_id"]) if row.get("user_id") is not None else None
            raw_name = str(row.get("display_name") or row.get("name") or "Player").strip() or "Player"
            pts = max(0, int(row.get("points", row.get("total_points", 0))))
            streak = max(0, int(row.get("streak") or 0))
            rank = max(1, int(row.get("rank") or (idx + 1)))
            is_me = bool(viewer_user_id and uid == viewer_user_id)

            entry = LeaderboardEntry(
                rank=rank,
                user_id=uid,
                name=raw_name[:24],
                points=pts,
                streak=streak,
                is_me=is_me,
            )
            entries.append(entry)
            if is_me:
                me_entry = entry

        visible_players = entries if is_creator else entries[: max(1, visitor_limit)]
        return LeaderboardResponse(
            lesson_id=lesson_id,
            players=visible_players,
            me=me_entry,
        )


class LessonsRepository:
    """Repository helpers for `public.lessons`, child entities (`scenes`, `parts`, `quizzes`), and full `Lesson`."""

    def __init__(
        self,
        *,
        segments_repo: SegmentsRepository,
        sources_repo: SourcesRepository,
        uploads_repo: UploadsRepository,
    ) -> None:
        self._segments = segments_repo
        self._sources = sources_repo
        self._uploads = uploads_repo

    async def create(
        self,
        owner_id: str,
        request: LessonCreateRequest | Mapping[str, Any],
        *,
        title: str = "",
        lesson_id: str | None = None,
        ensure_owner_profile: bool = True,
        client: Any | None = None,
    ) -> dict[str, Any]:
        req = (
            request
            if isinstance(request, LessonCreateRequest)
            else LessonCreateRequest.model_validate(request)
        )
        supa = client or await get_async_service_client()
        if ensure_owner_profile:
            await ensure_profile(owner_id, audience=req.audience, client=supa)

        lid = lesson_id or str(uuid.uuid4())
        payload: dict[str, Any] = {
            "id": lid,
            "owner_id": owner_id,
            "title": title.strip()[:300],
            "prompt": req.prompt,
            "audience": req.audience,
            "style": req.style,
            "language": req.language,
            "status": "queued",
            "visibility": "private",
        }
        try:
            res = await supa.table("lessons").insert(payload).execute()
            lesson_row = _first_row(res) or payload
        except Exception as exc:
            raise translate_supabase_error(exc) from None

        if req.upload_ids:
            await self._uploads.attach_to_lesson(
                str(lesson_row["id"]),
                req.upload_ids,
                owner_id=owner_id,
                client=supa,
            )
        return lesson_row

    async def get_row(
        self,
        lesson_id: str,
        *,
        client: Any | None = None,
    ) -> dict[str, Any] | None:
        supa = client or await get_async_service_client()
        try:
            res = await supa.table("lessons").select("*").eq("id", lesson_id).limit(1).execute()
            return _first_row(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def get_by_slug(
        self,
        share_slug: str,
        *,
        include_private: bool = False,
        client: Any | None = None,
    ) -> dict[str, Any] | None:
        cleaned = (share_slug or "").strip()
        if not cleaned:
            return None
        supa = client or await get_async_service_client()
        try:
            query = supa.table("lessons").select("*").eq("share_slug", cleaned)
            if not include_private:
                query = query.in_("visibility", ["unlisted", "public"])
            res = await query.limit(1).execute()
            return _first_row(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def list_for_owner(
        self,
        owner_id: str,
        *,
        limit: int = 50,
        client: Any | None = None,
    ) -> list[dict[str, Any]]:
        supa = client or await get_async_service_client()
        try:
            res = (
                await supa.table("lessons")
                .select("*")
                .eq("owner_id", owner_id)
                .order("created_at", desc=True)
                .limit(max(1, limit))
                .execute()
            )
            return _rows(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def update(
        self,
        lesson_id: str,
        *,
        title: str | None = None,
        status: LessonStatus | None = None,
        outro: str | None = None,
        visibility: ShareVisibility | None = None,
        share_slug: str | None = None,
        style: VisualStyle | None = None,
        client: Any | None = None,
    ) -> dict[str, Any]:
        patch: dict[str, Any] = {}
        if title is not None:
            patch["title"] = title[:300]
        if status is not None:
            patch["status"] = status
        if outro is not None:
            patch["outro"] = outro[:1000]
        if visibility is not None:
            patch["visibility"] = visibility
        if share_slug is not None:
            patch["share_slug"] = share_slug
        if style is not None:
            patch["style"] = style

        supa = client or await get_async_service_client()
        try:
            res = await supa.table("lessons").update(patch).eq("id", lesson_id).execute()
            row = _first_row(res)
            if row is None:
                raise SupabaseError("lesson_not_found", f"Lesson {lesson_id} not found.", status=404)
            return row
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def set_share(
        self,
        lesson_id: str,
        *,
        visibility: ShareVisibility = "unlisted",
        share_slug: str | None = None,
        client: Any | None = None,
    ) -> dict[str, Any]:
        supa = client or await get_async_service_client()
        existing = await self.get_row(lesson_id, client=supa)
        if existing is None:
            raise SupabaseError("lesson_not_found", f"Lesson {lesson_id} not found.", status=404)

        slug = share_slug or existing.get("share_slug")
        if visibility != "private" and not slug:
            slug = secrets.token_urlsafe(8).replace("-", "").replace("_", "")[:12].lower() or uuid.uuid4().hex[:10]

        patch: dict[str, Any] = {"visibility": visibility}
        if slug is not None:
            patch["share_slug"] = slug

        try:
            res = await supa.table("lessons").update(patch).eq("id", lesson_id).execute()
            return _first_row(res) or {**existing, **patch}
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def upsert_scene(
        self,
        lesson_id: str,
        *,
        idx: int,
        title: str | None = None,
        f13_request: str = "",
        svg_path: str | None = None,
        narration: str = "",
        audio_path: str | None = None,
        animation_code: str | None = None,
        dive_part: str | None = None,
        scale: str | None = None,
        scene_id: str | None = None,
        client: Any | None = None,
    ) -> dict[str, Any]:
        supa = client or await get_async_service_client()
        payload: dict[str, Any] = {
            "lesson_id": lesson_id,
            "idx": int(idx),
            "title": title,
            "f13_request": f13_request,
            "svg_path": svg_path,
            "narration": narration,
            "audio_path": audio_path,
            "animation_code": animation_code,
            "dive_part": dive_part,
            "scale": scale,
        }
        if scene_id is not None:
            payload["id"] = scene_id

        try:
            res = (
                await supa.table("scenes")
                .upsert(payload, on_conflict="lesson_id,idx")
                .execute()
            )
            return _first_row(res) or payload
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def list_scenes(
        self,
        lesson_id: str,
        *,
        client: Any | None = None,
    ) -> list[dict[str, Any]]:
        supa = client or await get_async_service_client()
        try:
            res = (
                await supa.table("scenes")
                .select("*")
                .eq("lesson_id", lesson_id)
                .order("idx")
                .execute()
            )
            return _rows(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def upsert_parts(
        self,
        scene_id: str,
        parts: Sequence[Mapping[str, Any]],
        *,
        client: Any | None = None,
    ) -> list[dict[str, Any]]:
        if not parts:
            return []
        rows_to_upsert = [
            {
                "scene_id": scene_id,
                "part_key": str(p["part_key"]),
                "name": str(p["name"]),
                "note": str(p.get("note") or ""),
                "note_audio_path": p.get("note_audio_path"),
            }
            for p in parts
        ]
        supa = client or await get_async_service_client()
        try:
            res = (
                await supa.table("parts")
                .upsert(rows_to_upsert, on_conflict="scene_id,part_key")
                .execute()
            )
            return _rows(res) or rows_to_upsert
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def get_part(
        self,
        lesson_id: str,
        part_key: str,
        *,
        scene_idx: int | None = None,
        client: Any | None = None,
    ) -> dict[str, Any] | None:
        supa = client or await get_async_service_client()
        scenes = await self.list_scenes(lesson_id, client=supa)
        if scene_idx is not None:
            scenes = [s for s in scenes if int(s.get("idx", -1)) == scene_idx]
        scene_ids = [str(s["id"]) for s in scenes if s.get("id") is not None]
        if not scene_ids:
            return None
        try:
            res = (
                await supa.table("parts")
                .select("*")
                .in_("scene_id", scene_ids)
                .eq("part_key", part_key)
                .limit(1)
                .execute()
            )
            return _first_row(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def upsert_explainer(
        self,
        part_id: str,
        *,
        job_id: str | None = None,
        status: LessonStatus = "queued",
        scenes: Sequence[Mapping[str, Any]] | None = None,
        client: Any | None = None,
    ) -> dict[str, Any]:
        supa = client or await get_async_service_client()
        payload: dict[str, Any] = {
            "part_id": part_id,
            "job_id": job_id,
            "status": status,
            "scenes": [dict(s) for s in (scenes or ())],
        }
        try:
            res = (
                await supa.table("explainers")
                .upsert(payload, on_conflict="part_id")
                .execute()
            )
            return _first_row(res) or payload
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def create_quizzes(
        self,
        lesson_id: str,
        quizzes: Sequence[Mapping[str, Any]],
        *,
        client: Any | None = None,
    ) -> list[dict[str, Any]]:
        if not quizzes:
            return []
        rows_to_insert = []
        for q in quizzes:
            row: dict[str, Any] = {
                "lesson_id": lesson_id,
                "after_scene": int(q["after_scene"]),
                "about_scene": int(q["about_scene"]),
                "replay_ms": max(0, int(q.get("replay_ms", 0))),
                "question": str(q["question"]),
                "options": list(q.get("options") or []),
                "answer": str(q["answer"]),
                "explanation": q.get("explanation"),
            }
            if q.get("id") is not None:
                row["id"] = str(q["id"])
            rows_to_insert.append(row)

        supa = client or await get_async_service_client()
        try:
            res = await supa.table("quizzes").insert(rows_to_insert).execute()
            return _rows(res) or rows_to_insert
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def get_quiz(
        self,
        quiz_id: str,
        *,
        client: Any | None = None,
    ) -> dict[str, Any] | None:
        """Fetch server-only quiz row (including secret `answer` and `explanation` for grading)."""
        supa = client or await get_async_service_client()
        try:
            res = await supa.table("quizzes").select("*").eq("id", quiz_id).limit(1).execute()
            return _first_row(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def list_quizzes(
        self,
        lesson_id: str,
        *,
        client: Any | None = None,
    ) -> list[dict[str, Any]]:
        supa = client or await get_async_service_client()
        try:
            res = (
                await supa.table("quizzes")
                .select("*")
                .eq("lesson_id", lesson_id)
                .order("after_scene")
                .execute()
            )
            return _rows(res)
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def record_attempt(
        self,
        *,
        quiz_id: str,
        user_id: str,
        answer: str,
        correct: bool,
        response_ms: int | None = None,
        feedback: str | None = None,
        attempt_id: str | None = None,
        ensure_user_profile: bool = False,
        client: Any | None = None,
    ) -> dict[str, Any]:
        supa = client or await get_async_service_client()
        if ensure_user_profile:
            await ensure_profile(user_id, client=supa)

        payload: dict[str, Any] = {
            "quiz_id": quiz_id,
            "user_id": user_id,
            "answer": answer[:80],
            "correct": bool(correct),
            "response_ms": max(0, int(response_ms)) if response_ms is not None else None,
            "feedback": feedback,
        }
        if attempt_id is not None:
            payload["id"] = attempt_id

        try:
            res = await supa.table("attempts").insert(payload).execute()
            return _first_row(res) or payload
        except Exception as exc:
            raise translate_supabase_error(exc) from None

    async def get_lesson(
        self,
        lesson_id: str,
        *,
        sign_urls: bool = True,
        expires_in: int = DEFAULT_ASSET_EXPIRES_IN,
        ready_segments_only: bool = True,
        client: Any | None = None,
    ) -> Lesson | None:
        """Assemble the full client-safe `Lesson` contract model (`GET /v1/lessons/{id}`).

        - Never exposes `quizzes.answer` to the caller (`Checkpoint` strips the answer key).
        - Batch-signs all Storage asset paths (`svg_path`, `audio_path`, `animation_path`, `note_audio_path`)
          in a single Supabase Storage request when `sign_urls=True`.
        """
        supa = client or await get_async_service_client()
        lesson_row = await self.get_row(lesson_id, client=supa)
        if lesson_row is None:
            return None

        scene_rows = await self.list_scenes(lesson_id, client=supa)
        scene_ids = [str(s["id"]) for s in scene_rows if s.get("id") is not None]

        part_rows: list[dict[str, Any]] = []
        explainer_part_ids: set[str] = set()
        if scene_ids:
            try:
                p_res = (
                    await supa.table("parts")
                    .select("*")
                    .in_("scene_id", scene_ids)
                    .order("created_at")
                    .execute()
                )
                part_rows = _rows(p_res)
                part_ids = [str(p["id"]) for p in part_rows if p.get("id") is not None]
                if part_ids:
                    exp_res = (
                        await supa.table("explainers")
                        .select("part_id,status")
                        .in_("part_id", part_ids)
                        .eq("status", "ready")
                        .execute()
                    )
                    explainer_part_ids = {
                        str(e["part_id"]) for e in _rows(exp_res) if e.get("part_id") is not None
                    }
            except Exception as exc:
                raise translate_supabase_error(exc) from None

        seg_rows = await self._segments.list_for_lesson(
            lesson_id,
            status="ready" if ready_segments_only else None,
            include_explainers=False,
            client=supa,
        )
        quiz_rows = await self.list_quizzes(lesson_id, client=supa)
        source_models = await self._sources.list_for_lesson(lesson_id, client=supa)

        paths_to_sign: list[str] = []
        for s in scene_rows:
            for key in ("svg_path", "audio_path"):
                if s.get(key):
                    paths_to_sign.append(str(s[key]))
        for p in part_rows:
            if p.get("note_audio_path"):
                paths_to_sign.append(str(p["note_audio_path"]))
        for seg in seg_rows:
            for key in ("audio_path", "animation_path"):
                if seg.get(key):
                    paths_to_sign.append(str(seg[key]))

        signed_map = (
            await sign_asset_urls(paths_to_sign, expires_in=expires_in, client=supa)
            if (sign_urls and paths_to_sign)
            else {}
        )

        parts_by_scene_id: dict[str, list[ScenePart]] = {}
        scene_idx_by_id: dict[str, int] = {}
        for s in scene_rows:
            sid = str(s["id"])
            scene_idx_by_id[sid] = int(s["idx"])

        for p in part_rows:
            sid = str(p["scene_id"])
            s_idx = scene_idx_by_id.get(sid, 0)
            raw_note_audio = p.get("note_audio_path")
            note_audio_url = (
                signed_map.get(raw_note_audio, raw_note_audio)
                if isinstance(raw_note_audio, str) and raw_note_audio
                else None
            )
            sp = ScenePart(
                part_key=str(p["part_key"]),
                scene_idx=s_idx,
                name=str(p["name"]),
                note=str(p.get("note") or ""),
                note_audio_url=note_audio_url,
                has_explainer=str(p.get("id")) in explainer_part_ids,
            )
            parts_by_scene_id.setdefault(sid, []).append(sp)

        scenes: list[Scene] = []
        for s in scene_rows:
            sid = str(s["id"])
            s_idx = int(s["idx"])
            raw_svg = s.get("svg_path")
            raw_audio = s.get("audio_path")
            raw_title = str(s.get("title") or "").strip() or f"Scene {s_idx + 1}"
            raw_req = str(s.get("f13_request") or "").strip() or raw_title

            scenes.append(
                Scene(
                    idx=s_idx,
                    title=raw_title[:200],
                    f13_request=raw_req[:8000],
                    svg_url=(
                        signed_map.get(raw_svg, raw_svg)
                        if isinstance(raw_svg, str) and raw_svg
                        else None
                    ),
                    scale=s.get("scale"),
                    dive_into=s.get("dive_part"),
                    narration=s.get("narration"),
                    audio_url=(
                        signed_map.get(raw_audio, raw_audio)
                        if isinstance(raw_audio, str) and raw_audio
                        else None
                    ),
                    animation_code=s.get("animation_code"),
                    parts=parts_by_scene_id.get(sid, []),
                )
            )

        flattened_parts = [part for sc in scenes for part in sc.parts]

        scene_row_by_id = {str(s["id"]): s for s in scene_rows}
        manifests: list[SegmentManifest] = []
        last_seg_by_scene: dict[int, int] = {}
        first_seg_by_scene: dict[int, int] = {}

        for seg in seg_rows:
            parent_scene = scene_row_by_id.get(str(seg.get("scene_id")), {})
            s_idx = int(parent_scene.get("idx", 0))
            seg_idx = int(seg.get("idx", 0))
            last_seg_by_scene[s_idx] = max(last_seg_by_scene.get(s_idx, seg_idx), seg_idx)
            if s_idx not in first_seg_by_scene:
                first_seg_by_scene[s_idx] = seg_idx

            svg_path = str(parent_scene.get("svg_path") or "")
            if not svg_path and ready_segments_only:
                continue
            manifests.append(
                self._segments.to_manifest(
                    seg,
                    scene_idx=s_idx,
                    svg_url=svg_path,
                    signed_urls=signed_map,
                    animation_code=parent_scene.get("animation_code"),
                )
            )

        checkpoints: list[Checkpoint] = []
        for q in quiz_rows:
            after_scene = int(q["after_scene"])
            about_scene = min(after_scene, int(q["about_scene"]))
            after_segment = last_seg_by_scene.get(after_scene, after_scene)
            opts = [str(opt) for opt in (q.get("options") or [])]
            kind = "multiple_choice" if len(opts) >= 2 else "short_answer"
            replay_ms = max(0, int(q.get("replay_ms") or 0))
            checkpoints.append(
                Checkpoint(
                    quiz_id=str(q["id"]),
                    after_scene=after_scene,
                    after_segment=after_segment,
                    about_scene=about_scene,
                    kind=kind,
                    question=str(q["question"])[:600],
                    options=opts[:6],
                    points=10,
                    replay=QuizReplay(
                        scene_idx=about_scene,
                        segment_idx=first_seg_by_scene.get(about_scene),
                        t=round(replay_ms / 1000.0, 3),
                    ),
                )
            )

        raw_prompt = str(lesson_row.get("prompt") or "").strip() or "Untitled topic"
        raw_title = str(lesson_row.get("title") or "").strip() or raw_prompt[:120]

        stored_meta: dict[str, Any] = {}
        for meta_key in ("presentation_profile", "meta"):
            cand = lesson_row.get(meta_key)
            if isinstance(cand, Mapping):
                stored_meta.update(cand)
        if lesson_row.get("voice_id"):
            stored_meta.setdefault("voice_id", lesson_row["voice_id"])
        if lesson_row.get("speaking_rate") is not None:
            stored_meta.setdefault("speaking_rate", lesson_row["speaking_rate"])

        if not stored_meta.get("voice_id"):
            try:
                job_res = (
                    await supa.table("jobs")
                    .select("input,output,timings")
                    .eq("lesson_id", lesson_id)
                    .eq("kind", "build_lesson")
                    .limit(1)
                    .execute()
                )
                job_row = _first_row(job_res)
                if job_row is not None:
                    for section_key in ("output", "input", "timings"):
                        sec = job_row.get(section_key)
                        if not isinstance(sec, Mapping):
                            continue
                        pp = sec.get("presentation_profile")
                        if isinstance(pp, Mapping):
                            for k, v in pp.items():
                                if v is not None:
                                    stored_meta.setdefault(k, v)
                        for field_key in ("voice_id", "speaking_rate", "visual_style", "language", "audience"):
                            if sec.get(field_key) is not None:
                                stored_meta.setdefault(field_key, sec[field_key])
            except Exception:
                pass

        from app.services.gradium.profile import resolve_lesson_presentation_profile

        resolved_profile = resolve_lesson_presentation_profile(
            {
                "language": str(lesson_row.get("language") or "en"),
                "audience": lesson_row.get("audience") or "teen",
                "style": lesson_row.get("style") or "cutout",
            },
            stored_meta=stored_meta,
        )

        return Lesson(
            id=str(lesson_row["id"]),
            title=raw_title[:300],
            prompt=raw_prompt[:4000],
            audience=lesson_row.get("audience") or "teen",
            style=lesson_row.get("style") or "cutout",
            language=str(lesson_row.get("language") or "en"),
            voice_id=resolved_profile.voice_id,
            speaking_rate=resolved_profile.speaking_rate,
            presentation_profile=resolved_profile,
            status=lesson_row.get("status") or "queued",
            visibility=lesson_row.get("visibility") or "private",
            share_slug=lesson_row.get("share_slug"),
            outro=lesson_row.get("outro"),
            scenes=scenes,
            segments=manifests,
            parts=flattened_parts,
            checkpoints=checkpoints,
            sources=source_models,
        )


uploads = UploadsRepository()
segments = SegmentsRepository()
jobs = JobsRepository()
sources = SourcesRepository()
points = PointsRepository()
players = PlayersRepository(points_repo=points)
lessons = LessonsRepository(
    segments_repo=segments,
    sources_repo=sources,
    uploads_repo=uploads,
)
