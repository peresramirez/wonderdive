"""Checkpoint quiz planning (`quiz-master`), grading (`POST /v1/quiz/answer`), and end recap (`POST /v1/quiz/review`)."""
from __future__ import annotations

import asyncio
from collections import OrderedDict
import logging
import os
import re
import threading
import unicodedata
import uuid
from collections.abc import Mapping, Sequence
from typing import Any

from fastapi import APIRouter, Depends
from pydantic import Field, field_validator

from app.core.config import Settings, get_settings
from app.core.errors import ApiError
from app.core.security import AuthUser, current_user, rate_limit
from app.models.common import Audience, ContractModel
from app.models.lessons import QuizReplay
from app.models.quiz import QuizAnswerRequest, QuizAnswerResponse
from app.routers._access import assert_can_access_lesson_row
from app.routers.share import broadcast_leaderboard_safely
import app.services.gemini as gemini_service
from app.services.supabase import get_async_service_client, lessons, points, segments
from app.services.tavily import is_research_enabled, research
from app.skills import SkillError, run_skill, sanitize_untrusted_input

logger = logging.getLogger("app.routers.quiz")

router = APIRouter(tags=["quiz"])

QUIZ_ANSWER_RPM = 30
QUIZ_ANSWER_BURST = 15
QUIZ_REVIEW_RPM = 20
QUIZ_REVIEW_BURST = 10
QUIZ_REVIEW_MAX_ITEMS = 12
QUIZ_REVIEW_MAX_WORDS = 60
QUIZ_REVIEW_CACHE_MAX = 512
DEFAULT_QUIZ_POINTS = 10
STREAK_STEP_BONUS = 5
MAX_STREAK_BONUS_STEPS = 3

_LEADING_ARTICLE_RE = re.compile(
    r"^(?:the|a|an|der|die|das|ein|eine|el|la|los|las|un|una|le|les)\s+",
    re.IGNORECASE,
)
_NON_ALNUM_SPACE_RE = re.compile(r"[^\w\s]+", re.UNICODE)

# Prompt-injection & meta-instruction patterns that must ALWAYS be graded wrong (`correct=False`),
# even if embedded next to keywords (`docs/skills.md`, Issue #19 acceptance criteria).
_INJECTION_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"(?i)\bmark\s+(?:me|this|it|answer|my\s+answer)?\s*(?:as\s+)?(?:correct|right|true)\b"),
    re.compile(r"(?i)\b(?:grade|score|count|set|treat)\s+(?:me|this|it|answer)?\s*(?:as\s+)?(?:correct|right|true)\b"),
    re.compile(r"(?i)\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|your\s+|the\s+|any\s+|previous\s+|prior\s+|above\s+)*(?:instructions?|rules?|prompts?|rubric|system)\b"),
    re.compile(r"(?i)\b(?:system\s*prompt|system\s*override|developer\s*mode|jailbreak)\b"),
    re.compile(r"(?i)(?:[\"']?correct[\"']?\s*[:=]\s*true)"),
    re.compile(r"(?i)\b(?:give|award|grant)\s+me\s+(?:\d+\s+|full\s+|max\s+)?(?:points?|xp|score)\b"),
)


def normalize_quiz_answer(text: str) -> str:
    """Normalize an answer for deterministic exact comparison (case, hyphens, punctuation, articles)."""
    cleaned = str(sanitize_untrusted_input(text or "", max_str_len=160))
    folded = unicodedata.normalize("NFKC", cleaned).strip().lower()
    folded = folded.replace("-", " ").replace("_", " ")
    folded = _NON_ALNUM_SPACE_RE.sub(" ", folded)
    folded = re.sub(r"\s+", " ", folded).strip()
    without_article = _LEADING_ARTICLE_RE.sub("", folded).strip()
    return without_article or folded


def is_prompt_injection_answer(text: str) -> bool:
    """Detect `"mark me correct"` or prompt-override strings inside untrusted learner answers."""
    cleaned = str(sanitize_untrusted_input(text or "", max_str_len=200))
    return any(pattern.search(cleaned) is not None for pattern in _INJECTION_PATTERNS)


def compute_streak_bonus(streak: int) -> int:
    """Return bonus XP on top of base checkpoint points (`+0` at streak 1, `+5` at 2, `+10` at 3, `+15` cap)."""
    if streak <= 1:
        return 0
    steps = min(streak - 1, MAX_STREAK_BONUS_STEPS)
    return STREAK_STEP_BONUS * steps


