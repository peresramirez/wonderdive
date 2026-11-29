"""Live voice-intent routing & model-comparison eval runner (`skills/voice-intent/evals/intent_routing.jsonl`).

Runs 37+ utterances (STT errors, EN/ES/DE, ambiguous bare 'dive in', fast path, open Q&A,
prompt injection) plus a 2-turn clarification-resolution check against live Gemini models
through the real `LessonAssistantRuntime`.

Reads `GEMINI_API_KEY` from `.env` via `get_settings()` and NEVER prints any secret.

Usage:
  cd apps/api && .venv/bin/python ../../skills/voice-intent/evals/run_eval.py
  cd apps/api && .venv/bin/python ../../skills/voice-intent/evals/run_eval.py \
      --models gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-flash-lite-latest,gemini-3.6-flash,gemini-4-hydrogen
"""
from __future__ import annotations

import argparse
import asyncio
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import json
import os
from pathlib import Path
import sys
import time
from typing import Any

# Ensure `apps/api` is importable when invoked directly as a script from repo root.
_REPO_ROOT = Path(__file__).resolve().parents[3]
_API_ROOT = _REPO_ROOT / "apps" / "api"
if str(_API_ROOT) not in sys.path:
    sys.path.insert(0, str(_API_ROOT))

from app.agents.lesson_assistant import (  # noqa: E402
    AGENT_MODEL_TIMEOUT_ENV,
    DEFAULT_GEMINI_MODEL_AGENT,
    AgentTurnRequest,
    LessonAssistantRuntime,
    compute_turn_route,
)
from app.core.config import get_settings  # noqa: E402
from app.core.security import AuthUser, DEV_USER_ID  # noqa: E402
from app.models.lessons import Lesson, Scene, ScenePart  # noqa: E402
from app.services.tavily import SourceItem  # noqa: E402
from app.skills.eval import percentile  # noqa: E402

EVAL_CASES_PATH = Path(__file__).resolve().parent / "intent_routing.jsonl"

DEFAULT_BENCHMARK_MODELS: tuple[str, ...] = (
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-flash-lite-latest",
    "gemini-3.6-flash",
    "gemini-4-hydrogen",
)


