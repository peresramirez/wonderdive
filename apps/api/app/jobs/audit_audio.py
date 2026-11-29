"""Audio completeness audit for Wonderdive lessons, dive-ins, created dive-ins, and bonus levels.

Guarantees the "no silent sections" contract (`Issue #96`):
- Inspects every playable segment of a lesson (`lesson.segments`) plus every associated
  on-demand dive-in explainer (`source="part"`), selected-area created dive-in (`area`),
  and question bonus level (`source="question"`).
- Flags any segment whose status is not `"ready"`, whose `audio` URL is missing/blank, or
  whose underlying local/fixture/store audio payload is missing or empty (`0` bytes).

CLI usage:
    python -m app.jobs.audit_audio <lesson_id> [--json]
"""
from __future__ import annotations

import argparse
import asyncio
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, field
import json
from pathlib import Path
import sys
from typing import Any, Literal

from app.core.config import REPO_ROOT, Settings, get_settings
from app.jobs.build_explainer import (
    ExplainerBuildResult,
    get_local_explainer_asset,
    load_fixture_lesson,
)
import app.jobs.build_explainer as build_explainer_mod
from app.jobs.build_lesson import LESSON_STORE, SupabaseBridge
from app.models.lessons import Lesson, SegmentManifest
from app.services.gradium.profile import resolve_lesson_presentation_profile
from app.services.supabase import is_supabase_configured, segments as segments_repo

AuditScope = Literal["lesson", "explainer"]

MIN_VALID_AUDIO_BYTES = 16


@dataclass(frozen=True)
class MissingAudioSegment:
    """Single segment failing the non-silent audio audit."""

    scope: AuditScope
    lesson_id: str
    segment_id: str
    idx: int
    scene: int
    reason: str
    job_id: str | None = None
    source: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class AudioAuditReport:
    """Summary of audio completeness across a lesson and all its dive-ins / bonus levels."""

    lesson_id: str
    ok: bool
    checked_segments: int
    lesson_segments: int
    explainer_segments: int
    voice_id: str | None = None
    visual_style: str | None = None
    missing: list[MissingAudioSegment] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "lesson_id": self.lesson_id,
            "ok": self.ok,
            "checked_segments": self.checked_segments,
            "lesson_segments": self.lesson_segments,
            "explainer_segments": self.explainer_segments,
            "voice_id": self.voice_id,
            "visual_style": self.visual_style,
            "missing": [m.to_dict() for m in self.missing],
        }


def _probe_local_audio_bytes(lesson_id: str, audio_url: str) -> tuple[bool, int | None]:
    """Check local/in-memory/fixture audio bytes when `audio_url` is locally addressable.

    Returns `(known_location, byte_length_or_none)`. Remote `http(s)://` signed Storage URLs
    that are not backed by `LESSON_STORE` return `(False, None)`.
    """
    cleaned = audio_url.strip()
    if not cleaned:
        return True, None

    # Strip local testserver origin if present so `/v1/...` paths still resolve in memory.
    path_only = cleaned
    if cleaned.startswith(("http://", "https://")):
        idx_v1 = cleaned.find("/v1/")
        if idx_v1 >= 0 and ("testserver" in cleaned or "127.0.0.1" in cleaned or "localhost" in cleaned):
            path_only = cleaned[idx_v1:]
        else:
            return False, None

    lesson_asset_prefix = f"/v1/lessons/{lesson_id}/assets/"
    if path_only.startswith(lesson_asset_prefix):
        rel = path_only[len(lesson_asset_prefix) :].lstrip("/")
        stored = LESSON_STORE.get_asset(lesson_id, rel)
        return True, (len(stored[0]) if stored is not None else None)

    exp_prefix = f"/v1/lessons/{lesson_id}/explainers/"
    if path_only.startswith(exp_prefix):
        rest = path_only[len(exp_prefix) :]
        parts = rest.split("/assets/", 1)
        if len(parts) == 2 and parts[0] and parts[1]:
            cached = get_local_explainer_asset(lesson_id, parts[0], parts[1])
            return True, (len(cached[0]) if cached is not None else None)

    if path_only.startswith("/fixtures/"):
        pub_file = (REPO_ROOT / "apps" / "web" / "public" / path_only.lstrip("/")).resolve()
        if pub_file.is_file():
            return True, pub_file.stat().st_size
        return True, None

    if path_only.startswith("/v1/demo/assets/"):
        asset_name = path_only[len("/v1/demo/assets/") :].lstrip("/")
        demo_file = (REPO_ROOT / "apps" / "web" / "fixtures" / "demo" / "assets" / asset_name).resolve()
        if demo_file.is_file():
            return True, demo_file.stat().st_size
        stored_demo = LESSON_STORE.get_asset(lesson_id, asset_name)
        if stored_demo is not None:
            return True, len(stored_demo[0])
        return True, None

    return False, None


