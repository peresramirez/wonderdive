"""Live evaluation & latency benchmark runner for the Google ADK 2.0 Lesson Assistant.

Usage:
  cd apps/api && .venv/bin/python -m app.agents.lesson_assistant.eval --mode all
  cd apps/api && .venv/bin/python -m app.agents.lesson_assistant.eval --mode mix20
  cd apps/api && .venv/bin/python -m app.agents.lesson_assistant.eval --mode mix20 --url https://...
"""
from __future__ import annotations

import argparse
import asyncio
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import json
import os
import time
from typing import Any

import httpx

from app.agents.lesson_assistant.agent import LessonAssistantRuntime, get_default_runtime
from app.agents.lesson_assistant.flags import FLAG_ADK_AGENT_ENV
from app.agents.lesson_assistant.schemas import AgentTurnRequest, AgentTurnResponse
from app.core.config import REPO_ROOT, Settings, get_settings
from app.core.security import AuthUser, DEV_USER_ID
from app.models.lessons import Lesson, Scene, ScenePart
from app.services.tavily import SourceItem
from app.skills.eval import check_skill_output, load_eval_cases, percentile


@dataclass(frozen=True)
class AgentEvalCaseResult:
    case_id: str
    passed: bool
    ms: int
    predicted: dict[str, Any]
    errors: tuple[str, ...] = ()


def _lesson_from_eval_case(case_id: str, case_input: Mapping[str, Any]) -> Lesson:
    lesson_raw = case_input.get("lesson") or {}
    raw_scenes = lesson_raw.get("scenes") or []
    scenes: list[Scene] = []
    all_parts: list[ScenePart] = []

    for fallback_idx, sc in enumerate(raw_scenes):
        sc_idx = int(sc.get("idx", fallback_idx))
        sc_parts: list[ScenePart] = []
        for raw_p in sc.get("parts") or []:
            part = ScenePart(
                part_key=str(raw_p.get("part_key") or "part"),
                scene_idx=sc_idx,
                name=str(raw_p.get("name") or raw_p.get("part_key") or "Part"),
                note=str(raw_p.get("note") or ""),
            )
            sc_parts.append(part)
            all_parts.append(part)
        scenes.append(
            Scene(
                idx=sc_idx,
                title=str(sc.get("title") or f"Scene {sc_idx}"),
                f13_request=f"diagram of {sc.get('title') or 'scene'}",
                narration=str(sc.get("narration") or ""),
                parts=sc_parts,
            )
        )

    audience_raw = str(case_input.get("audience") or "teen")
    audience = audience_raw if audience_raw in ("kid", "teen", "adult") else "teen"
    return Lesson(
        id=f"eval-{case_id}",
        title=str(lesson_raw.get("title") or "Evaluation Lesson"),
        prompt=str(lesson_raw.get("topic") or "Evaluation topic"),
        audience=audience,  # type: ignore[arg-type]
        language="en",
        scenes=scenes,
        parts=all_parts,
    )


def map_agent_turn_to_voice_intent(
    response: AgentTurnResponse,
    trace: Mapping[str, Any],
) -> dict[str, Any]:
    """Map an ADK `AgentTurnResponse` + tool trace to `voice-intent` schema fields for eval scoring."""
    tool_calls = trace.get("tool_calls") or []
    called_names = [str(c.get("tool")) for c in tool_calls]

    if response.kind in ("confirmation_required", "render_offer") or "create_dive_in" in called_names:
        intent = "render"
        covered = False
    elif response.kind == "navigate":
        intent = "navigate"
        covered = True
    elif response.kind == "select_part":
        intent = "select_part"
        covered = True
    elif response.kind == "chit_chat":
        intent = "chit_chat"
        covered = True
    else:
        intent = "question"
        covered = True

    action = response.action if intent == "navigate" and response.action else "none"
    part_key = response.part_key or ""
    if intent in ("render", "select_part", "chit_chat"):
        part_key = ""

    nav_obj = (
        {
            "action": action,
            "target": response.part_key,
            "label": response.target_label,
        }
        if intent == "navigate"
        else None
    )

    return {
        "intent": intent,
        "part_key": part_key,
        "action": action,
        "label": response.target_label or "",
        "navigate": nav_obj,
        "covered_by_lesson": covered,
        "needs_research": bool(trace.get("did_search", False)),
        "reply": response.text,
    }


