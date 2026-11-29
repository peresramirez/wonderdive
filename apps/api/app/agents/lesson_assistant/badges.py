"""Scene badge table (`D1`, `D2`, ...) and strict membership resolver for lesson parts."""
from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass

from app.models.lessons import Lesson, Scene, ScenePart

MAX_BADGE_INPUT_CHARS = 64
MAX_TARGET_INPUT_CHARS = 200

_SPOKEN_NUMBERS: dict[str, int] = {
    "one": 1,
    "first": 1,
    "1st": 1,
    "two": 2,
    "to": 2,
    "too": 2,
    "second": 2,
    "2nd": 2,
    "three": 3,
    "third": 3,
    "3rd": 3,
    "four": 4,
    "fourth": 4,
    "4th": 4,
    "five": 5,
    "fifth": 5,
    "5th": 5,
    "six": 6,
    "sixth": 6,
    "6th": 6,
    "seven": 7,
    "seventh": 7,
    "7th": 7,
    "eight": 8,
    "eighth": 8,
    "8th": 8,
    "nine": 9,
    "ninth": 9,
    "9th": 9,
    "ten": 10,
    "tenth": 10,
    "10th": 10,
    "eleven": 11,
    "eleventh": 11,
    "twelve": 12,
    "twelfth": 12,
}
_LEADING_FILLERS: frozenset[str] = frozenset({"badge", "part", "door"})
_TRAILING_FILLERS: frozenset[str] = frozenset({"one", "part", "badge", "door"})
_BADGE_SEP_TRANSLATION = str.maketrans({"-": " ", "_": " ", "#": " "})


@dataclass(frozen=True)
class BadgeEntry:
    """One stable `D1..Dn` badge mapped to a verified `ScenePart` on the active scene."""

    label: str
    part_key: str
    name: str
    note: str
    scene_idx: int
    has_explainer: bool
    is_dive_door: bool

    def to_dict(self) -> dict[str, object]:
        return {
            "label": self.label,
            "part_key": self.part_key,
            "name": self.name,
            "note": self.note[:180],
            "has_explainer": self.has_explainer,
            "is_dive_door": self.is_dive_door,
        }


def canonical_part_token(raw: str) -> str:
    """Case-fold and normalize separators (`-`, `_`, whitespace) for exact membership checks."""
    return " ".join(raw.replace("-", " ").replace("_", " ").casefold().split())


def scene_for_index(lesson: Lesson, scene_idx: int) -> Scene | None:
    """Return the scene with `idx == scene_idx`, or clamp safely to `lesson.scenes`."""
    for sc in lesson.scenes:
        if sc.idx == scene_idx:
            return sc
    if lesson.scenes:
        clamped = max(0, min(scene_idx, len(lesson.scenes) - 1))
        return lesson.scenes[clamped]
    return None


def all_lesson_parts(lesson: Lesson) -> list[ScenePart]:
    """Return every `ScenePart` across the lesson (preferring `scene.parts` with `lesson.parts` fallback)."""
    from_scenes = [part for sc in lesson.scenes for part in sc.parts]
    if from_scenes:
        return from_scenes
    return list(lesson.parts)


def find_lesson_part(
    lesson: Lesson,
    candidate_key: str | None,
    *,
    preferred_scene_idx: int = 0,
) -> ScenePart | None:
    """Resolve `candidate_key` strictly by membership against the lesson's `ScenePart` entries."""
    if not candidate_key:
        return None
    candidate = candidate_key.strip()
    if not candidate or len(candidate) > MAX_TARGET_INPUT_CHARS:
        return None

    parts = all_lesson_parts(lesson)
    if not parts:
        return None

    ordered = [
        *(p for p in parts if p.scene_idx == preferred_scene_idx),
        *(p for p in parts if p.scene_idx != preferred_scene_idx),
    ]

    for part in ordered:
        if candidate in (part.part_key, part.name):
            return part

    cand_cf = candidate.casefold()
    for part in ordered:
        if cand_cf in (part.part_key.casefold(), part.name.casefold()):
            return part

    cand_tok = canonical_part_token(candidate)
    if cand_tok:
        for part in ordered:
            if cand_tok in (canonical_part_token(part.part_key), canonical_part_token(part.name)):
                return part

    return None


def _parse_badge_code(raw_label: str) -> int | None:
    """Linear-time strict badge-code parser (`D2`, `d-2`, `d 2`, `#2`, `2`) without regex backtracking."""
    if not raw_label or len(raw_label) > MAX_BADGE_INPUT_CHARS:
        return None
    normalized = raw_label.strip().lower().translate(_BADGE_SEP_TRANSLATION)
    tokens = normalized.split()
    if not tokens or len(tokens) > 2:
        return None
    if len(tokens) == 1:
        tok = tokens[0]
        if tok.startswith("d") and len(tok) in (2, 3) and tok[1:].isascii() and tok[1:].isdigit():
            num = int(tok[1:])
            return num if num > 0 else None
        if len(tok) in (1, 2) and tok.isascii() and tok.isdigit():
            num = int(tok)
            return num if num > 0 else None
        return None
    if tokens[0] == "d" and len(tokens[1]) in (1, 2) and tokens[1].isascii() and tokens[1].isdigit():
        num = int(tokens[1])
        return num if num > 0 else None
    return None