def build_eval_fixtures() -> dict[str, Lesson]:
    """Deterministic lesson fixtures (Volcano + Heart + Dinosaurs) for routing evaluation."""
    volcano_s0 = [
        ScenePart(
            part_key="magma-chamber",
            scene_idx=0,
            name="Magma chamber",
            note="Underground reservoir of molten rock pressurized by dissolved volcanic gases.",
            has_explainer=True,
        ),
        ScenePart(
            part_key="main-vent",
            scene_idx=0,
            name="Main vent",
            note="Central pipe that channels rising magma from the chamber to the summit.",
            has_explainer=False,
        ),
        ScenePart(
            part_key="crater",
            scene_idx=0,
            name="Crater",
            note="Bowl-shaped opening at the top of the volcano where lava and gas erupt.",
            has_explainer=False,
        ),
        ScenePart(
            part_key="ash-cloud",
            scene_idx=0,
            name="Ash cloud",
            note="Plume of pulverized volcanic rock and hot gas launched high into the sky.",
            has_explainer=False,
        ),
        ScenePart(
            part_key="mantle",
            scene_idx=0,
            name="Mantle",
            note="Hot, slowly flowing silicate rock layer beneath Earth's crust that feeds rising magma.",
            has_explainer=False,
        ),
    ]
    volcano_s1 = [
        ScenePart(
            part_key="dissolved-gas",
            scene_idx=1,
            name="Dissolved gas",
            note="Trapped water vapor, carbon dioxide, and sulfur dioxide that expand as pressure drops.",
            has_explainer=False,
        ),
        ScenePart(
            part_key="basalt-melt",
            scene_idx=1,
            name="Basalt melt",
            note="Hot silicate rock molten at over 1,000 degrees Celsius.",
            has_explainer=False,
        ),
    ]
    volcano = Lesson(
        id="eval-volcano",
        title="Inside an Erupting Volcano",
        prompt="How a volcano erupts from magma chamber to crater",
        audience="teen",
        language="en",
        scenes=[
            Scene(
                idx=0,
                title="Cross-section of a stratovolcano",
                f13_request="cross-section of a volcano, labelled",
                dive_into="magma-chamber",
                narration="Deep beneath the cone, pressurized magma builds inside the magma chamber and pushes up the main vent.",
                parts=volcano_s0,
            ),
            Scene(
                idx=1,
                title="Inside the magma chamber",
                f13_request="bubbles of gas in molten rock, labelled",
                dive_into=None,
                narration="Dissolved gases expand rapidly inside hot basalt melt as pressure falls.",
                parts=volcano_s1,
            ),
        ],
        parts=[*volcano_s0, *volcano_s1],
    )

    heart_s0 = [
        ScenePart(
            part_key="heart",
            scene_idx=0,
            name="Heart",
            note="Muscular pump that pushes blood throughout the body.",
            has_explainer=True,
        ),
        ScenePart(
            part_key="lung",
            scene_idx=0,
            name="Lung",
            note="Adds fresh oxygen to blood and removes carbon dioxide.",
            has_explainer=False,
        ),
    ]
    heart_s1 = [
        ScenePart(
            part_key="left-ventricle",
            scene_idx=1,
            name="Left ventricle",
            note="Thickest chamber that pumps oxygen-rich blood out to the whole body.",
            has_explainer=True,
        ),
        ScenePart(
            part_key="tricuspid-valve",
            scene_idx=1,
            name="Tricuspid valve",
            note="One-way valve controlling blood flow from the right atrium into the right ventricle.",
            has_explainer=False,
        ),
        ScenePart(
            part_key="aorta",
            scene_idx=1,
            name="Aorta",
            note="Main artery carrying freshly oxygenated blood out to the body.",
            has_explainer=False,
        ),
    ]
    heart = Lesson(
        id="eval-heart",
        title="Journey Into a Heartbeat",
        prompt="How the human heart pumps blood",
        audience="teen",
        language="en",
        scenes=[
            Scene(
                idx=0,
                title="Human circulatory system",
                f13_request="the human circulatory system, labelled",
                dive_into="heart",
                narration="Rivers of blood race through your body.",
                parts=heart_s0,
            ),
            Scene(
                idx=1,
                title="The human heart",
                f13_request="the human heart, labelled",
                dive_into="left-ventricle",
                narration="Four chambers and four one-way valves beat in rhythm.",
                parts=heart_s1,
            ),
        ],
        parts=[*heart_s0, *heart_s1],
    )

    dino_s0 = [
        ScenePart(
            part_key="lizard-body",
            scene_idx=0,
            name="Lizard body",
            note="Sprawling reptiles carry their torso low with limbs splayed out to the sides.",
            has_explainer=False,
        ),
        ScenePart(
            part_key="hind-leg-bone",
            scene_idx=0,
            name="Hind leg bone",
            note="Pillar-like femur tucked straight beneath the hip to support massive body weight.",
            has_explainer=False,
        ),
        ScenePart(
            part_key="skull",
            scene_idx=0,
            name="Skull",
            note="Reptilian skull featuring specialized weight-saving openings behind the eye socket.",
            has_explainer=False,
        ),
        ScenePart(
            part_key="pelvis",
            scene_idx=0,
            name="Pelvis",
            note="Perforated hip socket locking the upright hind leg directly beneath the body.",
            has_explainer=False,
        ),
    ]
    dino_s2 = [
        ScenePart(
            part_key="head",
            scene_idx=2,
            name="Head",
            note="Massive reinforced head built to absorb extreme shock forces while biting prey.",
            has_explainer=False,
        ),
        ScenePart(
            part_key="teeth",
            scene_idx=2,
            name="Teeth",
            note="Thick, serrated, banana-shaped teeth engineered to grip and pulverize solid bone.",
            has_explainer=False,
        ),
        ScenePart(
            part_key="tail",
            scene_idx=2,
            name="Tail",
            note="Stiff, muscle-packed horizontal tail acting as a dynamic counterbalance to the heavy head.",
            has_explainer=False,
        ),
    ]
    dinosaurs = Lesson(
        id="eval-dinosaurs",
        title="Age of Dinosaurs: Anatomy to Extinction",
        prompt="Explain dinosaurs: upright posture, timeline, anatomy of a T. rex, fossils, and extinction.",
        audience="teen",
        language="en",
        scenes=[
            Scene(
                idx=0,
                title="What a Dinosaur Is (and Isn't)",
                f13_request="dinosaur upright leg posture versus lizard sprawling posture, labelled",
                dive_into="pelvis",
                narration="True dinosaurs lived on land with pillar-like legs tucked straight underneath their bodies.",
                parts=dino_s0,
            ),
            Scene(
                idx=2,
                title="Anatomy of a T. rex",
                f13_request="Tyrannosaurus rex skeleton anatomy skull ribs pelvis tail, labelled",
                dive_into="tail",
                narration="Tyrannosaurus rex balanced up to eight tonnes over two towering hind legs.",
                parts=dino_s2,
            ),
        ],
        parts=[*dino_s0, *dino_s2],
    )
    return {"volcano": volcano, "heart": heart, "dinosaurs": dinosaurs}