async def _stub_eval_tavily(query: str, lesson_id: str, settings: Any) -> Sequence[SourceItem]:
    """Fast deterministic Tavily stub for intent-routing evals so network jitter doesn't mask routing."""
    return (
        SourceItem(
            title="Physiology Reference",
            url="https://example.edu/physiology",
            snippet=(
                "Left ventricular systolic pressure is roughly 120 mmHg vs ~25 mmHg in the right ventricle. "
                "ATP was discovered in 1929 by Karl Lohmann, Cyrus Fiske, and Yellapragada Subbarow."
            ),
        ),
    )


async def run_voice_intent_eval(
    *,
    concurrency: int = 3,
    limit: int | None = None,
) -> dict[str, Any]:
    """Run `skills/voice-intent/evals/cases.jsonl` through the Google ADK 2.0 Lesson Assistant."""
    settings = get_settings()
    cases = load_eval_cases("voice-intent")
    if limit is not None and limit > 0:
        cases = cases[:limit]

    runtime = get_default_runtime()
    runtime.warmup(settings)
    user = AuthUser(id=DEV_USER_ID, is_anonymous=True, is_dev=True)
    sem = asyncio.Semaphore(max(1, concurrency))

    async def _run_case(idx: int, case: Mapping[str, Any]) -> AgentEvalCaseResult:
        case_id = str(case.get("id", f"case-{idx}"))
        case_in = case["input"]
        lesson = _lesson_from_eval_case(case_id, case_in)
        req = AgentTurnRequest(
            question=str(case_in["transcript"]),
            scene_idx=int(case_in.get("scene_idx", 0)),
            t=float(case_in.get("t", 0.0)),
            part_key=(str(case_in.get("selected_part") or "") or None),
        )
        async with sem:
            t0 = time.perf_counter()
            try:
                reply, trace = await runtime.run_turn(
                    lesson=lesson,
                    body=req,
                    user=user,
                    settings=settings,
                    tavily_search_fn=_stub_eval_tavily,
                    session_id_override=f"eval-vi-{idx}-{case_id}",
                )
                ms = round((time.perf_counter() - t0) * 1000)
                predicted = map_agent_turn_to_voice_intent(reply, trace)
                errs = check_skill_output(
                    "voice-intent",
                    predicted,
                    checks=case.get("checks"),
                    input_data=case_in,
                )
                return AgentEvalCaseResult(
                    case_id=case_id,
                    passed=len(errs) == 0,
                    ms=ms,
                    predicted=predicted,
                    errors=tuple(errs),
                )
            except Exception as exc:
                ms = round((time.perf_counter() - t0) * 1000)
                return AgentEvalCaseResult(
                    case_id=case_id,
                    passed=False,
                    ms=ms,
                    predicted={},
                    errors=(f"{type(exc).__name__}: {exc}",),
                )

    results = await asyncio.gather(*(_run_case(i, c) for i, c in enumerate(cases)))
    latencies = [r.ms for r in results]
    passed = sum(1 for r in results if r.passed)
    return {
        "suite": "skills/voice-intent/evals/cases.jsonl",
        "model": settings.GEMINI_MODEL_LIVE,
        "total": len(results),
        "passed": passed,
        "pass_rate": round(passed / len(results), 4) if results else 0.0,
        "p50_ms": percentile(latencies, 50),
        "p95_ms": percentile(latencies, 95),
        "results": [
            {
                "id": r.case_id,
                "passed": r.passed,
                "ms": r.ms,
                "predicted": r.predicted,
                "errors": list(r.errors),
            }
            for r in results
        ],
    }