def parse_badge_index(raw_label: str) -> int | None:
    """Parse a badge reference (`D2`, `d 2`, `D two`, `the second one`, `2`) in O(n) time."""
    if not raw_label or len(raw_label) > MAX_BADGE_INPUT_CHARS:
        return None

    direct = _parse_badge_code(raw_label)
    if direct is not None:
        return direct

    normalized = raw_label.strip().lower().translate(_BADGE_SEP_TRANSLATION)
    tokens = normalized.split()
    if not tokens or len(tokens) > 5:
        return None

    idx = 0
    if tokens[idx] == "the":
        idx += 1
    if idx < len(tokens) and tokens[idx] in _LEADING_FILLERS:
        idx += 1
    if idx < len(tokens) and tokens[idx] == "d":
        idx += 1

    rest = tokens[idx:]
    if len(rest) == 2 and rest[1] in _TRAILING_FILLERS:
        rest = rest[:1]
    if len(rest) != 1:
        return None

    word = rest[0]
    if len(word) in (1, 2) and word.isascii() and word.isdigit():
        num = int(word)
        return num if num > 0 else None
    return _SPOKEN_NUMBERS.get(word)


def build_scene_badge_table(
    lesson: Lesson,
    scene_idx: int,
    *,
    badges_override: Mapping[str, str] | None = None,
) -> list[BadgeEntry]:
    """Build stable `D1, D2, ...` badge table for `scene_idx`.

    If `badges_override` is supplied by the client (e.g. `{ "D1": "heart", "D2": "aorta" }`),
    every entry is strictly verified against the lesson's real `ScenePart` list so untrusted
    client badges can never inject unknown parts.
    """
    scene = scene_for_index(lesson, scene_idx)
    if scene is None:
        return []

    dive_tok = canonical_part_token(scene.dive_into) if scene.dive_into else ""
    entries: list[BadgeEntry] = []

    if badges_override:
        seen_labels: set[str] = set()
        for raw_label, raw_pk in list(badges_override.items())[:32]:
            num = _parse_badge_code(str(raw_label))
            if num is None or num <= 0:
                continue
            norm_label = f"D{num}"
            if norm_label in seen_labels:
                continue
            part = find_lesson_part(lesson, str(raw_pk), preferred_scene_idx=scene.idx)
            if part is None:
                continue
            seen_labels.add(norm_label)
            entries.append(
                BadgeEntry(
                    label=norm_label,
                    part_key=part.part_key,
                    name=part.name,
                    note=part.note,
                    scene_idx=part.scene_idx,
                    has_explainer=bool(part.has_explainer),
                    is_dive_door=bool(dive_tok and canonical_part_token(part.part_key) == dive_tok),
                )
            )
        if entries:
            entries.sort(key=lambda e: int(e.label[1:]))
            return entries

    scene_parts = list(scene.parts) if scene.parts else [p for p in lesson.parts if p.scene_idx == scene.idx]
    for idx, part in enumerate(scene_parts, start=1):
        entries.append(
            BadgeEntry(
                label=f"D{idx}",
                part_key=part.part_key,
                name=part.name,
                note=part.note,
                scene_idx=part.scene_idx,
                has_explainer=bool(part.has_explainer),
                is_dive_door=bool(dive_tok and canonical_part_token(part.part_key) == dive_tok),
            )
        )
    return entries


def _split_badge_prefix(cleaned: str) -> int | None:
    """Extract leading `D<n>` from combo labels like `D2 · Tricuspid valve` or `D2: Tricuspid valve` in O(n)."""
    for sep in ("·", ":", "-"):
        if sep in cleaned:
            prefix, rest = cleaned.split(sep, 1)
            if rest.strip():
                num = _parse_badge_code(prefix)
                if num is not None and prefix.strip().lower().startswith("d"):
                    return num
    return None


def resolve_part_or_badge(
    lesson: Lesson,
    raw_target: str | None,
    *,
    scene_idx: int,
    badges_override: Mapping[str, str] | None = None,
) -> tuple[ScenePart | None, str | None]:
    """Resolve `raw_target` against the scene badge table first, then lesson parts.

    Returns `(ScenePart, badge_label)` on exact verified membership, or `(None, None)` when unknown.
    """
    if not raw_target:
        return None, None

    cleaned = raw_target.strip()
    if not cleaned or len(cleaned) > MAX_TARGET_INPUT_CHARS:
        return None, None

    badge_table = build_scene_badge_table(lesson, scene_idx, badges_override=badges_override)
    by_label = {entry.label.upper(): entry for entry in badge_table}
    by_part_key = {canonical_part_token(entry.part_key): entry for entry in badge_table}

    # 1. Explicit badge number / spoken badge (e.g. "D2", "D two", "the second one")
    badge_num = parse_badge_index(cleaned)
    if badge_num is not None:
        entry = by_label.get(f"D{badge_num}")
        if entry is None:
            return None, None
        part = find_lesson_part(lesson, entry.part_key, preferred_scene_idx=scene_idx)
        return part, entry.label if part is not None else None

    # 2. Label + name combo like "D2 · Tricuspid valve" or "D2: Tricuspid valve"
    combo_num = _split_badge_prefix(cleaned)
    if combo_num is not None:
        entry = by_label.get(f"D{combo_num}")
        if entry is not None:
            part = find_lesson_part(lesson, entry.part_key, preferred_scene_idx=scene_idx)
            return part, entry.label if part is not None else None
        return None, None

    # 3. Verified lesson part key or display name
    part = find_lesson_part(lesson, cleaned, preferred_scene_idx=scene_idx)
    if part is None:
        return None, None

    matching_badge = by_part_key.get(canonical_part_token(part.part_key))
    return part, (matching_badge.label if matching_badge is not None else None)