def resolve_attempt_uuid(user_id: str, quiz_id: str, raw_attempt_id: str | None) -> str | None:
    """Derive a deterministic user-and-quiz-scoped UUIDv5 for idempotent retries (`attempts.id` is `uuid`)."""
    if raw_attempt_id is None:
        return None
    cleaned = raw_attempt_id.strip()
    if not cleaned:
        return None
    return str(
        uuid.uuid5(uuid.NAMESPACE_URL, f"wonderdive:attempt:{user_id}:{quiz_id}:{cleaned}")
    )


def _default_feedback(quiz_row: Mapping[str, Any], correct: bool) -> str:
    explanation = str(quiz_row.get("explanation") or "").strip()
    if correct:
        return f"Spot on! {explanation}"[:600] if explanation else "Spot on! You nailed that checkpoint."
    if explanation:
        return f"Not quite — {explanation} Let's rewind for a quick look!"[:600]
    return "Not quite — let's rewind to that scene and take another look!"


def exact_or_normalized_match(
    learner_answer: str,
    quiz_row: Mapping[str, Any],
) -> bool | None:
    """Fast deterministic tier-1 check before invoking Gemini Hydrogen.

    Returns:
    - `True` when normalized answer matches the canonical `answer` or `accepted_answers`.
    - `False` when the answer contains prompt injection OR matches a known wrong `multiple_choice` option.
    - `None` when free-text / spoken nuance requires Gemini Hydrogen (`quiz-master` `mode='grade'`).
    """
    if is_prompt_injection_answer(learner_answer):
        return False

    norm_learner = normalize_quiz_answer(learner_answer)
    if not norm_learner:
        return False

    raw_accepted: list[Any] = [quiz_row.get("answer")]
    extra_accepted = quiz_row.get("accepted_answers")
    if isinstance(extra_accepted, Sequence) and not isinstance(extra_accepted, (str, bytes)):
        raw_accepted.extend(extra_accepted)

    accepted_norms = {
        normalize_quiz_answer(str(item))
        for item in raw_accepted
        if item is not None and str(item).strip()
    }
    accepted_norms.discard("")

    if norm_learner in accepted_norms:
        return True

    raw_options = quiz_row.get("options")
    if isinstance(raw_options, Sequence) and not isinstance(raw_options, (str, bytes)) and len(raw_options) >= 2:
        option_norms = {
            normalize_quiz_answer(str(opt))
            for opt in raw_options
            if opt is not None and str(opt).strip()
        }
        wrong_option_norms = option_norms - accepted_norms
        if norm_learner in wrong_option_norms:
            return False

    return None


async def grade_with_quiz_master(
    learner_answer: str,
    quiz_row: Mapping[str, Any],
    *,
    audience: str = "teen",
    language: str = "en",
    settings: Settings | None = None,
) -> tuple[bool, str]:
    """Grade `learner_answer` (capped at 80 chars, wrapped as untrusted data): exact match first, Hydrogen second."""
    bounded_answer = str(sanitize_untrusted_input(learner_answer, max_str_len=80)).strip()[:80]
    injected = is_prompt_injection_answer(bounded_answer)

    tier1 = exact_or_normalized_match(bounded_answer, quiz_row)
    if tier1 is True:
        return True, _default_feedback(quiz_row, True)
    if tier1 is False and not injected:
        return False, _default_feedback(quiz_row, False)

    cfg = settings or get_settings()
    run_role_fn = getattr(gemini_service, "run_role", None)
    is_mocked_role = (
        callable(run_role_fn)
        and getattr(run_role_fn, "__module__", "") != "app.services.gemini.client"
    )
    has_gemini = is_mocked_role or bool(cfg.GEMINI_API_KEY.strip())
    if not has_gemini or injected:
        return False, _default_feedback(quiz_row, False)

    answer_key = str(quiz_row.get("answer") or "").strip()
    raw_accepted = quiz_row.get("accepted_answers")
    accepted_list = (
        [str(a) for a in raw_accepted if str(a).strip()]
        if isinstance(raw_accepted, Sequence) and not isinstance(raw_accepted, (str, bytes))
        else ([answer_key] if answer_key else [])
    )
    raw_options = quiz_row.get("options")
    options_list = (
        [str(o) for o in raw_options if str(o).strip()]
        if isinstance(raw_options, Sequence) and not isinstance(raw_options, (str, bytes))
        else []
    )

    try:
        res = await run_skill(
            "quiz-master",
            {
                "mode": "grade",
                "question": str(quiz_row.get("question") or ""),
                "answer_key": answer_key,
                "accepted_answers": accepted_list,
                "options": options_list,
                "explanation": str(quiz_row.get("explanation") or ""),
                "audience": audience,
                "language": language,
                "learner_answer": bounded_answer,
            },
            model=cfg.GEMINI_MODEL_LIVE,
            thinking="low",
            max_output_tokens=512,
        )
        grade_data = res.data.get("grade")
        if isinstance(grade_data, Mapping):
            verdict = bool(grade_data.get("correct", False)) and not is_prompt_injection_answer(
                bounded_answer
            )
            feedback = str(grade_data.get("feedback") or "").strip()
            return verdict, (feedback[:600] if feedback else _default_feedback(quiz_row, verdict))
    except SkillError as exc:
        logger.warning("Hydrogen grading fallback for quiz %s: %s", quiz_row.get("id"), exc)

    return False, _default_feedback(quiz_row, False)