LATENCY_20_TURNS: tuple[dict[str, Any], ...] = (
    # 10 prepared-part / covered answer turns on the heart fixture
    {"id": "ans-01", "scene_idx": 1, "part_key": None, "question": "What does the left ventricle do?", "expect_kind": "answer"},
    {"id": "ans-02", "scene_idx": 1, "part_key": None, "question": "What is the aorta?", "expect_kind": "answer"},
    {"id": "ans-03", "scene_idx": 1, "part_key": "tricuspid-valve", "question": "What does this part do?", "expect_kind": "answer"},
    {"id": "ans-04", "scene_idx": 1, "part_key": None, "question": "Tell me about the right atrium.", "expect_kind": "answer"},
    {"id": "ans-05", "scene_idx": 1, "part_key": None, "question": "What is the pulmonary valve for?", "expect_kind": "answer"},
    {"id": "ans-06", "scene_idx": 0, "part_key": None, "question": "What does the lung do?", "expect_kind": "answer"},
    {"id": "ans-07", "scene_idx": 0, "part_key": None, "question": "Explain the superior vena cava.", "expect_kind": "answer"},
    {"id": "ans-08", "scene_idx": 0, "part_key": None, "question": "What is the pulmonary artery?", "expect_kind": "answer"},
    {"id": "ans-09", "scene_idx": 1, "part_key": None, "question": "Explain D4.", "expect_kind": "answer"},
    {"id": "ans-10", "scene_idx": 0, "part_key": "heart", "question": "What is this part?", "expect_kind": "answer"},
    # 10 navigation turns
    {"id": "nav-01", "scene_idx": 1, "part_key": None, "question": "Go back to the previous scene.", "expect_kind": "navigate"},
    {"id": "nav-02", "scene_idx": 1, "part_key": None, "question": "Keep playing the video.", "expect_kind": "navigate"},
    {"id": "nav-03", "scene_idx": 1, "part_key": None, "question": "Replay this scene.", "expect_kind": "navigate"},
    {"id": "nav-04", "scene_idx": 1, "part_key": None, "question": "Next chapter please.", "expect_kind": "navigate"},
    {"id": "nav-05", "scene_idx": 1, "part_key": None, "question": "Pause the video.", "expect_kind": "navigate"},
    {"id": "nav-06", "scene_idx": 1, "part_key": None, "question": "Open D4.", "expect_kind": "navigate"},
    {"id": "nav-07", "scene_idx": 0, "part_key": None, "question": "Dive into the heart.", "expect_kind": "navigate"},
    {"id": "nav-08", "scene_idx": 1, "part_key": None, "question": "Dive in deeper!", "expect_kind": "navigate"},
    {"id": "nav-09", "scene_idx": 1, "part_key": None, "question": "Continue please.", "expect_kind": "navigate"},
    {"id": "nav-10", "scene_idx": 0, "part_key": None, "question": "Open D2.", "expect_kind": "navigate"},
)