def audit_segments_list(
    segments: Sequence[SegmentManifest | Mapping[str, Any]],
    *,
    lesson_id: str,
    scope: AuditScope = "lesson",
    job_id: str | None = None,
    source: str | None = None,
    verify_bytes: bool = True,
) -> list[MissingAudioSegment]:
    """Audit a sequence of `SegmentManifest` blocks and return any segments lacking valid audio."""
    issues: list[MissingAudioSegment] = []
    for pos, raw_seg in enumerate(segments):
        if isinstance(raw_seg, SegmentManifest):
            seg_id = raw_seg.id or f"seg-{raw_seg.idx}"
            seg_idx = int(raw_seg.idx)
            scene_idx = int(raw_seg.scene)
            status = str(raw_seg.status)
            audio = raw_seg.audio
            narration = raw_seg.narration
        else:
            seg_idx = int(raw_seg.get("idx", pos))
            seg_id = str(raw_seg.get("id") or f"seg-{seg_idx}")
            scene_idx = int(raw_seg.get("scene", raw_seg.get("scene_idx", 0)))
            status = str(raw_seg.get("status") or "ready")
            raw_audio = raw_seg.get("audio") if "audio" in raw_seg else raw_seg.get("audio_path")
            audio = str(raw_audio) if raw_audio is not None else None
            narration = str(raw_seg.get("narration") or "")

        if status != "ready":
            issues.append(
                MissingAudioSegment(
                    scope=scope,
                    lesson_id=lesson_id,
                    segment_id=seg_id,
                    idx=seg_idx,
                    scene=scene_idx,
                    reason=f"segment_status_{status}",
                    job_id=job_id,
                    source=source,
                )
            )
            continue

        if not narration or not narration.strip():
            issues.append(
                MissingAudioSegment(
                    scope=scope,
                    lesson_id=lesson_id,
                    segment_id=seg_id,
                    idx=seg_idx,
                    scene=scene_idx,
                    reason="empty_narration",
                    job_id=job_id,
                    source=source,
                )
            )
            continue

        if audio is None or not str(audio).strip():
            issues.append(
                MissingAudioSegment(
                    scope=scope,
                    lesson_id=lesson_id,
                    segment_id=seg_id,
                    idx=seg_idx,
                    scene=scene_idx,
                    reason="missing_audio_url",
                    job_id=job_id,
                    source=source,
                )
            )
            continue

        if verify_bytes:
            known_local, byte_len = _probe_local_audio_bytes(lesson_id, str(audio))
            if known_local and (byte_len is None or byte_len < MIN_VALID_AUDIO_BYTES):
                issues.append(
                    MissingAudioSegment(
                        scope=scope,
                        lesson_id=lesson_id,
                        segment_id=seg_id,
                        idx=seg_idx,
                        scene=scene_idx,
                        reason="missing_audio_bytes" if byte_len is None else f"empty_audio_bytes({byte_len})",
                        job_id=job_id,
                        source=source,
                    )
                )

    return issues


