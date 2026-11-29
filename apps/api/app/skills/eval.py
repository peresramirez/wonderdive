"""Skill evaluation runner: `python -m app.skills.eval <skill>`.

Measures schema-validity rate, semantic check pass rate, and p50 / p95 latency
across `skills/<name>/evals/cases.jsonl` (live) or `examples/*.json` (`--offline`).
"""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import re
import sys
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from app.core.config import redact_secrets

from .loader import SKILLS_DIR, SkillError, SkillPack, list_skills, load_skill
from .runner import SkillSchemaError, run_skill
from .schema_validator import validate_json_schema

_ASCII_WORD_RE = re.compile(r"[A-Za-z]{2,}")


@dataclass(frozen=True)
class EvalCaseResult:
    """Outcome of a single eval case."""

    case_id: str
    schema_valid: bool
    checks_passed: bool
    ms: int
    errors: tuple[str, ...] = field(default_factory=tuple)

    @property
    def success(self) -> bool:
        return self.schema_valid and self.checks_passed

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.case_id,
            "schema_valid": self.schema_valid,
            "checks_passed": self.checks_passed,
            "success": self.success,
            "ms": self.ms,
            "errors": list(self.errors),
        }


@dataclass(frozen=True)
class SkillEvalReport:
    """Aggregated evaluation metrics for one skill."""

    skill: str
    version: str
    model: str
    total: int
    schema_valid_count: int
    success_count: int
    p50_ms: int
    p95_ms: int
    results: tuple[EvalCaseResult, ...] = field(default_factory=tuple)

    @property
    def schema_valid_rate(self) -> float:
        return (self.schema_valid_count / self.total) if self.total else 0.0

    @property
    def success_rate(self) -> float:
        return (self.success_count / self.total) if self.total else 0.0

    def to_dict(self) -> dict[str, Any]:
        return {
            "skill": self.skill,
            "version": self.version,
            "model": self.model,
            "total": self.total,
            "schema_valid_count": self.schema_valid_count,
            "schema_valid_rate": round(self.schema_valid_rate, 4),
            "success_count": self.success_count,
            "success_rate": round(self.success_rate, 4),
            "p50_ms": self.p50_ms,
            "p95_ms": self.p95_ms,
            "p50_s": round(self.p50_ms / 1000.0, 2),
            "p95_s": round(self.p95_ms / 1000.0, 2),
            "results": [r.to_dict() for r in self.results],
        }


def percentile(values: Sequence[int | float], pct: float) -> int:
    """Compute linear-interpolated percentile (e.g. `pct=50` or `pct=95`), rounded to int ms."""
    if not values:
        return 0
    ordered = sorted(float(v) for v in values)
    if len(ordered) == 1:
        return round(ordered[0])
    rank = (max(0.0, min(100.0, pct)) / 100.0) * (len(ordered) - 1)
    low = math.floor(rank)
    high = math.ceil(rank)
    if low == high:
        return round(ordered[low])
    weight = rank - low
    return round(ordered[low] * (1.0 - weight) + ordered[high] * weight)


def load_eval_cases(skill_name: str, *, skills_dir: Path | None = None) -> list[dict[str, Any]]:
    """Read `skills/<skill_name>/evals/cases.jsonl`."""
    pack = load_skill(skill_name, skills_dir=skills_dir)
    cases_path = pack.path / "evals" / "cases.jsonl"
    if not cases_path.is_file():
        raise FileNotFoundError(f"No eval cases found at {cases_path}.")

    cases: list[dict[str, Any]] = []
    for line_no, raw_line in enumerate(cases_path.read_text(encoding="utf-8").splitlines(), start=1):
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        parsed = json.loads(stripped)
        if not isinstance(parsed, dict) or "input" not in parsed:
            raise ValueError(f"{cases_path}:{line_no}: each JSONL case must be an object with 'input'.")
        parsed.setdefault("id", f"case-{len(cases) + 1}")
        cases.append(parsed)
    return cases


