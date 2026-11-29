"""Deterministic zero-model fast path before the Google ADK `Runner`.

Reuses (by importing, not moving) the deterministic navigation, badge-table, and prepared-part
helpers from `app.routers.ask` alongside `app.agents.lesson_assistant.badges` so unambiguous
playback/navigation commands (`pause`, `continue`, `next`, `back`, `replay`, `open D4`,
`dive into D5` / part names) and prepared part lookups (`what is <part>`, `what does <part> do`,
`explain D4`) answer in < 5 ms CPU time without calling Gemini.

Open questions, chit-chat, and `create-dive-in` / uncovered bonus-level topics return `None`
here and proceed to the ADK `Runner`.
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
import re
from typing import Any, cast

from app.agents.lesson_assistant.badges import (
    BadgeEntry,
    all_lesson_parts,
    build_scene_badge_table,
    canonical_part_token,
    find_lesson_part,
    resolve_part_or_badge,
    scene_for_index,
)
from app.agents.lesson_assistant.normalize import has_explicit_dive_intent, normalize_transcript
from app.agents.lesson_assistant.schemas import (
    MAX_QUESTION_CHARS,
    AgentNavigateAction,
    AgentTurnRequest,
    AgentTurnResponse,
)
from app.core.config import Settings
from app.models.lessons import Lesson, ScenePart
from app.routers.ask import (
    SELECT_PART_DEFAULT_TEXT,
    _BADGE_INLINE_RE,
    _DEICTIC_PART_RE,
    _extract_badge_label_from_text,
    _fold_phrase,
    _format_prepared_part_answer,
    _guess_part_from_question,
    _is_prepared_part_lookup,
    _match_explicit_nav_command,
    _normalize_badge_label,
    _relevant_lesson_sources,
)

_FAST_NAV_REPLIES: dict[AgentNavigateAction, str] = {
    "continue": "Continuing the lesson.",
    "back": "Going back to the previous chapter.",
    "dive": "Sure, let me show you around!",
    "replay": "Replaying this chapter for you.",
    "next": "Moving to the next chapter.",
    "open": "Opening that part for you.",
    "pause": "Paused. Let me know what you'd like to explore.",
}

_CREATE_DIVE_PREFIX_RE = re.compile(
    r"^\s*(?:(?:please|ok(?:ay)?|hey|can\s+(?:you|we)|could\s+(?:you|we)|let'?s)\s+)*"
    r"(?:create|draw|build|make|generate|render)\b",
    re.IGNORECASE,
)

_SPOKEN_LEADING_FILLERS: tuple[str, ...] = (
    "okay got it ",
    "ok got it ",
    "got it ",
    "alright ",
    "all right ",
    "hold on ",
    "wait a second ",
    "wait ",
    "please ",
    "okay ",
    "ok ",
    "hey ",
    "can you ",
    "could you ",
    "can we ",
    "could we ",
    "would you ",
    "let's ",
    "lets ",
)

_SPOKEN_TRAILING_FILLERS: tuple[str, ...] = (
    " from the beginning",
    " from the start",
    " for a second",
    " for a moment",
    " right now",
    " for me",
    " please",
    " now",
)

_EXACT_PAUSE_WORDS: frozenset[str] = frozenset(
    {"stop", "stop the video", "wait a second", "wait a moment"}
)


def _strip_punctuation_edges(raw: str) -> str:
    cleaned = " ".join(raw.replace(",", " ").split())[:200]
    return cleaned.strip(".!?;: ")


def _normalize_spoken_nav_candidate(question: str) -> str:
    """Normalize conversational wrappers around explicit voice navigation commands in O(n) time."""
    text = _strip_punctuation_edges(question)
    if not text:
        return ""

    for _ in range(4):
        lower = text.lower()
        changed = False
        for prefix in _SPOKEN_LEADING_FILLERS:
            if lower.startswith(prefix) and len(text) > len(prefix):
                # Keep standalone "hold on" / "wait a second" intact so pause still matches.
                remainder = text[len(prefix) :].lstrip()
                if remainder:
                    text = remainder
                    changed = True
                    break
        if not changed:
            break

    for _ in range(2):
        lower = text.lower()
        changed = False
        for suffix in _SPOKEN_TRAILING_FILLERS:
            if lower.endswith(suffix) and len(text) > len(suffix):
                remainder = text[: -len(suffix)].rstrip()
                if remainder:
                    text = remainder
                    changed = True
                    break
        if not changed:
            break

    lower = text.lower()
    if lower in _EXACT_PAUSE_WORDS:
        return "pause"
    if lower in ("keep playing the video", "keep watching the video", "resume the video"):
        return "keep playing"
    if lower in ("dive in deeper", "zoom in deeper", "zoom in closer", "dive deeper in"):
        return "dive in"
    if lower.startswith("enter ") and not lower.startswith(("enter in", "enter deeper")):
        return f"dive into {text[len('enter ') :].strip()}"
    if lower.startswith("take me inside "):
        return f"dive into {text[len('take me inside ') :].strip()}"
    if lower.startswith("take me into "):
        return f"dive into {text[len('take me into ') :].strip()}"
    if lower.startswith("show me the card for "):
        return f"open {text[len('show me the card for ') :].strip()}"
    if lower.startswith("open the card for "):
        return f"open {text[len('open the card for ') :].strip()}"
    if lower in (
        "skip ahead to the next scene",
        "skip ahead to the next chapter",
        "move to the next chapter",
        "move to the next scene",
        "go to the next part of the lesson",
    ):
        return "next chapter"
    return text


def match_fast_nav_command(question: str) -> tuple[AgentNavigateAction, str] | None:
    """Match unambiguous playback/navigation commands via `routers/ask._match_explicit_nav_command`.

    STT mishearings (e.g. 'type in', 'die in', 'tie in') and multilingual forms intentionally bypass
    the fast path so the model can reason over context and clarify when unsure.
    """
    if _CREATE_DIVE_PREFIX_RE.match(question):
        return None

    direct = _match_explicit_nav_command(question)
    if direct is not None:
        return cast(AgentNavigateAction, direct[0]), direct[1]

    normalized = _normalize_spoken_nav_candidate(question)
    if normalized and normalized != question:
        fallback = _match_explicit_nav_command(normalized)
        if fallback is not None:
            return cast(AgentNavigateAction, fallback[0]), fallback[1]
    return None


def _clean_nav_target_candidate(raw_target: str) -> str:
    cleaned = raw_target.strip()
    lower = cleaned.lower()
    for prefix in ("the card for ", "card for ", "the "):
        if lower.startswith(prefix):
            cleaned = cleaned[len(prefix) :].strip()
            lower = cleaned.lower()
    if lower.endswith(" card"):
        cleaned = cleaned[:-5].strip()
    return cleaned


def _resolve_verified_target(
    lesson: Lesson,
    *,
    scene_idx: int,
    raw_target: str,
    question: str,
    badge_table: Sequence[BadgeEntry],
    badges_override: Mapping[str, str] | None,
) -> tuple[ScenePart | None, str | None]:
    """Strictly verify a navigation target against the active scene's `D1..Dn` badges and lesson parts."""
    by_label = {entry.label.upper(): entry for entry in badge_table}
    by_part_tok = {canonical_part_token(entry.part_key): entry.label for entry in badge_table}

    cleaned_target = _clean_nav_target_candidate(raw_target)
    for candidate in (raw_target, cleaned_target):
        if not candidate:
            continue
        part, label = resolve_part_or_badge(
            lesson,
            candidate,
            scene_idx=scene_idx,
            badges_override=badges_override,
        )
        if part is not None:
            return part, label

        norm_badge = _normalize_badge_label(candidate)
        if norm_badge:
            entry = by_label.get(norm_badge.upper())
            if entry is not None:
                found = find_lesson_part(lesson, entry.part_key, preferred_scene_idx=scene_idx)
                if found is not None:
                    return found, entry.label
            return None, None

    inline_badge = _extract_badge_label_from_text(question)
    if inline_badge:
        entry = by_label.get(inline_badge.upper())
        if entry is not None:
            found = find_lesson_part(lesson, entry.part_key, preferred_scene_idx=scene_idx)
            if found is not None:
                return found, entry.label
        return None, None

    guessed = _guess_part_from_question(lesson, question, preferred_scene_idx=scene_idx)
    if guessed is not None:
        return guessed, by_part_tok.get(canonical_part_token(guessed.part_key))

    return None, None