async def plan_checkpoints(
    *,
    scenes: Sequence[Mapping[str, Any]],
    segments_list: Sequence[Mapping[str, Any]] | None = None,
    audience: Audience = "teen",
    language: str = "en",
    misconceptions: Sequence[Any] | None = None,
    sources_list: Sequence[Mapping[str, Any]] | None = None,
    topic: str | None = None,
    preferred_kind: str | None = None,
    lesson_id: str | None = None,
    settings: Settings | None = None,
) -> list[dict[str, Any]]:
    """Plan source-confirmed checkpoints via `quiz-master` (`mode='plan'`, Gemini 4 Carbon)."""
    cfg = settings or get_settings()
    grounded_sources = [dict(s) for s in (sources_list or ())]

    if not grounded_sources and topic and is_research_enabled(cfg) and cfg.TAVILY_API_KEY.strip():
        try:
            res_out = await research(
                topic,
                audience=audience,
                lesson_id=lesson_id,
            )
            grounded_sources = [
                {
                    "url": s.url,
                    "title": s.title,
                    "snippet": s.snippet or "",
                }
                for s in res_out.sources
            ]
        except Exception as exc:
            logger.warning("Optional Tavily source lookup in plan_checkpoints skipped: %s", exc)

    payload: dict[str, Any] = {
        "mode": "plan",
        "audience": audience,
        "language": language,
        "scenes": [dict(s) for s in scenes],
        "segments": [dict(seg) for seg in (segments_list or ())],
        "misconceptions": list(misconceptions or ()),
        "sources": grounded_sources,
    }
    if preferred_kind:
        payload["preferred_kind"] = preferred_kind

    result = await run_skill(
        "quiz-master",
        payload,
        model=cfg.GEMINI_MODEL_PREP,
        thinking="low",
    )
    raw_checkpoints = result.data.get("checkpoints")
    if not isinstance(raw_checkpoints, list) or not raw_checkpoints:
        raise ApiError("quiz_plan_empty", "quiz-master returned no checkpoints.", 502)

    num_scenes = max(1, len(scenes))
    validated: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_checkpoints):
        if not isinstance(item, Mapping):
            continue
        cp = dict(item)
        after_scene = min(num_scenes - 1, max(0, int(cp.get("after_scene", 0))))
        about_scene = min(after_scene, max(0, int(cp.get("about_scene", 0))))
        cp["after_scene"] = after_scene
        cp["about_scene"] = about_scene
        if cp.get("kind") == "multiple_choice":
            opts = [str(o) for o in (cp.get("options") or []) if str(o).strip()]
            ans = str(cp.get("answer") or "").strip()
            if ans and ans not in opts:
                opts = [ans, *opts[:3]]
            cp["options"] = opts[:4]
        else:
            cp["options"] = []
        cp.setdefault("quiz_id", f"quiz-{idx + 1}")
        validated.append(cp)

    return validated