def _resolve_dotted_path(data: Any, dotted_path: str) -> Any:
    current = data
    for part in dotted_path.split("."):
        if isinstance(current, Mapping) and part in current:
            current = current[part]
        elif isinstance(current, list) and part.isdigit() and int(part) < len(current):
            current = current[int(part)]
        else:
            return None
    return current


def _word_count(text: str) -> int:
    return len([w for w in re.split(r"\s+", text.strip()) if w])


def _is_english_request(req: str, *, max_words: int = 16) -> tuple[bool, str]:
    words = _word_count(req)
    if words == 0:
        return False, "F13 request is blank"
    if words > max_words:
        return False, f"F13 request has {words} words (> {max_words})"
    if len(_ASCII_WORD_RE.findall(req)) == 0:
        return False, f"F13 request {req!r} does not contain English words"
    return True, ""


def check_skill_output(
    skill_name: str,
    data: Mapping[str, Any],
    *,
    checks: Mapping[str, Any] | None = None,
    input_data: Any = None,
) -> list[str]:
    """Run deterministic domain & declarative checks on `data` beyond JSON Schema validation."""
    errors: list[str] = []

    # 1. Built-in invariant checks per skill
    if skill_name == "f13-request-writer":
        req = str(data.get("request", ""))
        ok, msg = _is_english_request(req, max_words=15)
        if not ok:
            errors.append(msg)
        kind = data.get("kind")
        labels = data.get("labels")
        if kind != "drawing" and labels is True:
            errors.append(f"labels must be false when kind={kind!r} (only drawings take labels=true)")

    elif skill_name == "content-analyst":
        concepts = data.get("concepts") or []
        slugs = [c.get("slug") for c in concepts if isinstance(c, Mapping)]
        if len(slugs) != len(set(slugs)):
            errors.append("concepts contain duplicate slugs")
        if not data.get("visual_descriptions"):
            errors.append("visual_descriptions must contain at least one F13-drawable description")

    elif skill_name == "storyboard":
        outline = data.get("outline") or []
        valid_transitions = {"zoom_dive", "step_reveal", "morph", "pan", "fade"}
        if not (5 <= len(outline) <= 8):
            errors.append(f"storyboard outline must have 5..8 scenes, got {len(outline)}")
        for idx, item in enumerate(outline):
            if not isinstance(item, Mapping):
                continue
            if item.get("scene_idx") != idx:
                errors.append(f"outline[{idx}].scene_idx={item.get('scene_idx')!r}, expected {idx}")
            ok, msg = _is_english_request(str(item.get("f13_request", "")), max_words=16)
            if not ok:
                errors.append(f"outline[{idx}]: {msg}")
            dive_into = str(item.get("dive_into", "")).strip()
            if idx < len(outline) - 1 and not dive_into:
                errors.append(f"outline[{idx}].dive_into must be non-empty on non-final scene")
            if idx == len(outline) - 1 and dive_into:
                errors.append(f"outline[{idx}].dive_into must be empty on the final scene")
            trans = str(item.get("transition") or "")
            if trans not in valid_transitions:
                errors.append(f"outline[{idx}].transition={trans!r} invalid")
            elif idx == len(outline) - 1 and trans == "zoom_dive":
                errors.append("final outline scene must not use transition='zoom_dive'")
            elif item.get("f13_kind") in ("chart", "map") and trans == "zoom_dive":
                errors.append(f"outline[{idx}] kind={item.get('f13_kind')!r} must not use zoom_dive")

        first = data.get("first_segment")
        if isinstance(first, Mapping):
            if first.get("idx") != 0 or first.get("scene") != 0:
                errors.append("first_segment must have idx=0 and scene=0")
            dur = first.get("duration_s", 0)
            if not (5 <= float(dur) <= 10):
                errors.append(f"first_segment.duration_s={dur} outside 5..10 s")
            if not str(first.get("narration", "")).strip():
                errors.append("first_segment.narration is empty")
            wish0 = str(first.get("animation_wish", "")).strip().lower()
            if not wish0 or wish0 in {"none", "static", "n/a", "no animation"}:
                errors.append(f"first_segment.animation_wish must describe motion, got {wish0!r}")
            cam0 = first.get("camera") if isinstance(first.get("camera"), Mapping) else {}
            trans0 = str(cam0.get("transition") or "")
            if trans0 not in valid_transitions:
                errors.append(f"first_segment.camera.transition={trans0!r} invalid")
            elif first.get("f13_kind") in ("chart", "map") and trans0 == "zoom_dive":
                errors.append("first_segment chart/map must not use camera.transition='zoom_dive'")

    elif skill_name == "lesson-planner":
        scenes = data.get("scenes") or []
        segments = data.get("segments") or []
        checkpoints = data.get("checkpoints") or []
        valid_transitions = {"zoom_dive", "step_reveal", "morph", "pan", "fade"}

        if not (5 <= len(scenes) <= 8):
            errors.append(f"lesson-planner must produce 5..8 scenes, got {len(scenes)}")
        if len(segments) < 10:
            errors.append(f"lesson-planner must produce >= 10 segments, got {len(segments)}")

        scene_part_keys: dict[int, set[str]] = {}
        scene_kinds: dict[int, str] = {}
        scene_transitions: dict[int, str] = {}
        for idx, scene in enumerate(scenes):
            if not isinstance(scene, Mapping):
                continue
            if scene.get("idx") != idx:
                errors.append(f"scenes[{idx}].idx={scene.get('idx')!r}, expected {idx}")
            ok, msg = _is_english_request(str(scene.get("f13_request", "")), max_words=16)
            if not ok:
                errors.append(f"scenes[{idx}]: {msg}")
            kind_val = str(scene.get("f13_kind") or "diagram")
            scene_kinds[idx] = kind_val
            sc_trans = str(scene.get("transition") or "")
            scene_transitions[idx] = sc_trans
            if sc_trans not in valid_transitions:
                errors.append(f"scenes[{idx}].transition={sc_trans!r} invalid")
            elif idx == len(scenes) - 1 and sc_trans == "zoom_dive":
                errors.append("final scene must not use transition='zoom_dive'")
            elif kind_val in ("chart", "map") and sc_trans == "zoom_dive":
                errors.append(f"scenes[{idx}] kind={kind_val!r} must not use transition='zoom_dive'")
            parts = scene.get("parts") or []
            pkeys = {str(p.get("part_key", "")).strip() for p in parts if isinstance(p, Mapping)}
            pkeys.discard("")
            scene_part_keys[idx] = pkeys
            dive_into = str(scene.get("dive_into") or "").strip()
            if idx < len(scenes) - 1:
                if not dive_into:
                    errors.append(f"scenes[{idx}].dive_into must be non-empty on non-final scene")
                elif pkeys and dive_into not in pkeys:
                    errors.append(
                        f"scenes[{idx}].dive_into={dive_into!r} not in scene parts {sorted(pkeys)!r}"
                    )
            elif dive_into:
                errors.append(f"scenes[{idx}].dive_into must be empty on final scene")

        scenes_covered: set[int] = set()
        last_seg_for_scene: dict[int, Mapping[str, Any]] = {}
        for idx, seg in enumerate(segments):
            if not isinstance(seg, Mapping):
                continue
            if seg.get("idx") != idx:
                errors.append(f"segments[{idx}].idx={seg.get('idx')!r}, expected {idx}")
            sc_idx = seg.get("scene")
            if not isinstance(sc_idx, int) or not (0 <= sc_idx < len(scenes)):
                errors.append(f"segments[{idx}].scene={sc_idx!r} out of range 0..{len(scenes) - 1}")
            else:
                scenes_covered.add(sc_idx)
                last_seg_for_scene[sc_idx] = seg
            dur_ms = seg.get("duration_ms", 0)
            if not (5000 <= int(dur_ms) <= 10000):
                errors.append(f"segments[{idx}].duration_ms={dur_ms} outside 5000..10000 ms (5–10 s)")
            if not str(seg.get("narration", "")).strip():
                errors.append(f"segments[{idx}].narration is empty")
            wish = str(seg.get("animation_wish", "")).strip().lower()
            if not wish or wish in {"none", "static", "n/a", "no animation"}:
                errors.append(f"segments[{idx}].animation_wish must describe motion, got {wish!r}")
            cam = seg.get("camera") if isinstance(seg.get("camera"), Mapping) else {}
            seg_trans = str(cam.get("transition") or "")
            if seg_trans not in valid_transitions:
                errors.append(f"segments[{idx}].camera.transition={seg_trans!r} invalid")
            elif isinstance(sc_idx, int) and scene_kinds.get(sc_idx) in ("chart", "map") and seg_trans == "zoom_dive":
                errors.append(f"segments[{idx}] on {scene_kinds[sc_idx]} scene must not use zoom_dive")

        for sc_idx in range(len(scenes)):
            if sc_idx not in scenes_covered:
                errors.append(f"scene {sc_idx} has no segments")
            elif sc_idx in last_seg_for_scene:
                cam = last_seg_for_scene[sc_idx].get("camera") or {}
                dive_end = bool(cam.get("dive_at_end")) if isinstance(cam, Mapping) else False
                seg_trans = str(cam.get("transition") or "") if isinstance(cam, Mapping) else ""
                sc_trans = scene_transitions.get(sc_idx, "")
                if sc_idx < len(scenes) - 1:
                    if (sc_trans == "zoom_dive" or seg_trans == "zoom_dive") and not dive_end:
                        errors.append(
                            f"last segment of zoom_dive scene {sc_idx} should set camera.dive_at_end=true"
                        )
                    if sc_trans != "zoom_dive" and seg_trans != "zoom_dive" and dive_end:
                        errors.append(
                            f"last segment of non-zoom_dive scene {sc_idx} ({sc_trans}) must set camera.dive_at_end=false"
                        )
                if sc_idx == len(scenes) - 1:
                    if dive_end:
                        errors.append("last segment of final scene must set camera.dive_at_end=false")
                    if seg_trans == "zoom_dive":
                        errors.append("last segment of final scene must not use camera.transition='zoom_dive'")

        for c_idx, cp in enumerate(checkpoints):
            if not isinstance(cp, Mapping):
                continue
            after_sc = cp.get("after_scene")
            about_sc = cp.get("about_scene")
            after_seg = cp.get("after_segment")
            if isinstance(after_sc, int) and isinstance(about_sc, int):
                if about_sc > after_sc:
                    errors.append(
                        f"checkpoints[{c_idx}]: about_scene ({about_sc}) > after_scene ({after_sc})"
                    )
                if not (0 <= after_sc < len(scenes)):
                    errors.append(f"checkpoints[{c_idx}]: after_scene ({after_sc}) out of scene bounds")
            if isinstance(after_seg, int) and not (0 <= after_seg < len(segments)):
                errors.append(f"checkpoints[{c_idx}]: after_segment ({after_seg}) out of segment bounds")
            if cp.get("kind") == "multiple_choice":
                opts = cp.get("options") or []
                ans = cp.get("answer")
                if len(opts) < 3:
                    errors.append(f"checkpoints[{c_idx}]: multiple_choice needs >= 3 options")
                elif ans not in opts:
                    errors.append(f"checkpoints[{c_idx}]: answer {ans!r} not in options {opts!r}")

    elif skill_name == "narrator":
        segs = data.get("segments") or []
        for idx, seg in enumerate(segs):
            if not isinstance(seg, Mapping):
                continue
            line = str(seg.get("narration", "")).strip()
            if not line:
                errors.append(f"segments[{idx}].narration is empty")
            if "```" in line or line.startswith(("- ", "* ", "#")):
                errors.append(f"segments[{idx}].narration contains markdown formatting")
            est = float(seg.get("estimated_duration_s", 0))
            if not (5.0 <= est <= 10.0):
                errors.append(f"segments[{idx}].estimated_duration_s={est} outside 5..10 s")

        if isinstance(input_data, Mapping) and segs:
            dive_target = str(input_data.get("dive_into") or "").strip()
            if dive_target:
                last_line = str(segs[-1].get("narration", "")).lower()
                tokens = [t for t in re.split(r"[-_\s]+", dive_target.lower()) if len(t) >= 3]
                if tokens and not any(tok in last_line for tok in tokens):
                    errors.append(
                        f"final narration line {last_line!r} did not reference dive door {dive_target!r}"
                    )

    # 2. Declarative per-case checks from `evals/cases.jsonl`
    if checks:
        serialized_lower = json.dumps(data, ensure_ascii=False).lower()

        equals_map = checks.get("equals")
        if isinstance(equals_map, Mapping):
            for field_path, expected in equals_map.items():
                actual = _resolve_dotted_path(data, str(field_path))
                if actual != expected:
                    errors.append(f"check equals[{field_path}]: expected {expected!r}, got {actual!r}")

        in_map = checks.get("in")
        if isinstance(in_map, Mapping):
            for field_path, allowed in in_map.items():
                actual = _resolve_dotted_path(data, str(field_path))
                if isinstance(allowed, list) and actual not in allowed:
                    errors.append(f"check in[{field_path}]: {actual!r} not in {allowed!r}")

        must_any = checks.get("must_contain_any")
        if isinstance(must_any, list) and must_any:
            if not any(str(tok).lower() in serialized_lower for tok in must_any):
                errors.append(f"output did not contain any of {must_any!r}")

        must_not = checks.get("must_not_contain")
        if isinstance(must_not, list):
            for forbidden in must_not:
                if str(forbidden).lower() in serialized_lower:
                    errors.append(f"output contained forbidden token {forbidden!r}")

        min_scenes = checks.get("min_scenes")
        if isinstance(min_scenes, int):
            scene_list = data.get("scenes") or data.get("outline") or []
            if len(scene_list) < min_scenes:
                errors.append(f"expected >= {min_scenes} scenes, got {len(scene_list)}")

        max_scenes = checks.get("max_scenes")
        if isinstance(max_scenes, int):
            scene_list = data.get("scenes") or data.get("outline") or []
            if len(scene_list) > max_scenes:
                errors.append(f"expected <= {max_scenes} scenes, got {len(scene_list)}")

        min_segments = checks.get("min_segments")
        if isinstance(min_segments, int):
            seg_list = data.get("segments") or []
            if len(seg_list) < min_segments:
                errors.append(f"expected >= {min_segments} segments, got {len(seg_list)}")

        forbid_transitions = checks.get("forbid_transitions")
        if isinstance(forbid_transitions, list) and forbid_transitions:
            forbidden_set = {str(t) for t in forbid_transitions}
            for idx, sc in enumerate(data.get("scenes") or data.get("outline") or []):
                if isinstance(sc, Mapping) and str(sc.get("transition") or "") in forbidden_set:
                    errors.append(f"scene/outline[{idx}].transition={sc.get('transition')!r} is forbidden for this content")
            first_seg = data.get("first_segment")
            if isinstance(first_seg, Mapping):
                cam0 = first_seg.get("camera") if isinstance(first_seg.get("camera"), Mapping) else {}
                if str(cam0.get("transition") or "") in forbidden_set:
                    errors.append(f"first_segment.camera.transition={cam0.get('transition')!r} is forbidden for this content")
            for idx, seg in enumerate(data.get("segments") or []):
                if isinstance(seg, Mapping):
                    cam = seg.get("camera") if isinstance(seg.get("camera"), Mapping) else {}
                    if str(cam.get("transition") or "") in forbidden_set:
                        errors.append(f"segments[{idx}].camera.transition={cam.get('transition')!r} is forbidden for this content")

        max_avg_words = checks.get("max_avg_narration_words")
        if isinstance(max_avg_words, (int, float)):
            segs = data.get("segments") or []
            if segs:
                avg_w = sum(_word_count(str(s.get("narration", ""))) for s in segs) / len(segs)
                if avg_w > float(max_avg_words):
                    errors.append(f"avg narration words {avg_w:.1f} > max {max_avg_words}")

    return errors