def _match_short_part_in_question(
    lesson: Lesson,
    question: str,
    *,
    preferred_scene_idx: int,
) -> ScenePart | None:
    """Match short verified part names (3 chars like `ATP`, `DNA`, `eye`) missed by 4-char `_guess_part_from_question`."""
    folded_q = _fold_phrase(question)
    if not folded_q:
        return None
    padded = f" {folded_q} "
    parts = all_lesson_parts(lesson)
    ordered = [
        *(p for p in parts if p.scene_idx == preferred_scene_idx),
        *(p for p in parts if p.scene_idx != preferred_scene_idx),
    ]
    for part in ordered:
        for raw_name in (part.name, part.part_key):
            tok = _fold_phrase(raw_name)
            if len(tok) == 3 and f" {tok} " in padded:
                return part
    return None


def try_fast_turn(
    lesson: Lesson,
    body: AgentTurnRequest,
    *,
    settings: Settings,
    session_id: str,
) -> tuple[AgentTurnResponse, dict[str, Any]] | None:
    """Attempt to answer `body` deterministically in < 5 ms with zero Gemini calls.

    Returns `(AgentTurnResponse, trace)` when handled on the fast path, or `None` when the turn
    requires the Google ADK `Runner` (open questions, chit-chat, or `create_dive_in`).
    """
    if body.confirmation is not None or not body.question:
        return None

    question = body.question.strip()[:MAX_QUESTION_CHARS]
    if not question:
        return None

    stt_norm = normalize_transcript(question)
    # STT mishearings ('type in', 'die in', 'tie in', 'dying', 'diving', ...) and ES/DE forms always go to the model.
    if stt_norm.changed:
        return None

    badge_table = build_scene_badge_table(
        lesson,
        body.scene_idx,
        badges_override=body.badges,
    )
    by_label = {entry.label.upper(): entry for entry in badge_table}
    by_part_tok = {canonical_part_token(entry.part_key): entry.label for entry in badge_table}
    selected_part = find_lesson_part(
        lesson,
        body.part_key,
        preferred_scene_idx=body.scene_idx,
    )

    # ── 1. Explicit playback & badge/part navigation fast path ─────────────────────────────────────────────
    nav_match = match_fast_nav_command(question)
    if nav_match is not None:
        nav_action, raw_target = nav_match

        if nav_action in ("continue", "back", "next", "replay", "pause"):
            return (
                AgentTurnResponse(
                    kind="navigate",
                    text=_FAST_NAV_REPLIES[nav_action],
                    action=nav_action,
                    part_key=None,
                    target_label=None,
                    offer_explainer=False,
                    sources=[],
                    session_id=session_id,
                ),
                {
                    "path": "fast",
                    "route": "fast",
                    "fast_reason": f"nav:{nav_action}",
                    "tool_calls": [],
                    "model_calls": [],
                },
            )

        if nav_action == "open":
            resolved_part, resolved_badge = _resolve_verified_target(
                lesson,
                scene_idx=body.scene_idx,
                raw_target=raw_target,
                question=stt_norm.normalized,
                badge_table=badge_table,
                badges_override=body.badges,
            )
            if resolved_part is None:
                return None
            label_prefix = f"{resolved_badge} · " if resolved_badge else ""
            return (
                AgentTurnResponse(
                    kind="navigate",
                    text=f"Opening {label_prefix}{resolved_part.name}.",
                    part_key=resolved_part.part_key,
                    action="open",
                    target_label=resolved_badge,
                    offer_explainer=False,
                    sources=[],
                    session_id=session_id,
                ),
                {
                    "path": "fast",
                    "route": "fast",
                    "fast_reason": "nav:open",
                    "tool_calls": [],
                    "model_calls": [],
                },
            )

        if nav_action == "dive":
            if raw_target.strip().lower() in ("deeper", "closer", "further", "in", "inside"):
                raw_target = ""
            # Bare "dive in" / "dive in deeper" is ambiguous -> model reasons or asks a clarifying question.
            if not raw_target:
                return None

            resolved_part, resolved_badge = _resolve_verified_target(
                lesson,
                scene_idx=body.scene_idx,
                raw_target=raw_target,
                question=stt_norm.normalized,
                badge_table=badge_table,
                badges_override=body.badges,
            )
            if resolved_part is None:
                # Unknown badge or uncovered topic (e.g. "dive into lava tubes") -> ADK model (`create_dive_in`).
                return None

            part_scene = scene_for_index(lesson, resolved_part.scene_idx)
            is_dive_door = bool(
                part_scene
                and part_scene.dive_into
                and canonical_part_token(part_scene.dive_into)
                == canonical_part_token(resolved_part.part_key)
            )
            has_prepared_dive = bool(resolved_part.has_explainer or is_dive_door)
            if not has_prepared_dive:
                # Target exists on the plate but has no prepared dive yet -> let ADK model route (`create_dive_in`).
                return None

            label_prefix = f"{resolved_badge} · " if resolved_badge else ""
            reply_text = f"Sure, diving into {label_prefix}{resolved_part.name}!"
            return (
                AgentTurnResponse(
                    kind="navigate",
                    text=reply_text,
                    part_key=resolved_part.part_key,
                    action="dive",
                    target_label=resolved_badge,
                    offer_explainer=False,
                    sources=[],
                    session_id=session_id,
                ),
                {
                    "path": "fast",
                    "route": "fast",
                    "fast_reason": "nav:dive",
                    "tool_calls": [],
                    "model_calls": [],
                },
            )

    # If STT normalization or explicit create/deeper phrasing didn't match a prepared door, let the model route it.
    if stt_norm.changed or has_explicit_dive_intent(question):
        return None

    # Non-English lessons or non-ASCII questions go to ADK so replies match the learner's language.
    if lesson.language.lower() != "en" or not question.isascii():
        return None

    # ── 2. Prepared part lookup fast path (`what is <part>`, `what does <part> do`, `explain D4`, ...) ─────
    inline_badge = _extract_badge_label_from_text(question) or _normalize_badge_label(question)
    candidate_part: ScenePart | None = None
    resolved_label: str | None = None
    lookup_question = question

    if inline_badge is not None:
        badge_entry = by_label.get(inline_badge.upper())
        if badge_entry is None:
            return None
        candidate_part = find_lesson_part(
            lesson,
            badge_entry.part_key,
            preferred_scene_idx=body.scene_idx,
        )
        if candidate_part is None:
            return None
        resolved_label = badge_entry.label
        # Substitute the spoken/typed badge span (e.g. `D4`, `the second one`) with the part name
        # so `routers/ask._is_prepared_part_lookup` matches `Explain D4.` -> `Explain Tricuspid valve.`.
        lookup_question = _BADGE_INLINE_RE.sub(candidate_part.name, question, count=1)
        if lookup_question == question:
            lookup_question = candidate_part.name
    else:
        guessed_from_q = _guess_part_from_question(
            lesson,
            question,
            preferred_scene_idx=body.scene_idx,
        ) or _match_short_part_in_question(
            lesson,
            question,
            preferred_scene_idx=body.scene_idx,
        )
        candidate_part = guessed_from_q or selected_part
        if candidate_part is not None:
            resolved_label = by_part_tok.get(canonical_part_token(candidate_part.part_key))

    if candidate_part is not None and _is_prepared_part_lookup(lookup_question, candidate_part):
        part_sources = _relevant_lesson_sources(
            lesson,
            scene_idx=candidate_part.scene_idx,
            part_key=candidate_part.part_key,
        )[:2]
        short_text, deeper_text = _format_prepared_part_answer(
            lesson,
            candidate_part,
            part_sources,
        )
        part_scene = scene_for_index(lesson, candidate_part.scene_idx)
        is_dive_door = bool(
            part_scene
            and part_scene.dive_into
            and canonical_part_token(part_scene.dive_into)
            == canonical_part_token(candidate_part.part_key)
        )
        offer_explainer = bool(
            settings.FLAG_PART_EXPLAINER and (candidate_part.has_explainer or is_dive_door)
        )
        raw_note_audio = candidate_part.note_audio_url
        direct_audio = (
            raw_note_audio
            if isinstance(raw_note_audio, str)
            and raw_note_audio.startswith(("http://", "https://"))
            else None
        )
        return (
            AgentTurnResponse(
                kind="answer",
                text=short_text,
                deeper_text=deeper_text or None,
                audio_url=direct_audio,
                part_key=candidate_part.part_key,
                target_label=resolved_label,
                offer_explainer=offer_explainer,
                sources=part_sources,
                session_id=session_id,
            ),
            {
                "path": "fast",
                "fast_reason": "prepared_part",
                "raw_note_audio_url": raw_note_audio,
                "tool_calls": [],
                "model_calls": [],
            },
        )

    # ── 3. Ambiguous deictic question with no selected/named part (`What does this part do?`) ──────────────
    if (
        selected_part is None
        and candidate_part is None
        and inline_badge is None
        and _DEICTIC_PART_RE.search(question)
    ):
        return (
            AgentTurnResponse(
                kind="select_part",
                text=SELECT_PART_DEFAULT_TEXT,
                offer_explainer=False,
                sources=[],
                session_id=session_id,
            ),
            {
                "path": "fast",
                "fast_reason": "select_part",
                "tool_calls": [],
                "model_calls": [],
            },
        )

    return None