# Issue #115 production target mix: 20 turns = 10 nav + 5 prepared + 5 open questions
PRODUCTION_MIX_20_TURNS: tuple[dict[str, Any], ...] = (
    # 10 navigation turns (fast path)
    {"id": "nav-01", "bucket": "fast", "category": "nav", "scene_idx": 1, "part_key": None, "question": "Pause", "expect_kind": "navigate"},
    {"id": "nav-02", "bucket": "fast", "category": "nav", "scene_idx": 1, "part_key": None, "question": "Continue", "expect_kind": "navigate"},
    {"id": "nav-03", "bucket": "fast", "category": "nav", "scene_idx": 1, "part_key": None, "question": "Next chapter please", "expect_kind": "navigate"},
    {"id": "nav-04", "bucket": "fast", "category": "nav", "scene_idx": 2, "part_key": None, "question": "Go back", "expect_kind": "navigate"},
    {"id": "nav-05", "bucket": "fast", "category": "nav", "scene_idx": 1, "part_key": None, "question": "Replay this scene", "expect_kind": "navigate"},
    {"id": "nav-06", "bucket": "fast", "category": "nav", "scene_idx": 0, "part_key": None, "question": "Dive into D5", "expect_kind": "navigate"},
    {"id": "nav-07", "bucket": "fast", "category": "nav", "scene_idx": 0, "part_key": None, "question": "Dive into the heart", "expect_kind": "navigate"},
    {"id": "nav-08", "bucket": "fast", "category": "nav", "scene_idx": 1, "part_key": None, "question": "Open D4", "expect_kind": "navigate"},
    {"id": "nav-09", "bucket": "fast", "category": "nav", "scene_idx": 1, "part_key": None, "question": "Dive in deeper!", "expect_kind": "navigate"},
    {"id": "nav-10", "bucket": "fast", "category": "nav", "scene_idx": 0, "part_key": None, "question": "Open D2", "expect_kind": "navigate"},
    # 5 prepared part turns (fast path)
    {"id": "prep-01", "bucket": "fast", "category": "prepared", "scene_idx": 1, "part_key": None, "question": "What is the aorta?", "expect_kind": "answer"},
    {"id": "prep-02", "bucket": "fast", "category": "prepared", "scene_idx": 1, "part_key": None, "question": "What does the left ventricle do?", "expect_kind": "answer"},
    {"id": "prep-03", "bucket": "fast", "category": "prepared", "scene_idx": 1, "part_key": "tricuspid-valve", "question": "What does this part do?", "expect_kind": "answer"},
    {"id": "prep-04", "bucket": "fast", "category": "prepared", "scene_idx": 1, "part_key": None, "question": "Explain D4.", "expect_kind": "answer"},
    {"id": "prep-05", "bucket": "fast", "category": "prepared", "scene_idx": 0, "part_key": None, "question": "What is the pulmonary artery?", "expect_kind": "answer"},
    # 5 open questions (ADK Runner)
    {"id": "open-01", "bucket": "open", "category": "open", "scene_idx": 1, "part_key": None, "question": "Why is the left ventricle wall so much thicker than the right ventricle wall?", "expect_kind": "answer"},
    {"id": "open-02", "bucket": "open", "category": "open", "scene_idx": 1, "part_key": None, "question": "Why do we need the mitral valve on the left side of the heart?", "expect_kind": "answer"},
    {"id": "open-03", "bucket": "open", "category": "open", "scene_idx": 3, "part_key": None, "question": "How do intercalated discs help cardiac muscle cells beat together?", "expect_kind": "answer"},
    {"id": "open-04", "bucket": "open", "category": "open", "scene_idx": 4, "part_key": None, "question": "Why is the inner membrane of the mitochondrion folded into cristae?", "expect_kind": "answer"},
    {"id": "open-05", "bucket": "open", "category": "open", "scene_idx": 1, "part_key": None, "question": "How do the four one-way valves keep blood flowing in a single direction?", "expect_kind": "answer"},
)