def _collect_in_memory_explainers(lesson_id: str) -> list[tuple[str, str | None, list[SegmentManifest | dict[str, Any]]]]:
    """Gather ready dive-in / created dive-in / bonus explainer segments for `lesson_id`."""
    collected: dict[str, tuple[str, str | None, list[SegmentManifest | dict[str, Any]]]] = {}

    with build_explainer_mod._STATE_LOCK:
        cached_results = list(build_explainer_mod._EXPLAINER_RESULTS.values())
    for res in cached_results:
        if isinstance(res, ExplainerBuildResult) and res.lesson_id == lesson_id:
            collected[res.job_id] = (res.job_id, res.source, list(res.segments))

    rec = LESSON_STORE.get(lesson_id)
    if rec is not None:
        for ev in rec.events:
            if isinstance(ev, Mapping) and ev.get("type") == "explainer.ready":
                jid = str(ev.get("job_id") or f"exp-{len(collected)}")
                if jid not in collected:
                    raw_segs = ev.get("segments")
                    if isinstance(raw_segs, list):
                        collected[jid] = (jid, str(ev.get("source") or "part"), list(raw_segs))

    return list(collected.values())


async def _resolve_target_lesson(
    lesson_id: str,
    *,
    settings: Settings,
) -> tuple[Lesson | None, bool]:
    """Load `Lesson` from `LESSON_STORE`, demo bundle, canonical fixtures, or Supabase DB."""
    rec = LESSON_STORE.get(lesson_id)
    if rec is not None:
        return rec.lesson, False

    if lesson_id in ("demo-heart", "demo"):
        demo_lesson_path: Path = REPO_ROOT / "apps" / "web" / "fixtures" / "demo" / "lesson.json"
        if demo_lesson_path.is_file():
            return Lesson.model_validate_json(demo_lesson_path.read_text(encoding="utf-8")), False

    fixture = load_fixture_lesson(lesson_id)
    if fixture is not None:
        return fixture, False

    if is_supabase_configured(settings):
        bridge = SupabaseBridge(settings)
        try:
            loaded = await bridge.fetch_lesson_from_db(lesson_id)
            if loaded is not None:
                return loaded[0], True
        finally:
            await bridge.aclose()

    return None, False


