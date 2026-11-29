"""In-process `/ask` free-question fallback when an ADK model call times out or errors (#124).

Imports (never copies) the free-question answer pipeline from `app.routers.ask`
(`_build_explainer_payload`, `_execute_ask_skill`, `_find_lesson_part`,
`_guess_part_from_question`, `_relevant_lesson_sources`, `_resolve_ask_profile`,
`_select_verified_sources`, `_source_items_to_refs`, `_EXTERNAL_FACT_QUERY_RE`) so a hung or
erroring ADK model call falls back in-process within the 8 s turn budget, and degrades to a
friendly `200` `chit_chat` message if the fallback itself also fails.
"""
from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Sequence
import time
from typing import Any

from app.agents.lesson_assistant.badges import (
    build_scene_badge_table,
    canonical_part_token,
    resolve_part_or_badge,
    scene_for_index,
)
from app.agents.lesson_assistant.schemas import (
    MAX_QUESTION_CHARS,
    AgentTurnRequest,
    AgentTurnResponse,
)
from app.agents.lesson_assistant.tools import TavilySearchFn, default_tavily_search
from app.core.config import Settings
from app.models.common import SourceRef
from app.models.lessons import Lesson, ScenePart
from app.routers.ask import (
    _EXTERNAL_FACT_QUERY_RE,
    _build_explainer_payload,
    _execute_ask_skill,
    _extract_badge_label_from_text,
    _find_lesson_part,
    _guess_part_from_question,
    _normalize_badge_label,
    _relevant_lesson_sources,
    _resolve_ask_profile,
    _select_verified_sources,
    _source_items_to_refs,
)
from app.services.tavily import TavilyError

FALLBACK_CHIT_CHAT_TEXT = (
    "Hmm, let me think about that one — try asking about a part on the plate!"
)

FallbackAskFn = Callable[..., Awaitable[AgentTurnResponse]]