async def evaluate_skill_offline(
    skill_name: str,
    *,
    skills_dir: Path | None = None,
) -> SkillEvalReport:
    """Validate a skill's `examples/*.json` outputs against `schema.json` + domain checks offline."""
    pack: SkillPack = load_skill(skill_name, skills_dir=skills_dir)
    # Also ensure evals/cases.jsonl parses cleanly if present.
    cases_path = pack.path / "evals" / "cases.jsonl"
    if cases_path.is_file():
        load_eval_cases(skill_name, skills_dir=skills_dir)

    results: list[EvalCaseResult] = []
    for ex in pack.examples:
        started = time.perf_counter()
        schema_errs = validate_json_schema(ex.output, pack.schema)
        check_errs = (
            check_skill_output(skill_name, ex.output, input_data=ex.input)
            if isinstance(ex.output, Mapping)
            else ["example output is not a JSON object"]
        )
        ms = max(1, round((time.perf_counter() - started) * 1000))
        results.append(
            EvalCaseResult(
                case_id=f"example:{ex.name}",
                schema_valid=len(schema_errs) == 0,
                checks_passed=len(check_errs) == 0,
                ms=ms,
                errors=tuple([*schema_errs, *check_errs]),
            )
        )

    latencies = [r.ms for r in results]
    return SkillEvalReport(
        skill=pack.name,
        version=pack.version,
        model=f"offline({pack.resolve_model()})",
        total=len(results),
        schema_valid_count=sum(1 for r in results if r.schema_valid),
        success_count=sum(1 for r in results if r.success),
        p50_ms=percentile(latencies, 50),
        p95_ms=percentile(latencies, 95),
        results=tuple(results),
    )