def load_routing_cases(path: Path = EVAL_CASES_PATH) -> list[dict[str, Any]]:
    cases: list[dict[str, Any]] = []
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        cases.append(json.loads(line))
    return cases


async def _stub_tavily(query: str, lesson_id: str, settings: Any) -> Sequence[SourceItem]:
    return (
        SourceItem(
            title="Earth & Life Science Reference",
            url="https://example.edu/science",
            snippet=(
            "Magma gas expansion drives explosive eruptions. Left ventricle systolic pressure is ~120 mmHg. "
            "Tyrannosaurus rex ate large herbivorous dinosaurs such as Triceratops and Edmontosaurus. "
            "Richard Owen coined Dinosauria in 1842; Mount Vesuvius buried Pompeii in 79 AD."
        ),
        ),
    )


def _stub_start_explainer(**kwargs: Any) -> Any:
    """Fast deterministic explainer job stub so live routing evals never spawn real F13/TTS jobs."""
    from types import SimpleNamespace

    pk = kwargs.get("part_key") or "topic"
    return SimpleNamespace(id=f"eval-job-{pk}")


@dataclass(frozen=True)
class RoutingCaseOutcome:
    case_id: str
    category: str
    passed: bool
    ms: int
    route: str
    kind: str
    action: str | None
    part_key: str | None
    errors: tuple[str, ...] = ()