async def answer_via_ask_fallback(
    *,
    lesson: Lesson,
    body: AgentTurnRequest,
    settings: Settings,
    session_id: str,
    tavily_search_fn: TavilySearchFn = default_tavily_search,
    prior_sources: Sequence[SourceRef] = (),
    timeout_s: float = 2.0,
) -> AgentTurnResponse:
    """Answer `body` in-process using the exact free-question pipeline imported from `routers/ask`."""
    deadline = time.perf_counter() + max(0.05, float(timeout_s))
    question = (body.question or "").strip()[:MAX_QUESTION_CHARS]
    if not question:
        raise ValueError("Fallback /ask requires a non-empty learner question.")

    profile = _resolve_ask_profile(lesson)
    badge_table = build_scene_badge_table(
        lesson,
        body.scene_idx,
        badges_override=body.badges,
    )
    by_part_tok = {canonical_part_token(entry.part_key): entry.label for entry in badge_table}

    matched_part: ScenePart | None = None
    target_label: str | None = None

    if body.part_key:
        matched_part, target_label = resolve_part_or_badge(
            lesson,
            body.part_key,
            scene_idx=body.scene_idx,
            badges_override=body.badges,
        )
        if matched_part is None:
            matched_part = _find_lesson_part(
                lesson,
                body.part_key,
                preferred_scene_idx=body.scene_idx,
            )

    if matched_part is None:
        inline_badge = _extract_badge_label_from_text(question) or _normalize_badge_label(question)
        if inline_badge:
            matched_part, target_label = resolve_part_or_badge(
                lesson,
                inline_badge,
                scene_idx=body.scene_idx,
                badges_override=body.badges,
            )

    if matched_part is None:
        matched_part = _guess_part_from_question(
            lesson,
            question,
            preferred_scene_idx=body.scene_idx,
        )

    if matched_part is not None and target_label is None:
        target_label = by_part_tok.get(canonical_part_token(matched_part.part_key))

    candidate_sources: list[SourceRef] = _relevant_lesson_sources(
        lesson,
        scene_idx=body.scene_idx,
        part_key=matched_part.part_key if matched_part is not None else None,
    )
    research_facts: list[dict[str, str]] = []
    did_tavily_search = False

    if prior_sources:
        did_tavily_search = True
        research_facts = [
            {"text": s.snippet[:260], "source_url": s.url}
            for s in prior_sources
            if s.snippet
        ]
        seen_prior = {s.url for s in prior_sources}
        candidate_sources = [
            *prior_sources,
            *(s for s in candidate_sources if s.url not in seen_prior),
        ]
    elif settings.FLAG_RESEARCH and (
        bool(_EXTERNAL_FACT_QUERY_RE.search(question))
        or (matched_part is None and not candidate_sources)
    ):
        remaining_before_search = deadline - time.perf_counter()
        if remaining_before_search >= 0.45:
            tavily_budget = min(0.9, max(0.2, remaining_before_search * 0.4))
            part_hint = f" {matched_part.name}" if matched_part is not None else ""
            raw_search_q = f"{lesson.title}{part_hint}: {question}"[:200]
            try:
                tavily_items = await asyncio.wait_for(
                    tavily_search_fn(raw_search_q, lesson.id, settings),
                    timeout=tavily_budget,
                )
                if tavily_items:
                    did_tavily_search = True
                    used_tag = f"part:{matched_part.part_key}" if matched_part is not None else "ask"
                    tavily_refs = _source_items_to_refs(tavily_items, used_for=used_tag)
                    research_facts = [
                        {"text": item.snippet[:260], "source_url": item.url}
                        for item in tavily_items
                        if item.snippet
                    ]
                    seen_u = {ref.url for ref in tavily_refs}
                    candidate_sources = [
                        *tavily_refs,
                        *(s for s in candidate_sources if s.url not in seen_u),
                    ]
            except (TimeoutError, TavilyError, Exception):
                pass

    explainer_input = _build_explainer_payload(
        lesson,
        question=question,
        scene_idx=body.scene_idx,
        matched_part=matched_part,
        candidate_sources=candidate_sources,
        research_facts=research_facts,
    )
    explainer_input["audience"] = profile.audience
    explainer_input["language"] = profile.language

    remaining_for_skill = deadline - time.perf_counter()
    if remaining_for_skill <= 0.0:
        raise TimeoutError("Turn budget exhausted before fallback part-explainer call.")

    explainer_res = await asyncio.wait_for(
        _execute_ask_skill("part-explainer", explainer_input, settings=settings),
        timeout=remaining_for_skill,
    )
    exp_data = dict(explainer_res.data)

    short_answer = str(exp_data.get("short_answer") or "").strip()
    if not short_answer:
        raise ValueError("Fallback part-explainer returned an empty short_answer.")

    deeper_answer = str(exp_data.get("deeper_answer") or "").strip() or None
    needs_zoom = bool(exp_data.get("needs_zoom", False))

    resolved_part = matched_part or _find_lesson_part(
        lesson,
        str(exp_data.get("part_key") or ""),
        preferred_scene_idx=body.scene_idx,
    )
    final_part_key = resolved_part.part_key if resolved_part is not None else None
    if resolved_part is not None and target_label is None:
        target_label = by_part_tok.get(canonical_part_token(resolved_part.part_key))

    is_dive_door = False
    if resolved_part is not None:
        part_scene = scene_for_index(lesson, resolved_part.scene_idx)
        is_dive_door = bool(
            part_scene
            and part_scene.dive_into
            and canonical_part_token(part_scene.dive_into)
            == canonical_part_token(resolved_part.part_key)
        )

    offer_explainer = bool(
        settings.FLAG_PART_EXPLAINER
        and (needs_zoom or (resolved_part is not None and (resolved_part.has_explainer or is_dive_door)))
    )

    raw_cited = exp_data.get("cited_source_urls")
    cited_list = raw_cited if isinstance(raw_cited, list) else []
    verified_sources = _select_verified_sources(
        cited_list,
        candidate_sources,
        fallback_top_k=2 if (did_tavily_search or candidate_sources) else 0,
    )

    return AgentTurnResponse(
        kind="answer",
        text=short_answer,
        deeper_text=deeper_answer,
        part_key=final_part_key,
        target_label=target_label,
        offer_explainer=offer_explainer,
        sources=verified_sources,
        session_id=session_id,
    )


def build_friendly_fallback_chit_chat(*, session_id: str) -> AgentTurnResponse:
    """Return a safe `200` `chit_chat` response when both ADK and `/ask` fallback fail."""
    return AgentTurnResponse(
        kind="chit_chat",
        text=FALLBACK_CHIT_CHAT_TEXT,
        offer_explainer=False,
        sources=[],
        session_id=session_id,
    )


async def run_fallback_ask_with_safety(
    *,
    lesson: Lesson,
    body: AgentTurnRequest,
    settings: Settings,
    session_id: str,
    tavily_search_fn: TavilySearchFn = default_tavily_search,
    fallback_ask_fn: FallbackAskFn = answer_via_ask_fallback,
    prior_sources: Sequence[SourceRef] = (),
    timeout_s: float = 2.0,
) -> tuple[AgentTurnResponse, dict[str, Any]]:
    """Run `fallback_ask_fn` bounded by `timeout_s`, returning `FALLBACK_CHIT_CHAT_TEXT` on failure."""
    budget = max(0.05, float(timeout_s))
    try:
        reply = await asyncio.wait_for(
            fallback_ask_fn(
                lesson=lesson,
                body=body,
                settings=settings,
                session_id=session_id,
                tavily_search_fn=tavily_search_fn,
                prior_sources=prior_sources,
                timeout_s=budget,
            ),
            timeout=budget + 0.05,
        )
        return reply, {"fallback_degraded": False}
    except Exception as fb_exc:
        return (
            build_friendly_fallback_chit_chat(session_id=session_id),
            {
                "fallback_degraded": True,
                "fallback_error": type(fb_exc).__name__,
            },
        )