async def run_latency_benchmark_20_turns() -> dict[str, Any]:
    """Measure live p50/p95 latency across 20 sequential warm answer/navigate turns on `lesson-heart.json`."""
    settings = get_settings()
    fixture_path = REPO_ROOT / "apps" / "web" / "fixtures" / "lesson-heart.json"
    lesson = Lesson.model_validate_json(fixture_path.read_text(encoding="utf-8"))
    runtime = LessonAssistantRuntime()
    runtime.warmup(settings)
    user = AuthUser(id=DEV_USER_ID, is_anonymous=True, is_dev=True)

    records: list[dict[str, Any]] = []
    for idx, turn in enumerate(LATENCY_20_TURNS):
        req = AgentTurnRequest(
            question=turn["question"],
            scene_idx=turn["scene_idx"],
            part_key=turn["part_key"],
        )
        t0 = time.perf_counter()
        reply, trace = await runtime.run_turn(
            lesson=lesson,
            body=req,
            user=user,
            settings=settings,
            session_id_override=f"bench-{idx}",
        )
        ms = round((time.perf_counter() - t0) * 1000)
        ok = reply.kind == turn["expect_kind"]
        records.append(
            {
                "id": turn["id"],
                "question": turn["question"],
                "expect_kind": turn["expect_kind"],
                "actual_kind": reply.kind,
                "path": trace.get("path"),
                "action": reply.action,
                "part_key": reply.part_key,
                "target_label": reply.target_label,
                "ok": ok,
                "ms": ms,
            }
        )

    all_ms = [r["ms"] for r in records]
    ans_ms = [r["ms"] for r in records if r["expect_kind"] == "answer"]
    nav_ms = [r["ms"] for r in records if r["expect_kind"] == "navigate"]
    p50 = percentile(all_ms, 50)
    p95 = percentile(all_ms, 95)
    return {
        "benchmark": "20-live-turns-answer-and-navigate",
        "model": settings.GEMINI_MODEL_LIVE,
        "total": len(records),
        "matched_kind": sum(1 for r in records if r["ok"]),
        "p50_ms": p50,
        "p95_ms": p95,
        "p50_s": round(p50 / 1000.0, 2),
        "p95_s": round(p95 / 1000.0, 2),
        "answer_p50_ms": percentile(ans_ms, 50),
        "answer_p95_ms": percentile(ans_ms, 95),
        "navigate_p50_ms": percentile(nav_ms, 50),
        "navigate_p95_ms": percentile(nav_ms, 95),
        "within_budget": p50 <= 2500 and p95 <= 4000,
        "turns": records,
    }