async def evaluate_skill(
    skill_name: str,
    *,
    skills_dir: Path | None = None,
    concurrency: int = 3,
    limit: int | None = None,
    model: str | None = None,
) -> SkillEvalReport:
    """Run live evaluation of `skill_name` across `evals/cases.jsonl`."""
    pack = load_skill(skill_name, skills_dir=skills_dir)
    cases = load_eval_cases(skill_name, skills_dir=skills_dir)
    if limit is not None and limit > 0:
        cases = cases[:limit]

    sem = asyncio.Semaphore(max(1, concurrency))
    used_model = model or pack.resolve_model()

    async def _run_one(case: Mapping[str, Any]) -> EvalCaseResult:
        case_id = str(case.get("id", "case"))
        async with sem:
            started = time.perf_counter()
            try:
                res = await run_skill(
                    skill_name,
                    case["input"],
                    model=model,
                    skills_dir=skills_dir,
                )
                check_errs = check_skill_output(
                    skill_name,
                    res.data,
                    checks=case.get("checks"),
                    input_data=case["input"],
                )
                return EvalCaseResult(
                    case_id=case_id,
                    schema_valid=True,
                    checks_passed=len(check_errs) == 0,
                    ms=res.ms,
                    errors=tuple(check_errs),
                )
            except SkillSchemaError as exc:
                elapsed_ms = round((time.perf_counter() - started) * 1000)
                return EvalCaseResult(
                    case_id=case_id,
                    schema_valid=False,
                    checks_passed=False,
                    ms=elapsed_ms,
                    errors=tuple(exc.errors),
                )
            except SkillError as exc:
                elapsed_ms = round((time.perf_counter() - started) * 1000)
                return EvalCaseResult(
                    case_id=case_id,
                    schema_valid=False,
                    checks_passed=False,
                    ms=elapsed_ms,
                    errors=(redact_secrets(str(exc)),),
                )

    results = await asyncio.gather(*(_run_one(c) for c in cases))
    latencies = [r.ms for r in results]
    return SkillEvalReport(
        skill=pack.name,
        version=pack.version,
        model=used_model,
        total=len(results),
        schema_valid_count=sum(1 for r in results if r.schema_valid),
        success_count=sum(1 for r in results if r.success),
        p50_ms=percentile(latencies, 50),
        p95_ms=percentile(latencies, 95),
        results=tuple(results),
    )