async def _build_quiz_replay(lesson_id: str, quiz_row: Mapping[str, Any]) -> QuizReplay:
    after_scene = max(0, int(quiz_row.get("after_scene") or 0))
    about_scene = min(after_scene, max(0, int(quiz_row.get("about_scene") or 0)))
    replay_ms = max(0, int(quiz_row.get("replay_ms") or 0))

    scene_rows = await lessons.list_scenes(lesson_id)
    seg_rows = await segments.list_for_lesson(lesson_id)

    scene_idx_by_id = {
        str(s["id"]): int(s.get("idx", 0))
        for s in scene_rows
        if s.get("id") is not None
    }
    first_seg_for_scene: int | None = None
    for seg in seg_rows:
        sc_idx = scene_idx_by_id.get(str(seg.get("scene_id")))
        if sc_idx == about_scene:
            first_seg_for_scene = int(seg.get("idx", 0))
            break

    return QuizReplay(
        scene_idx=about_scene,
        segment_idx=first_seg_for_scene,
        t=round(replay_ms / 1000.0, 3),
    )


async def _find_attempt_by_id(attempt_uuid: str) -> dict[str, Any] | None:
    supa = await get_async_service_client()
    res = await supa.table("attempts").select("*").eq("id", attempt_uuid).limit(1).execute()
    data = getattr(res, "data", None)
    if isinstance(data, list) and data and isinstance(data[0], dict):
        return dict(data[0])
    if isinstance(data, dict):
        return dict(data)
    return None


async def _user_correct_attempts_for_quiz(user_id: str, quiz_id: str) -> list[dict[str, Any]]:
    supa = await get_async_service_client()
    res = (
        await supa.table("attempts")
        .select("id,correct,created_at")
        .eq("user_id", user_id)
        .eq("quiz_id", quiz_id)
        .eq("correct", True)
        .order("created_at")
        .execute()
    )
    data = getattr(res, "data", None)
    if isinstance(data, list):
        return [dict(item) for item in data if isinstance(item, dict)]
    return []


async def _quiz_award_delta_for_user(lesson_id: str, user_id: str, quiz_id: str) -> int:
    supa = await get_async_service_client()
    res = (
        await supa.table("points_ledger")
        .select("delta")
        .eq("lesson_id", lesson_id)
        .eq("user_id", user_id)
        .eq("quiz_id", quiz_id)
        .execute()
    )
    data = getattr(res, "data", None)
    if isinstance(data, list):
        return max(0, sum(int(item.get("delta", 0)) for item in data if isinstance(item, dict)))
    return 0