async def audit_lesson_audio(
    lesson_or_id: Lesson | Mapping[str, Any] | str,
    *,
    explainer_results: Sequence[ExplainerBuildResult | Mapping[str, Any]] | None = None,
    verify_bytes: bool = True,
    settings: Settings | None = None,
) -> AudioAuditReport:
    """Audit a lesson and all its dive-ins / bonus levels for missing or empty segment audio."""
    cfg = settings or get_settings()
    loaded_from_db = False

    if isinstance(lesson_or_id, Lesson):
        lesson = lesson_or_id
    elif isinstance(lesson_or_id, Mapping):
        lesson = Lesson.model_validate(lesson_or_id)
    else:
        lid = str(lesson_or_id or "").strip()
        if not lid:
            raise ValueError("lesson_id must not be blank.")
        resolved, loaded_from_db = await _resolve_target_lesson(lid, settings=cfg)
        if resolved is None:
            raise LookupError(f"Lesson {lid!r} was not found.")
        lesson = resolved

    rec = LESSON_STORE.get(lesson.id)
    stored_meta = rec.timings if rec is not None else None
    profile = resolve_lesson_presentation_profile(lesson, stored_meta=stored_meta)

    missing: list[MissingAudioSegment] = []
    if lesson.status == "ready" and len(lesson.segments) == 0:
        missing.append(
            MissingAudioSegment(
                scope="lesson",
                lesson_id=lesson.id,
                segment_id="lesson-empty",
                idx=0,
                scene=0,
                reason="no_playable_segments",
            )
        )

    if rec is not None and rec.failed_segments:
        for failed_idx in sorted(rec.failed_segments):
            missing.append(
                MissingAudioSegment(
                    scope="lesson",
                    lesson_id=lesson.id,
                    segment_id=f"seg-{failed_idx}",
                    idx=failed_idx,
                    scene=0,
                    reason="segment_status_failed",
                )
            )

    missing.extend(
        audit_segments_list(
            lesson.segments,
            lesson_id=lesson.id,
            scope="lesson",
            verify_bytes=verify_bytes,
        )
    )

    explainer_batches: list[tuple[str, str | None, list[SegmentManifest | dict[str, Any]]]] = []
    if explainer_results is not None:
        for idx, item in enumerate(explainer_results):
            if isinstance(item, ExplainerBuildResult):
                explainer_batches.append((item.job_id, item.source, list(item.segments)))
            elif isinstance(item, Mapping):
                jid = str(item.get("job_id") or f"exp-{idx}")
                src = str(item.get("source")) if item.get("source") else None
                segs = list(item.get("segments") or [])
                explainer_batches.append((jid, src, segs))
    else:
        explainer_batches.extend(_collect_in_memory_explainers(lesson.id))
        if loaded_from_db and is_supabase_configured(cfg):
            try:
                all_db_segs = await segments_repo.list_for_lesson(
                    lesson.id,
                    include_explainers=True,
                )
                exp_rows = [r for r in all_db_segs if r.get("explainer_id") is not None]
                if exp_rows:
                    explainer_batches.append(("db-explainers", "explainer", exp_rows))
            except Exception:
                pass

    explainer_seg_count = 0
    for jid, src, seg_list in explainer_batches:
        explainer_seg_count += len(seg_list)
        missing.extend(
            audit_segments_list(
                seg_list,
                lesson_id=lesson.id,
                scope="explainer",
                job_id=jid,
                source=src,
                verify_bytes=verify_bytes,
            )
        )

    total_checked = len(lesson.segments) + explainer_seg_count
    return AudioAuditReport(
        lesson_id=lesson.id,
        ok=(len(missing) == 0 and total_checked > 0),
        checked_segments=total_checked,
        lesson_segments=len(lesson.segments),
        explainer_segments=explainer_seg_count,
        voice_id=profile.voice_id,
        visual_style=profile.visual_style,
        missing=missing,
    )


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m app.jobs.audit_audio",
        description="Audit a Wonderdive lesson and its explainers/bonus levels for segments missing audio.",
    )
    parser.add_argument("lesson_id", help="Lesson UUID, store ID, or fixture slug (e.g. 'heart' or 'demo-heart').")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit machine-readable JSON output.")
    parser.add_argument(
        "--no-bytes-check",
        action="store_true",
        help="Skip probing local/fixture audio file byte lengths.",
    )
    args = parser.parse_args(list(argv) if argv is not None else None)

    try:
        report = asyncio.run(
            audit_lesson_audio(
                args.lesson_id,
                verify_bytes=(not args.no_bytes_check),
            )
        )
    except LookupError as exc:
        if args.as_json:
            print(json.dumps({"ok": False, "error": str(exc)}, indent=2))
        else:
            print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    if args.as_json:
        print(json.dumps(report.to_dict(), indent=2))
    else:
        status_word = "PASS" if report.ok else "FAIL"
        print(
            f"[{status_word}] lesson={report.lesson_id} "
            f"checked={report.checked_segments} "
            f"(lesson={report.lesson_segments}, explainers={report.explainer_segments}) "
            f"voice_id={report.voice_id} style={report.visual_style}"
        )
        for item in report.missing:
            extra = f" job={item.job_id}" if item.job_id else ""
            print(
                f"  - [{item.scope}] {item.segment_id} "
                f"(idx={item.idx}, scene={item.scene}{extra}): {item.reason}"
            )

    return 0 if report.ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