def format_report(report: SkillEvalReport) -> str:
    """Render a concise human-readable summary for terminal and PR reporting."""
    lines = [
        (
            f"=== {report.skill} v{report.version} ({report.model}) ===\n"
            f"  cases:        {report.total}\n"
            f"  schema-valid: {report.schema_valid_count}/{report.total} "
            f"({report.schema_valid_rate * 100:.1f}%)\n"
            f"  success:      {report.success_count}/{report.total} "
            f"({report.success_rate * 100:.1f}%)\n"
            f"  latency:      p50={report.p50_ms} ms ({report.p50_ms / 1000:.2f} s) · "
            f"p95={report.p95_ms} ms ({report.p95_ms / 1000:.2f} s)"
        )
    ]
    for r in report.results:
        mark = "✓" if r.success else ("~" if r.schema_valid else "✗")
        detail = f" — {'; '.join(r.errors[:2])}" if r.errors else ""
        lines.append(f"  {mark} {r.case_id:<28} {r.ms:>5} ms{detail}")
    return "\n".join(lines)


def _discover_evaluable_skills(skills_dir: Path | None = None) -> list[str]:
    base = skills_dir or SKILLS_DIR
    out: list[str] = []
    for name in list_skills(skills_dir=base):
        if (base / name / "schema.json").is_file() and (base / name / "evals" / "cases.jsonl").is_file():
            out.append(name)
    return out