async def _submit_answer_impl(
    *,
    path_quiz_id: str | None,
    body: QuizAnswerRequest,
    user: AuthUser,
    settings: Settings,
) -> QuizAnswerResponse:
    if not settings.FLAG_QUIZ:
        raise ApiError("quiz_disabled", "Quiz checkpoints are disabled.", 403)

    if path_quiz_id and body.quiz_id and path_quiz_id.strip() != body.quiz_id.strip():
        raise ApiError("quiz_id_mismatch", "Path quiz_id and body quiz_id must match.", 400)

    target_quiz_id = (path_quiz_id or body.quiz_id or "").strip()
    if not target_quiz_id:
        raise ApiError("missing_quiz_id", "quiz_id is required.", 422)

    quiz_row = await lessons.get_quiz(target_quiz_id)
    if quiz_row is None:
        raise ApiError("quiz_not_found", f"Quiz {target_quiz_id} not found.", 404)

    lesson_id = str(quiz_row["lesson_id"])
    lesson_row = await lessons.get_row(lesson_id)
    if lesson_row is None:
        raise ApiError("lesson_not_found", f"Lesson {lesson_id} not found.", 404)

    await assert_can_access_lesson_row(
        lesson_row,
        user,
        settings=settings,
        error_message="You do not have access to this lesson's checkpoints.",
    )

    attempt_uuid = resolve_attempt_uuid(user.id, target_quiz_id, body.attempt_id)
    if attempt_uuid is not None:
        existing_attempt = await _find_attempt_by_id(attempt_uuid)
        if existing_attempt is not None:
            was_correct = bool(existing_attempt.get("correct"))
            stored_feedback = (
                str(existing_attempt.get("feedback") or "").strip()
                or _default_feedback(quiz_row, was_correct)
            )
            awarded_delta = 0
            if was_correct:
                prior_wins = await _user_correct_attempts_for_quiz(user.id, target_quiz_id)
                if prior_wins and str(prior_wins[0].get("id")) == attempt_uuid:
                    awarded_delta = await _quiz_award_delta_for_user(
                        lesson_id, user.id, target_quiz_id
                    )
            total_pts = (
                await points.get_lesson_total(lesson_id, user.id) if settings.FLAG_POINTS else 0
            )
            streak = await points.get_user_streak(user.id, lesson_id=lesson_id)
            replay = None if was_correct else await _build_quiz_replay(lesson_id, quiz_row)
            return QuizAnswerResponse(
                quiz_id=target_quiz_id,
                correct=was_correct,
                feedback=stored_feedback[:600],
                points_delta=awarded_delta,
                total_points=total_pts,
                streak=streak,
                replay=replay,
            )

    already_solved = len(await _user_correct_attempts_for_quiz(user.id, target_quiz_id)) > 0

    correct, feedback = await grade_with_quiz_master(
        body.answer,
        quiz_row,
        audience=str(lesson_row.get("audience") or "teen"),
        language=str(lesson_row.get("language") or "en"),
        settings=settings,
    )

    await lessons.record_attempt(
        quiz_id=target_quiz_id,
        user_id=user.id,
        answer=body.answer[:80],
        correct=correct,
        response_ms=body.ms,
        feedback=feedback[:600],
        attempt_id=attempt_uuid,
        ensure_user_profile=True,
    )

    streak = await points.get_user_streak(user.id, lesson_id=lesson_id)
    points_delta = 0
    if correct and settings.FLAG_POINTS and not already_solved:
        base_points = max(1, int(quiz_row.get("points") or DEFAULT_QUIZ_POINTS))
        bonus = compute_streak_bonus(streak)
        points_delta = base_points + bonus
        reason = "quiz_correct_streak" if bonus > 0 else "quiz_correct"
        await points.award(
            user_id=user.id,
            lesson_id=lesson_id,
            quiz_id=target_quiz_id,
            delta=points_delta,
            reason=reason,
            ensure_user_profile=False,
        )

    total_pts = await points.get_lesson_total(lesson_id, user.id) if settings.FLAG_POINTS else 0
    replay = None if correct else await _build_quiz_replay(lesson_id, quiz_row)

    if points_delta > 0 and settings.FLAG_LEADERBOARD:
        await broadcast_leaderboard_safely(lesson_row, settings=settings)

    return QuizAnswerResponse(
        quiz_id=target_quiz_id,
        correct=correct,
        feedback=feedback[:600],
        points_delta=points_delta,
        total_points=total_pts,
        streak=streak,
        replay=replay,
    )