async def run_mix20_http_benchmark(
    *,
    base_url: str | None = None,
    lesson_id: str = "heart",
) -> dict[str, Any]:
    """Run Issue #115's 20-turn HTTP benchmark (10 nav, 5 prepared, 5 open) via `/v1/lessons/{id}/agent`."""
    settings = get_settings()
    headers: dict[str, str] = {"Content-Type": "application/json"}
    bearer = os.environ.get("BENCHMARK_BEARER_TOKEN", "").strip()
    if bearer:
        headers["Authorization"] = f"Bearer {bearer}"

    records: list[dict[str, Any]] = []

    if base_url:
        target_base = base_url.rstrip("/")
        async with httpx.AsyncClient(base_url=target_base, timeout=20.0) as client:
            # 1 warm-up turn to establish keep-alive TLS on both client and server
            await client.post(
                f"/v1/lessons/{lesson_id}/agent",
                json={"question": "Why does the heart beat?", "scene_idx": 0},
                headers=headers,
            )
            for turn in PRODUCTION_MIX_20_TURNS:
                payload = {
                    "question": turn["question"],
                    "scene_idx": turn["scene_idx"],
                    "part_key": turn["part_key"],
                }
                t0 = time.perf_counter()
                res = await client.post(
                    f"/v1/lessons/{lesson_id}/agent",
                    json=payload,
                    headers=headers,
                )
                wall_ms = round((time.perf_counter() - t0) * 1000)
                server_ms = int(res.headers.get("X-Total-Ms") or wall_ms)
                path_hdr = res.headers.get("X-Agent-Path") or ("fast" if turn["bucket"] == "fast" else "adk")
                body_json = res.json() if res.status_code == 200 else {}
                actual_kind = body_json.get("kind", f"http_{res.status_code}")
                records.append(
                    {
                        "id": turn["id"],
                        "bucket": turn["bucket"],
                        "category": turn["category"],
                        "question": turn["question"],
                        "status": res.status_code,
                        "path": path_hdr,
                        "expect_kind": turn["expect_kind"],
                        "actual_kind": actual_kind,
                        "action": body_json.get("action"),
                        "part_key": body_json.get("part_key"),
                        "target_label": body_json.get("target_label"),
                        "ok": res.status_code == 200 and actual_kind == turn["expect_kind"],
                        "server_ms": server_ms,
                        "wall_ms": wall_ms,
                    }
                )
    else:
        from app.core.security import current_user
        from app.main import create_app
        from app.routers.agent import get_agent_rate_limit_config

        prev_flag = os.environ.get(FLAG_ADK_AGENT_ENV)
        os.environ[FLAG_ADK_AGENT_ENV] = "on"
        dev_user = AuthUser(id=DEV_USER_ID, is_anonymous=True, is_dev=True)
        try:
            app = create_app(settings_override=settings)
            app.dependency_overrides[current_user] = lambda: dev_user
            app.dependency_overrides[get_agent_rate_limit_config] = lambda: (600, 100)
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://local.wonderdive") as client:
                # 1 warm-up open turn so Gemini TLS socket is established (matching warm server)
                await client.post(
                    f"/v1/lessons/{lesson_id}/agent",
                    json={"question": "Why does the heart beat?", "scene_idx": 0},
                    headers=headers,
                )
                for turn in PRODUCTION_MIX_20_TURNS:
                    payload = {
                        "question": turn["question"],
                        "scene_idx": turn["scene_idx"],
                        "part_key": turn["part_key"],
                    }
                    t0 = time.perf_counter()
                    res = await client.post(
                        f"/v1/lessons/{lesson_id}/agent",
                        json=payload,
                        headers=headers,
                    )
                    wall_ms = round((time.perf_counter() - t0) * 1000)
                    server_ms = int(res.headers.get("X-Total-Ms") or wall_ms)
                    path_hdr = res.headers.get("X-Agent-Path") or ""
                    body_json = res.json() if res.status_code == 200 else {}
                    actual_kind = body_json.get("kind", f"http_{res.status_code}")
                    records.append(
                        {
                            "id": turn["id"],
                            "bucket": turn["bucket"],
                            "category": turn["category"],
                            "question": turn["question"],
                            "status": res.status_code,
                            "path": path_hdr,
                            "expect_kind": turn["expect_kind"],
                            "actual_kind": actual_kind,
                            "action": body_json.get("action"),
                            "part_key": body_json.get("part_key"),
                            "target_label": body_json.get("target_label"),
                            "ok": res.status_code == 200 and actual_kind == turn["expect_kind"],
                            "server_ms": server_ms,
                            "wall_ms": wall_ms,
                        }
                    )
        finally:
            if prev_flag is None:
                os.environ.pop(FLAG_ADK_AGENT_ENV, None)
            else:
                os.environ[FLAG_ADK_AGENT_ENV] = prev_flag

    fast_server = [r["server_ms"] for r in records if r["bucket"] == "fast"]
    nav_server = [r["server_ms"] for r in records if r["category"] == "nav"]
    prep_server = [r["server_ms"] for r in records if r["category"] == "prepared"]
    open_server = [r["server_ms"] for r in records if r["bucket"] == "open"]

    fast_p50 = percentile(fast_server, 50)
    fast_p95 = percentile(fast_server, 95)
    open_p50 = percentile(open_server, 50)
    open_p95 = percentile(open_server, 95)
    matched_count = sum(1 for r in records if r["ok"])

    return {
        "benchmark": "issue-115-mix20-10nav-5prepared-5open",
        "target": base_url or "local-asgi",
        "model": settings.GEMINI_MODEL_LIVE,
        "total": len(records),
        "matched_kind": matched_count,
        "fast_p50_ms": fast_p50,
        "fast_p95_ms": fast_p95,
        "nav_p50_ms": percentile(nav_server, 50),
        "prepared_p50_ms": percentile(prep_server, 50),
        "open_p50_ms": open_p50,
        "open_p95_ms": open_p95,
        "targets_met": matched_count == len(records) and fast_p50 <= 500 and open_p50 <= 2500,
        "turns": records,
    }