async def _async_main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m app.skills.eval",
        description="Evaluate Wonderdive prompt skills for schema validity, checks, and p50/p95 latency.",
    )
    parser.add_argument(
        "skills",
        nargs="+",
        help="Skill name(s) to evaluate (e.g. 'storyboard', 'lesson-planner'), or 'all'.",
    )
    parser.add_argument(
        "--concurrency",
        type=int,
        default=3,
        help="Max concurrent Gemini requests per skill (default: 3).",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Evaluate only the first N cases per skill.",
    )
    parser.add_argument(
        "--model",
        type=str,
        default=None,
        help="Optional explicit Gemini model override.",
    )
    parser.add_argument(
        "--offline",
        action="store_true",
        help="Offline mode: validate each skill's few-shot examples and cases.jsonl without network calls.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="as_json",
        help="Print machine-readable JSON output.",
    )
    args = parser.parse_args(list(argv) if argv is not None else None)

    target_skills: list[str] = []
    for item in args.skills:
        if item == "all":
            target_skills.extend(_discover_evaluable_skills())
        else:
            target_skills.append(item)

    if not target_skills:
        print("No evaluable skills found.", file=sys.stderr)
        return 1

    reports: list[SkillEvalReport] = []
    for skill_name in target_skills:
        if args.offline:
            rep = await evaluate_skill_offline(skill_name)
        else:
            rep = await evaluate_skill(
                skill_name,
                concurrency=args.concurrency,
                limit=args.limit,
                model=args.model,
            )
        reports.append(rep)
        if not args.as_json:
            print(format_report(rep))
            print()

    if args.as_json:
        print(json.dumps([r.to_dict() for r in reports], indent=2))

    # Exit non-zero if any skill had 0 cases or < 90% schema validity in live mode (or < 100% in offline mode).
    threshold = 1.0 if args.offline else 0.9
    if any(r.total == 0 or r.schema_valid_rate < threshold for r in reports):
        return 1
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    return asyncio.run(_async_main(argv))


if __name__ == "__main__":
    raise SystemExit(main())