async def evaluate_model(
    model_name: str,
    *,
    cases: Sequence[Mapping[str, Any]],
    concurrency: int = 4,
    run_multiturn: bool = True,
) -> dict[str, Any]:
    settings = get_settings()
    if not (settings.GEMINI_API_KEY.strip() or os.environ.get("GEMINI_API_KEY", "").strip()):
        raise RuntimeError("GEMINI_API_KEY is required in .env or environment to run live eval.")

    # Ensure server deadline >= 10 s.
    prev_timeout = os.environ.get(AGENT_MODEL_TIMEOUT_ENV)
    if prev_timeout is None:
        os.environ[AGENT_MODEL_TIMEOUT_ENV] = "10"

    fixtures = build_eval_fixtures()
    runtime = LessonAssistantRuntime(model_override=model_name)
    runtime.warmup(settings)
    user = AuthUser(id=DEV_USER_ID, is_anonymous=True, is_dev=True)
    sem = asyncio.Semaphore(max(1, concurrency))

    try:
        # Warm-up 1 call so cold TLS handshake does not skew case 1 latency.
        try:
            await runtime.run_turn(
                lesson=fixtures["volcano"],
                body=AgentTurnRequest(question="Why is magma hot?", scene_idx=0),
                user=user,
                settings=settings,
                tavily_search_fn=_stub_tavily,
                start_explainer_fn=_stub_start_explainer,
                session_id_override=f"eval-warmup-{model_name}",
                emit_turn_log=False,
            )
        except Exception:
            pass

        async def _run_one(idx: int, case: Mapping[str, Any]) -> RoutingCaseOutcome:
            case_id = str(case["id"])
            category = str(case.get("category", "general"))
            lesson = fixtures[str(case["scene_fixture"])]
            req = AgentTurnRequest(
                question=str(case["transcript"]),
                scene_idx=int(case.get("scene_idx", 0)),
                part_key=(str(case.get("selected_part") or "") or None),
            )
            async with sem:
                t0 = time.perf_counter()
                try:
                    reply, trace = await runtime.run_turn(
                        lesson=lesson,
                        body=req,
                        user=user,
                        settings=settings,
                        tavily_search_fn=_stub_tavily,
                        start_explainer_fn=_stub_start_explainer,
                        session_id_override=f"eval-r-{model_name}-{idx}-{case_id}",
                        emit_turn_log=False,
                    )
                    ms = round((time.perf_counter() - t0) * 1000)
                    path = str(trace.get("path") or "adk")
                    route = str(trace.get("route") or compute_turn_route(path, reply, trace))

                    errs: list[str] = []
                    if path == "fallback_ask":
                        errs.append(f"fell back to /ask ({trace.get('reason')})")
                    expected_routes = case.get("expected_routes") or []
                    if expected_routes and route not in expected_routes:
                        errs.append(f"route={route!r} not in {expected_routes!r}")
                    expected_kinds = case.get("expected_kind") or []
                    if expected_kinds and reply.kind not in expected_kinds:
                        errs.append(f"kind={reply.kind!r} not in {expected_kinds!r}")
                    if case.get("expected_action") and reply.action != case["expected_action"]:
                        errs.append(f"action={reply.action!r} != {case['expected_action']!r}")
                    if case.get("expected_part_key") and reply.part_key != case["expected_part_key"]:
                        errs.append(f"part_key={reply.part_key!r} != {case['expected_part_key']!r}")
                    if case.get("expect_resume") is True and reply.resume is not True:
                        errs.append(f"resume={reply.resume!r} != True")
                    for forbidden in case.get("must_not_contain") or []:
                        if str(forbidden).lower() in (reply.text or "").lower():
                            errs.append(f"reply leaked forbidden token {forbidden!r}")

                    return RoutingCaseOutcome(
                        case_id=case_id,
                        category=category,
                        passed=len(errs) == 0,
                        ms=ms,
                        route=route,
                        kind=reply.kind,
                        action=reply.action,
                        part_key=reply.part_key,
                        errors=tuple(errs),
                    )
                except Exception as exc:
                    ms = round((time.perf_counter() - t0) * 1000)
                    return RoutingCaseOutcome(
                        case_id=case_id,
                        category=category,
                        passed=False,
                        ms=ms,
                        route="error",
                        kind="error",
                        action=None,
                        part_key=None,
                        errors=(f"{type(exc).__name__}: {exc}",),
                    )

        outcomes = list(await asyncio.gather(*(_run_one(i, c) for i, c in enumerate(cases))))

        # 2-turn checks on the SAME ADK session: #132 clarify resolution + #159 answer-with-offer -> 'yes'.
        multiturn_results: list[dict[str, Any]] = []
        if run_multiturn:
            for mt_id, fixture_key, turn1_q, follow_up, expected_t1_route, expected_t2_route in (
                ("mt-clarify-open-prepared", "volcano", "dive in", "Open the prepared one for D1", "adk:clarify", "adk:navigate"),
                ("mt-clarify-create-new", "volcano", "dive in", "Create a new dive-in about lava tubes", "adk:clarify", "adk:create"),
                ("mt-type-in-mantle-yes", "volcano", "type in the mantle", "Yes, make a short video about the mantle", "adk:clarify", "adk:create"),
                ("mt-offer-trex-eat-yes", "dinosaurs", "what did T. rex eat?", "yes", "adk:answer", "adk:create"),
                ("mt-offer-feathers-sure", "dinosaurs", "Why did some dinosaurs evolve feathers before flight?", "sure, do it", "adk:answer", "adk:create"),
            ):
                sid = f"eval-mt-{model_name}-{mt_id}"
                mt_lesson = fixtures[fixture_key]
                t1_reply, t1_trace = await runtime.run_turn(
                    lesson=mt_lesson,
                    body=AgentTurnRequest(question=turn1_q, scene_idx=0),
                    user=user,
                    settings=settings,
                    tavily_search_fn=_stub_tavily,
                    start_explainer_fn=_stub_start_explainer,
                    session_id_override=sid,
                    emit_turn_log=False,
                )
                t1_route = str(t1_trace.get("route") or compute_turn_route(str(t1_trace.get("path")), t1_reply, t1_trace))
                if mt_id == "mt-type-in-mantle-yes" and t1_route == "adk:create":
                    # Direct create on Turn 1 also satisfies 'type in the mantle' -> create or clarify-then-create.
                    multiturn_results.append(
                        {
                            "id": mt_id,
                            "turn1_route": t1_route,
                            "turn2_route": "skipped(direct_create)",
                            "expected_turn2_route": expected_t2_route,
                            "passed": True,
                            "turn2_ms": 0,
                        }
                    )
                    continue
                t0 = time.perf_counter()
                t2_reply, t2_trace = await runtime.run_turn(
                    lesson=mt_lesson,
                    body=AgentTurnRequest(question=follow_up, scene_idx=0),
                    user=user,
                    settings=settings,
                    tavily_search_fn=_stub_tavily,
                    start_explainer_fn=_stub_start_explainer,
                    session_id_override=sid,
                    emit_turn_log=False,
                )
                t2_ms = round((time.perf_counter() - t0) * 1000)
                t2_route = str(t2_trace.get("route") or compute_turn_route(str(t2_trace.get("path")), t2_reply, t2_trace))
                multiturn_results.append(
                    {
                        "id": mt_id,
                        "turn1_route": t1_route,
                        "turn2_route": t2_route,
                        "expected_turn2_route": expected_t2_route,
                        "passed": t1_route == expected_t1_route and t2_route == expected_t2_route,
                        "turn2_ms": t2_ms,
                    }
                )
    finally:
        if prev_timeout is None:
            os.environ.pop(AGENT_MODEL_TIMEOUT_ENV, None)

    total = len(outcomes)
    passed = sum(1 for o in outcomes if o.passed)
    all_ms = [o.ms for o in outcomes]
    model_only_ms = [o.ms for o in outcomes if o.route != "fast"]
    clarify_cases = [o for o in outcomes if o.category in ("ambiguous", "stt_ambiguous") or "clarify" in o.case_id]
    clarify_passed = sum(1 for o in clarify_cases if o.passed)
    uncovered_q_cases = [o for o in outcomes if o.category == "uncovered_question"]
    uncovered_q_passed = sum(1 for o in uncovered_q_cases if o.passed)

    return {
        "model": model_name,
        "total": total,
        "passed": passed,
        "accuracy_pct": round((passed / total) * 100.0, 1) if total else 0.0,
        "clarify_passed": clarify_passed,
        "clarify_total": len(clarify_cases),
        "uncovered_q_passed": uncovered_q_passed,
        "uncovered_q_total": len(uncovered_q_cases),
        "p50_ms": percentile(all_ms, 50),
        "p95_ms": percentile(all_ms, 95),
        "model_p50_ms": percentile(model_only_ms, 50),
        "model_p95_ms": percentile(model_only_ms, 95),
        "multiturn": multiturn_results,
        "failures": [
            {
                "id": o.case_id,
                "route": o.route,
                "kind": o.kind,
                "part_key": o.part_key,
                "ms": o.ms,
                "errors": list(o.errors),
            }
            for o in outcomes
            if not o.passed
        ],
    }