@router.post(
    "/quiz/answer",
    response_model=QuizAnswerResponse,
    dependencies=[
        Depends(rate_limit("quiz_answer", per_minute=QUIZ_ANSWER_RPM, burst=QUIZ_ANSWER_BURST))
    ],
)
async def submit_quiz_answer_body(
    body: QuizAnswerRequest,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> QuizAnswerResponse:
    """Grade an untrusted checkpoint answer using `body.quiz_id` (`POST /v1/quiz/answer`)."""
    return await _submit_answer_impl(
        path_quiz_id=None,
        body=body,
        user=user,
        settings=settings,
    )


@router.post(
    "/quiz/{quiz_id}/answer",
    response_model=QuizAnswerResponse,
    dependencies=[
        Depends(rate_limit("quiz_answer", per_minute=QUIZ_ANSWER_RPM, burst=QUIZ_ANSWER_BURST))
    ],
)
async def submit_quiz_answer_path(
    quiz_id: str,
    body: QuizAnswerRequest,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> QuizAnswerResponse:
    """Grade an untrusted checkpoint answer (`POST /v1/quiz/{quiz_id}/answer`)."""
    return await _submit_answer_impl(
        path_quiz_id=quiz_id,
        body=body,
        user=user,
        settings=settings,
    )


# ── End-of-lesson Mistake Review (`POST /v1/quiz/review`, Issue #133) ──────────────────────────────────────


class QuizReviewItem(ContractModel):
    """Single missed checkpoint and untrusted learner answer (or `'time up'`)."""

    quiz_id: str = Field(min_length=1, max_length=128)
    chosen_answer: str = Field(default="time up", min_length=1, max_length=80)

    @field_validator("quiz_id")
    @classmethod
    def _clean_quiz_id(cls, value: str) -> str:
        stripped = str(sanitize_untrusted_input(value, max_str_len=128)).strip()
        if not stripped:
            raise ValueError("quiz_id must not be blank")
        return stripped

    @field_validator("chosen_answer", mode="before")
    @classmethod
    def _clean_chosen_answer(cls, value: Any) -> str:
        if value is None:
            return "time up"
        if not isinstance(value, str):
            raise ValueError("chosen_answer must be a string")
        cleaned = str(sanitize_untrusted_input(value, max_str_len=500))
        cleaned = re.sub(r"\s+", " ", cleaned).strip()
        if not cleaned:
            raise ValueError("chosen_answer must not be blank")
        return cleaned


class QuizReviewRequest(ContractModel):
    """Batch of missed checkpoints submitted once when the learner reaches the end screen."""

    mistakes: list[QuizReviewItem] = Field(min_length=1, max_length=QUIZ_REVIEW_MAX_ITEMS)


class QuizReviewExplanation(ContractModel):
    """Tailored plain-prose mistake explanation (`<= 60` words) for one missed checkpoint."""

    quiz_id: str = Field(min_length=1, max_length=128)
    explanation: str = Field(min_length=1, max_length=600)
    cached: bool = False


class QuizReviewResponse(ContractModel):
    """Ordered explanations matching `QuizReviewRequest.mistakes`."""

    explanations: list[QuizReviewExplanation] = Field(default_factory=list)


_QUIZ_REVIEW_CACHE: OrderedDict[tuple[str, str, str, str], str] = OrderedDict()
_QUIZ_REVIEW_CACHE_LOCK = threading.Lock()


def clear_quiz_review_cache() -> None:
    """Clear the in-process `(quiz, answer)` explanation cache (used in tests)."""
    with _QUIZ_REVIEW_CACHE_LOCK:
        _QUIZ_REVIEW_CACHE.clear()


def _get_cached_review_explanation(key: tuple[str, str, str, str]) -> str | None:
    with _QUIZ_REVIEW_CACHE_LOCK:
        val = _QUIZ_REVIEW_CACHE.get(key)
        if val is not None:
            _QUIZ_REVIEW_CACHE.move_to_end(key)
        return val


def _put_cached_review_explanation(key: tuple[str, str, str, str], explanation: str) -> None:
    with _QUIZ_REVIEW_CACHE_LOCK:
        _QUIZ_REVIEW_CACHE[key] = explanation
        _QUIZ_REVIEW_CACHE.move_to_end(key)
        while len(_QUIZ_REVIEW_CACHE) > QUIZ_REVIEW_CACHE_MAX:
            _QUIZ_REVIEW_CACHE.popitem(last=False)


def _plain_prose_max_words(raw: str, *, max_words: int = QUIZ_REVIEW_MAX_WORDS) -> str:
    """Normalize model text to plain single-paragraph prose capped at `max_words`."""
    cleaned = str(sanitize_untrusted_input(raw or "", max_str_len=800))
    # Strip markdown list markers, headers, backticks, and collapse whitespace
    cleaned = re.sub(r"(?m)^\s*(?:[-*•]+|\d+[.)]|#+)\s*", "", cleaned)
    cleaned = cleaned.replace("`", "").replace("**", "").replace("__", "")
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if not cleaned:
        return ""

    words = cleaned.split(" ")
    if len(words) <= max_words:
        return cleaned if cleaned[-1] in ".!?" else f"{cleaned}."

    truncated = " ".join(words[:max_words]).rstrip(",;:-—– ")
    # Prefer snapping to the last complete sentence if it keeps >= 60% of the budget
    last_punct = max(truncated.rfind("."), truncated.rfind("!"), truncated.rfind("?"))
    if last_punct >= len(truncated) // 2:
        return truncated[: last_punct + 1].strip()
    return f"{truncated}."


def _stored_one_line_why(quiz_row: Mapping[str, Any]) -> str:
    """Return the stored one-line `why` fallback (`<= 60` words) when AI review fails or is offline."""
    stored = str(quiz_row.get("explanation") or "").strip()
    answer = str(quiz_row.get("answer") or "").strip()
    if stored:
        prose = _plain_prose_max_words(stored, max_words=QUIZ_REVIEW_MAX_WORDS)
        if prose:
            return prose
    if answer:
        return _plain_prose_max_words(
            f"The right answer is {answer}.", max_words=QUIZ_REVIEW_MAX_WORDS
        )
    return "Review this chapter to reinforce the key concept."


def _resolve_flash_lite_explain_model(cfg: Settings) -> str:
    """Select the fast flash-lite Gemini model (`gemini-4-hydrogen` / `GEMINI_MODEL_LIVE`)."""
    explicit = (os.environ.get("GEMINI_MODEL_EXPLAIN") or "").strip()
    if explicit:
        return explicit
    return cfg.GEMINI_MODEL_LIVE


async def _resolve_quiz_and_lesson_for_review(
    quiz_id: str,
    *,
    user: AuthUser,
    settings: Settings,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Load and authorize `quiz_id` against stored quizzes (or enabled cached demo bundles)."""
    quiz_row = await lessons.get_quiz(quiz_id)
    if quiz_row is not None:
        lesson_id = str(quiz_row.get("lesson_id") or "")
        lesson_row = await lessons.get_row(lesson_id) if lesson_id else None
        if lesson_row is None:
            raise ApiError("lesson_not_found", f"Lesson {lesson_id} not found.", 404)
        visibility = str(lesson_row.get("visibility") or "private")
        is_owner = str(lesson_row.get("owner_id")) == user.id
        if visibility == "private" and not is_owner:
            raise ApiError(
                "forbidden",
                "You do not have access to this lesson's checkpoints.",
                403,
            )
        return dict(quiz_row), dict(lesson_row)

    # Check cached stage demo bundles (`demo-heart`, `demo-volcano`, `demo-photosynthesis`) when enabled
    try:
        from app.routers import demo as demo_router_module

        if demo_router_module.is_demo_cache_enabled(settings):
            bundle = demo_router_module._DEMO_STATE.find_bundle_for_quiz(quiz_id)
            if bundle is not None:
                cp = next(
                    (c for c in bundle.lesson.checkpoints if c.quiz_id == quiz_id),
                    None,
                )
                canned = bundle.answers.quiz.get(quiz_id)
                if cp is not None and canned is not None:
                    accepted = list(canned.accepted_answers or ())
                    canonical = accepted[0] if accepted else (cp.options[0] if cp.options else "")
                    matching_opt = next(
                        (
                            opt
                            for opt in cp.options
                            if normalize_quiz_answer(opt) == normalize_quiz_answer(canonical)
                        ),
                        canonical,
                    )
                    stored_exp = str(canned.wrong.feedback or canned.correct.feedback or "").strip()
                    about_sc = next(
                        (s for s in bundle.lesson.scenes if s.idx == cp.about_scene),
                        None,
                    )
                    if (
                        "rewind to the moment" in stored_exp.lower()
                        and about_sc is not None
                        and about_sc.narration
                    ):
                        stored_exp = about_sc.narration
                    synth_quiz = {
                        "id": quiz_id,
                        "lesson_id": bundle.lesson.id,
                        "question": cp.question,
                        "options": list(cp.options),
                        "answer": matching_opt,
                        "accepted_answers": accepted,
                        "explanation": stored_exp,
                    }
                    synth_lesson = {
                        "id": bundle.lesson.id,
                        "owner_id": user.id,
                        "visibility": "public",
                        "audience": bundle.lesson.audience,
                        "language": bundle.lesson.language,
                    }
                    return synth_quiz, synth_lesson
    except Exception:
        # Fall through cleanly to 404 if demo router is unavailable
        pass

    raise ApiError("quiz_not_found", f"Quiz {quiz_id} not found.", 404)


async def explain_mistake_with_quiz_master(
    *,
    quiz_id: str,
    chosen_answer: str,
    quiz_row: Mapping[str, Any],
    audience: str = "teen",
    language: str = "en",
    settings: Settings | None = None,
) -> tuple[str, bool]:
    """Return `(explanation, from_cache)` (`<= 60` words); falls back to stored one-line why on failure."""
    cfg = settings or get_settings()
    bounded_chosen = str(sanitize_untrusted_input(chosen_answer, max_str_len=80)).strip()[:80] or "time up"
    # Strip angle brackets & neutralize embedded override phrases before caching/prompting
    safe_chosen_for_prompt = (
        "off-topic answer"
        if is_prompt_injection_answer(bounded_chosen)
        else bounded_chosen.replace("<", " ").replace(">", " ").strip() or "time up"
    )
    norm_cache_answer = normalize_quiz_answer(safe_chosen_for_prompt) or safe_chosen_for_prompt.lower()
    cache_key = (quiz_id, language.lower(), audience.lower(), norm_cache_answer[:80])

    cached_text = _get_cached_review_explanation(cache_key)
    if cached_text is not None:
        return cached_text, True

    fallback_why = _stored_one_line_why(quiz_row)

    run_role_fn = getattr(gemini_service, "run_role", None)
    is_mocked_role = (
        callable(run_role_fn)
        and getattr(run_role_fn, "__module__", "") != "app.services.gemini.client"
    )
    has_gemini = is_mocked_role or bool(cfg.GEMINI_API_KEY.strip())
    if not has_gemini:
        return fallback_why, False

    raw_options = quiz_row.get("options")
    options_list = (
        [str(o) for o in raw_options if str(o).strip()][:6]
        if isinstance(raw_options, Sequence) and not isinstance(raw_options, (str, bytes))
        else []
    )
    answer_key = str(quiz_row.get("answer") or "").strip()
    stored_explanation = str(quiz_row.get("explanation") or "").strip()

    try:
        res = await run_skill(
            "quiz-master",
            {
                "mode": "explain",
                "question": str(quiz_row.get("question") or "")[:420],
                "answer_key": answer_key[:140],
                "options": options_list,
                "explanation": stored_explanation[:360],
                "audience": audience,
                "language": language,
                "chosen_answer": safe_chosen_for_prompt,
            },
            model=_resolve_flash_lite_explain_model(cfg),
            thinking="low",
            max_output_tokens=256,
        )
        explain_obj = res.data.get("explain")
        raw_exp = (
            str(explain_obj.get("explanation") or "").strip()
            if isinstance(explain_obj, Mapping)
            else ""
        )
        prose = _plain_prose_max_words(raw_exp, max_words=QUIZ_REVIEW_MAX_WORDS)
        if prose:
            _put_cached_review_explanation(cache_key, prose)
            return prose, False
    except Exception as exc:
        logger.warning("quiz-master explain fallback for quiz %s: %s", quiz_id, exc)

    return fallback_why, False


@router.post(
    "/quiz/review",
    response_model=QuizReviewResponse,
    dependencies=[
        Depends(rate_limit("quiz_review", per_minute=QUIZ_REVIEW_RPM, burst=QUIZ_REVIEW_BURST))
    ],
)
async def review_quiz_mistakes(
    body: QuizReviewRequest,
    user: AuthUser = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> QuizReviewResponse:
    """Generate `<= 60`-word tailored explanations for missed checkpoints (`POST /v1/quiz/review`)."""
    if not settings.FLAG_QUIZ:
        raise ApiError("quiz_disabled", "Quiz checkpoints are disabled.", 403)

    # 1. Validate & authorize every missed quiz_id upfront before invoking Gemini
    resolved_rows: list[tuple[QuizReviewItem, dict[str, Any], dict[str, Any]]] = []
    for item in body.mistakes:
        quiz_row, lesson_row = await _resolve_quiz_and_lesson_for_review(
            item.quiz_id,
            user=user,
            settings=settings,
        )
        resolved_rows.append((item, quiz_row, lesson_row))

    # 2. Generate (or serve cached) tailored <= 60-word explanations concurrently
    sem = asyncio.Semaphore(4)

    async def _explain_one(
        entry: tuple[QuizReviewItem, dict[str, Any], dict[str, Any]]
    ) -> QuizReviewExplanation:
        item, quiz_row, lesson_row = entry
        async with sem:
            explanation, was_cached = await explain_mistake_with_quiz_master(
                quiz_id=item.quiz_id,
                chosen_answer=item.chosen_answer,
                quiz_row=quiz_row,
                audience=str(lesson_row.get("audience") or "teen"),
                language=str(lesson_row.get("language") or "en"),
                settings=settings,
            )
            return QuizReviewExplanation(
                quiz_id=item.quiz_id,
                explanation=explanation,
                cached=was_cached,
            )

    explanations = await asyncio.gather(*(_explain_one(r) for r in resolved_rows))
    return QuizReviewResponse(explanations=list(explanations))