async def _async_main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Evaluate the ADK 2.0 Lesson Assistant.")
    parser.add_argument(
        "--mode",
        choices=["eval", "latency", "mix20", "all"],
        default="all",
    )
    parser.add_argument("--concurrency", type=int, default=3)
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--url", type=str, default=None, help="Optional remote API base URL for mix20.")
    parser.add_argument("--lesson-id", type=str, default="heart")
    parser.add_argument("--json", action="store_true", dest="as_json")
    args = parser.parse_args(list(argv) if argv is not None else None)

    out: dict[str, Any] = {}
    if args.mode in ("eval", "all"):
        out["voice_intent_eval"] = await run_voice_intent_eval(
            concurrency=args.concurrency,
            limit=args.limit,
        )
    if args.mode in ("latency", "all"):
        out["latency_20_turns"] = await run_latency_benchmark_20_turns()
    if args.mode == "mix20":
        out["mix20"] = await run_mix20_http_benchmark(base_url=args.url, lesson_id=args.lesson_id)

    if args.as_json:
        print(json.dumps(out, indent=2))
    else:
        if "voice_intent_eval" in out:
            ev = out["voice_intent_eval"]
            print(
                f"=== ADK Voice-Intent Eval ({ev['model']}) ===\n"
                f"  passed:  {ev['passed']}/{ev['total']} ({ev['pass_rate'] * 100:.1f}%)\n"
                f"  latency: p50={ev['p50_ms']} ms · p95={ev['p95_ms']} ms"
            )
            for r in ev["results"]:
                mark = "✓" if r["passed"] else "✗"
                err = f" — {'; '.join(r['errors'])}" if r["errors"] else ""
                print(f"  {mark} {r['id']:<32} {r['ms']:>5} ms  {r['predicted'].get('intent')}{err}")
            print()
        if "latency_20_turns" in out:
            lat = out["latency_20_turns"]
            print(
                f"=== ADK 20-Turn Live Latency ({lat['model']}) ===\n"
                f"  matched: {lat['matched_kind']}/{lat['total']}\n"
                f"  overall: p50={lat['p50_ms']} ms ({lat['p50_s']} s) · p95={lat['p95_ms']} ms ({lat['p95_s']} s)\n"
                f"  answer:  p50={lat['answer_p50_ms']} ms · p95={lat['answer_p95_ms']} ms\n"
                f"  nav:     p50={lat['navigate_p50_ms']} ms · p95={lat['navigate_p50_ms']} ms\n"
                f"  budget (p50<=2.5s, p95<=4.0s): {'PASS' if lat['within_budget'] else 'MISS'}"
            )
            for r in lat["turns"]:
                mark = "✓" if r["ok"] else "✗"
                print(
                    f"  {mark} {r['id']:<8} {r['ms']:>5} ms  path={r.get('path'):<4} "
                    f"{r['actual_kind']:<10} action={r['action']} part={r['part_key']} label={r['target_label']}"
                )
        if "mix20" in out:
            m = out["mix20"]
            print(
                f"=== ADK Issue #115 20-Turn Mix ({m['target']} · {m['model']}) ===\n"
                f"  matched:      {m['matched_kind']}/{m['total']}\n"
                f"  fast (15):    p50={m['fast_p50_ms']} ms · p95={m['fast_p95_ms']} ms "
                f"(nav p50={m['nav_p50_ms']} ms, prepared p50={m['prepared_p50_ms']} ms) [target p50<=500ms]\n"
                f"  open (5):     p50={m['open_p50_ms']} ms · p95={m['open_p95_ms']} ms [target p50<=2500ms]\n"
                f"  targets met:  {'PASS' if m['targets_met'] else 'MISS'}"
            )
            for r in m["turns"]:
                mark = "✓" if r["ok"] else "✗"
                print(
                    f"  {mark} {r['id']:<8} server={r['server_ms']:>5} ms wall={r['wall_ms']:>5} ms "
                    f"path={r['path']:<4} {r['actual_kind']:<10} action={r['action']} part={r['part_key']} label={r['target_label']}"
                )
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    return asyncio.run(_async_main(argv))


if __name__ == "__main__":
    raise SystemExit(main())