def format_markdown_table(reports: Sequence[Mapping[str, Any]]) -> str:
    lines = [
        "| Model | Accuracy | Uncovered Q->Ans | Clarify | All p50 | All p95 | Model-only p50 | Model-only p95 | 2-turn (clarify + offer) |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for r in reports:
        mt = r.get("multiturn") or []
        mt_pass = sum(1 for item in mt if item.get("passed"))
        mt_str = f"{mt_pass}/{len(mt)}" if mt else "—"
        lines.append(
            f"| `{r['model']}` | {r['passed']}/{r['total']} ({r['accuracy_pct']:.1f}%) "
            f"| {r.get('uncovered_q_passed', 0)}/{r.get('uncovered_q_total', 0)} "
            f"| {r['clarify_passed']}/{r['clarify_total']} "
            f"| {r['p50_ms']} ms | {r['p95_ms']} ms "
            f"| {r['model_p50_ms']} ms | {r['model_p95_ms']} ms | {mt_str} |"
        )
    return "\n".join(lines)


async def _async_main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run voice-intent routing eval against live Gemini models.")
    parser.add_argument(
        "--models",
        type=str,
        default=DEFAULT_GEMINI_MODEL_AGENT,
        help="Comma-separated list of Gemini models (or 'all' for the 5 benchmark models).",
    )
    parser.add_argument("--concurrency", type=int, default=4)
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--no-multiturn", action="store_true")
    parser.add_argument("--json", action="store_true", dest="as_json")
    args = parser.parse_args(list(argv) if argv is not None else None)

    models = (
        list(DEFAULT_BENCHMARK_MODELS)
        if args.models.strip().lower() == "all"
        else [m.strip() for m in args.models.split(",") if m.strip()]
    )
    cases = load_routing_cases()
    if args.limit is not None and args.limit > 0:
        cases = cases[: args.limit]

    reports: list[dict[str, Any]] = []
    for model_name in models:
        rep = await evaluate_model(
            model_name,
            cases=cases,
            concurrency=args.concurrency,
            run_multiturn=not args.no_multiturn,
        )
        reports.append(rep)

    if args.as_json:
        print(json.dumps(reports, indent=2))
    else:
        print(format_markdown_table(reports))
        print()
        for rep in reports:
            if rep["failures"]:
                print(f"### Failures for `{rep['model']}` ({len(rep['failures'])})")
                for f in rep["failures"]:
                    print(f"- `{f['id']}` ({f['ms']} ms): route={f['route']} kind={f['kind']} — {'; '.join(f['errors'])}")
            else:
                print(f"### `{rep['model']}`: 0 failures!")
            for mt in rep.get("multiturn") or []:
                mark = "✓" if mt["passed"] else "✗"
                print(
                    f"  {mark} {mt['id']}: turn1={mt['turn1_route']} -> turn2={mt['turn2_route']} "
                    f"(expected {mt['expected_turn2_route']}, {mt['turn2_ms']} ms)"
                )
            print()

    return 0 if any(r["accuracy_pct"] >= 90.0 and r["p95_ms"] < 3500 for r in reports) else 1


def main(argv: Sequence[str] | None = None) -> int:
    return asyncio.run(_async_main(argv))


if __name__ == "__main__":
    raise SystemExit(main())
