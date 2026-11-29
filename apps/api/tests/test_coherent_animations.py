"""Unit & regression tests for Issue #135: coherent SVG animations, 0.1 s sampler, vision critique, and dive-in tiers."""
from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

import pytest

from app.core.config import Settings
from app.jobs.build_explainer import (
    build_explainer,
    classify_dive_animation_tier,
    reset_explainer_state,
)
from app.jobs.verify_animation import (
    AnimationSpec,
    extract_svg_parts_and_viewbox,
    parse_motion_plan,
    sample_and_verify_plate_local,
    sanitize_and_prepare_svg,
    write_and_verify_animations,
)
from app.models.animate import MOTION_VOCABULARY, MotionPlanItem
from app.services.f13.client import DrawResult, Part
from app.services.gemini.sandbox import SandboxRunResult
from app.services.gradium.client import SynthesizedSpeech, WordTiming


LEAF_CROSS_SECTION_SVG = """\
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 700">
  <rect x="0" y="0" width="1000" height="700" fill="#f8fafc" data-role="background"/>
  <g data-part="air-space"><!--Air space--><rect x="60" y="90" width="880" height="520" fill="#eef7ee"/></g>
  <g data-part="xylem"><!--Xylem--><rect x="460" y="180" width="44" height="330" fill="#74c0fc"/></g>
  <g data-part="phloem"><!--Phloem--><rect x="515" y="180" width="44" height="330" fill="#ffd43b"/></g>
  <g data-part="chloroplast"><!--Chloroplast--><ellipse cx="260" cy="240" rx="28" ry="16" fill="#40c057"/><ellipse cx="740" cy="260" rx="28" ry="16" fill="#40c057"/></g>
  <g data-part="guard-cell"><!--Guard cell--><ellipse cx="470" cy="595" rx="26" ry="14" fill="#51cf66"/><ellipse cx="530" cy="595" rx="26" ry="14" fill="#51cf66"/></g>
  <g data-part="stoma"><!--Stoma--><ellipse cx="500" cy="595" rx="12" ry="8" fill="#d3f9d8"/></g>
  <g data-label="xylem"><text x="390" y="165" data-role="label">Xylem</text></g>
</svg>
"""

LIGHT_REACTIONS_SVG = """\
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 680">
  <rect x="0" y="0" width="1000" height="680" fill="#ffffff" data-role="background"/>
  <g data-part="thylakoid-membrane"><!--Thylakoid membrane--><rect x="80" y="290" width="840" height="90" fill="#b2f2bb"/></g>
  <g data-part="psii"><!--PSII--><ellipse cx="210" cy="335" rx="48" ry="56" fill="#40c057"/></g>
  <g data-part="pq"><!--PQ--><circle cx="330" cy="335" r="22" fill="#69db7c"/></g>
  <g data-part="cytochrome-b6f"><!--Cytochrome b6f--><ellipse cx="450" cy="335" rx="44" ry="54" fill="#2f9e44"/></g>
  <g data-part="pc"><!--PC--><circle cx="565" cy="365" r="20" fill="#8ce99a"/></g>
  <g data-part="psi"><!--PSI--><ellipse cx="675" cy="335" rx="48" ry="56" fill="#37b24d"/></g>
  <g data-part="nadp-reductase"><!--NADP reductase--><ellipse cx="790" cy="325" rx="36" ry="42" fill="#51cf66"/></g>
  <g data-part="atp-synthase"><!--ATP synthase--><ellipse cx="890" cy="310" rx="42" ry="72" fill="#fcc419"/></g>
  <g data-part="electrons"><!--Path of electrons arrow--><path d="M 210 285 L 330 285 L 450 285 L 565 285 L 675 285 L 790 285" stroke="#1971c2" stroke-width="4" fill="none"/><polygon points="790,285 780,280 780,290" fill="#1971c2"/></g>
  <g data-part="water-splitting-equation"><!--Water splitting equation--><text x="150" y="475">2H2O -&gt; O2 + 4H+</text></g>
  <g data-label="psii"><text x="190" y="250" data-role="label">PSII</text></g>
</svg>
"""

COMPOSITE_SUPPORT_SVG = """\
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 680">
  <rect x="0" y="0" width="1000" height="680" fill="#ffffff" data-role="background"/>
  <g data-part="main-chamber"><!--Main chamber--><rect x="80" y="120" width="380" height="420" fill="#ffe3e3"/></g>
  <g data-part="conduit"><!--Conduit--><rect x="240" y="80" width="50" height="200" fill="#ff8787"/></g>
  <g data-part="vent"><!--Vent--><circle cx="265" cy="70" r="24" fill="#fa5252"/></g>
  <g id="d-support-1">
    <rect x="520" y="90" width="430" height="500" fill="#fff4e6"/>
    <circle cx="735" cy="340" r="140" fill="#ffd8a8"/>
  </g>
</svg>
"""


def test_motion_vocabulary_and_plan_validation() -> None:
    expected = {
        "flow-along-path",
        "rotate-about-pivot",
        "hinge-open-close",
        "pulse-scale",
        "pump",
        "rise-fall",
        "glow",
        "draw-on",
        "none",
    }
    assert set(MOTION_VOCABULARY) == expected

    item = MotionPlanItem(
        part_key="mitral-valve",
        motion="hinge-open-close",
        pivot=[420.0, 310.0],
        why="Opens one-way into the left ventricle during diastole.",
    )
    assert item.part_key == "mitral-valve"
    assert item.motion == "hinge-open-close"

    with pytest.raises(Exception):
        MotionPlanItem(
            part_key="mitral-valve",
            motion="spin-whole-svg-wildly",  # type: ignore[arg-type]
            why="Invalid verb must fail validation.",
        )

    parsed = parse_motion_plan(
        [
            {"part_key": "Xylem", "motion": "flow-along-path", "path": [[480, 500], [480, 190]], "why": "Water rises"},
            {"bad": "ignored"},
        ]
    )
    assert len(parsed) == 1
    assert parsed[0].part_key == "xylem"


async def test_01s_sampler_rejects_whole_image_arrows_labels_unplanned_shaking_and_bad_loops(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ANIM_LOCAL_SAMPLER", "1")
    prepared_leaf = sanitize_and_prepare_svg(LEAF_CROSS_SECTION_SVG, inject_carriers=True)
    _, parts_leaf = extract_svg_parts_and_viewbox(prepared_leaf)
    roles_leaf = {p.part_key: p.role for p in parts_leaf}
    assert roles_leaf["air-space"] == "backdrop"
    assert roles_leaf["flow-dot-1"] == "carrier"

    # 1. Owner Report 3: moving the whole drawing (`api.root` in circles) -> REJECTED!
    whole_circle_code = """
    api.loop((t) => {
      const ang = (t / 4.0) * Math.PI * 2;
      api.set(api.root, { x: Math.cos(ang) * 18, y: Math.sin(ang) * 18 });
    });
    """
    r_whole = await sample_and_verify_plate_local(
        prepared_leaf,
        whole_circle_code,
        plan=[MotionPlanItem(part_key="xylem", motion="flow-along-path", why="Water up xylem")],
        strict_coherence=True,
    )
    assert r_whole["ok"] is False
    assert "api.root" in str(r_whole.get("error", "")) or "whole drawing" in str(r_whole.get("error", "")).lower()

    # 2. Owner Report 3: moving backdrop `air-space` (>52% of drawing) -> REJECTED!
    backdrop_code = """
    const bg = parts.filter((p) => p.part_key === "air-space");
    api.loop((t) => {
      api.set(bg, { x: 6 * api.wave(t, 4.0) });
    });
    """
    r_backdrop = await sample_and_verify_plate_local(
        prepared_leaf,
        backdrop_code,
        plan=[MotionPlanItem(part_key="air-space", motion="rise-fall", why="Try moving backdrop")],
        strict_coherence=True,
    )
    assert r_backdrop["ok"] is False
    assert "backdrop" in str(r_backdrop.get("error", "")).lower() or "area" in str(r_backdrop.get("error", "")).lower()

    # 3. Coherent leaf transport (Owner Report 3 expected motion): water up xylem, sugar along phloem,
    #    guard-cells opening stoma, gentle opacity glow on chloroplasts -> ACCEPTED + contact sheet generated!
    coherent_leaf_code = """
    const dotWater = parts.filter((p) => p.part_key === "flow-dot-1");
    const dotSugar = parts.filter((p) => p.part_key === "flow-dot-2");
    const guards = parts.filter((p) => p.part_key === "guard-cell");
    const chloro = parts.filter((p) => p.part_key === "chloroplast");
    api.loop((t) => {
      const u = (t % 4.0) / 4.0;
      const fadeW = Math.sin(Math.PI * u);
      for (const dw of dotWater) {
        const wy = 490 - 290 * u;
        api.set(dw, { x: 482 - dw.cx, y: wy - dw.cy, opacity: 0.9 * fadeW });
      }
      for (const ds of dotSugar) {
        const sy = 200 + 290 * u;
        api.set(ds, { x: 537 - ds.cx, y: sy - ds.cy, opacity: 0.9 * fadeW });
      }
      const gap = 0.5 - 0.5 * Math.cos(Math.PI * 2 * u);
      for (const g of guards) {
        api.set(g, { scaleX: 1 + 0.06 * gap, about: [500, 595] });
      }
      api.set(chloro, { opacity: 0.86 + 0.14 * gap });
    });
    """
    leaf_plan = [
        MotionPlanItem(part_key="xylem", motion="flow-along-path", path=[[482, 490], [482, 200]], why="Water flows up xylem"),
        MotionPlanItem(part_key="phloem", motion="flow-along-path", path=[[537, 200], [537, 490]], why="Sugars move down phloem"),
        MotionPlanItem(part_key="guard-cell", motion="hinge-open-close", pivot=[500, 595], why="Guard cells open and close stoma"),
        MotionPlanItem(part_key="chloroplast", motion="glow", why="Chloroplasts absorb light"),
    ]
    r_leaf_ok = await sample_and_verify_plate_local(
        prepared_leaf,
        coherent_leaf_code,
        plan=leaf_plan,
        strict_coherence=True,
        build_sheet=True,
        title="Inside a Plant Leaf",
    )
    assert r_leaf_ok["ok"] is True, r_leaf_ok
    sheet_html = str(r_leaf_ok.get("contact_sheet_html") or "")
    assert "0.0" in sheet_html and "3.6" in sheet_html
    assert sheet_html.count("<svg") >= 10

    # 4. Unplanned part movement: moving `guard-cell` when plan only lists `chloroplast` -> REJECTED!
    r_unplanned = await sample_and_verify_plate_local(
        prepared_leaf,
        coherent_leaf_code,
        plan=[MotionPlanItem(part_key="chloroplast", motion="glow", why="Only glow planned")],
        strict_coherence=True,
    )
    assert r_unplanned["ok"] is False
    assert "not listed" in str(r_unplanned.get("error", "")).lower() or "guard-cell" in str(r_unplanned.get("error", "")).lower()

    # 5. Owner Report 4: shaking `electrons` arrow or `water-splitting-equation` -> REJECTED!
    prepared_lr = sanitize_and_prepare_svg(LIGHT_REACTIONS_SVG, inject_carriers=True)
    _, parts_lr = extract_svg_parts_and_viewbox(prepared_lr)
    roles_lr = {p.part_key: p.role for p in parts_lr}
    assert roles_lr["electrons"] == "arrow"
    assert roles_lr["water-splitting-equation"] == "annotation"

    arrow_shake_code = """
    const arr = parts.filter((p) => p.part_key === "electrons");
    api.loop((t) => {
      api.set(arr, { x: 5 * api.wave(t, 4.0) });
    });
    """
    r_arrow = await sample_and_verify_plate_local(
        prepared_lr,
        arrow_shake_code,
        plan=[MotionPlanItem(part_key="electrons", motion="flow-along-path", why="Shaking arrow")],
        strict_coherence=True,
    )
    assert r_arrow["ok"] is False
    assert "arrow" in str(r_arrow.get("error", "")).lower() or "electrons" in str(r_arrow.get("error", "")).lower()

    # 6. High-frequency shaking (`period = 0.25 s` -> > 9 sign flips in 4.0 s) -> REJECTED!
    jitter_code = """
    const atp = parts.filter((p) => p.part_key === "atp-synthase");
    api.loop((t) => {
      api.set(atp, { x: 4 * Math.sin((t / 0.25) * Math.PI * 2) });
    });
    """
    r_jitter = await sample_and_verify_plate_local(
        prepared_lr,
        jitter_code,
        plan=[MotionPlanItem(part_key="atp-synthase", motion="pulse-scale", why="Jitter test")],
        strict_coherence=True,
    )
    assert r_jitter["ok"] is False
    assert "shak" in str(r_jitter.get("error", "")).lower() or "flip" in str(r_jitter.get("error", "")).lower()

    # 7. Non-seamless loop (`period = 2.7 s` so t=0 != t=4.0 s) -> REJECTED!
    bad_loop_code = """
    const atp = parts.filter((p) => p.part_key === "atp-synthase");
    api.loop((t) => {
      api.set(atp, { y: 12 * Math.sin((t / 2.7) * Math.PI * 2) });
    });
    """
    r_bad_loop = await sample_and_verify_plate_local(
        prepared_lr,
        bad_loop_code,
        plan=[MotionPlanItem(part_key="atp-synthase", motion="rise-fall", why="Non-divisor period")],
        strict_coherence=True,
    )
    assert r_bad_loop["ok"] is False
    assert "loop" in str(r_bad_loop.get("error", "")).lower() or "seam" in str(r_bad_loop.get("error", "")).lower()


async def test_issue_140_composite_d_support_group_allowed_as_planned_unit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ANIM_LOCAL_SAMPLER", "1")
    prepared = sanitize_and_prepare_svg(COMPOSITE_SUPPORT_SVG)
    assert 'data-part="d-support-1"' in prepared
    assert 'id="component-801"' in prepared
    _, parts = extract_svg_parts_and_viewbox(prepared)
    by_key = {p.part_key: p for p in parts}
    assert "d-support-1" in by_key
    assert by_key["d-support-1"].role == "support"

    support_code = """
    const sup = parts.filter((p) => p.part_key === "d-support-1");
    api.loop((t) => {
      const u = (t % 4.0) / 4.0;
      api.set(sup, { y: 6 * Math.sin(Math.PI * 2 * u) });
    });
    """
    verdict = await sample_and_verify_plate_local(
        prepared,
        support_code,
        plan=[MotionPlanItem(part_key="d-support-1", motion="rise-fall", why="Supporting inset rises gently")],
        strict_coherence=True,
    )
    assert verdict["ok"] is True, verdict


async def test_visual_critique_regenerates_once_then_passes_or_falls_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Production default: ANIM_LOCAL_SAMPLER is OFF! Contact sheet must come from the remote sandbox run.
    monkeypatch.delenv("ANIM_LOCAL_SAMPLER", raising=False)

    class RemoteSamplerFakePool:
        async def run(
            self,
            lesson_id: str,
            files: dict[str, Any] | None = None,
            cmd: str = "",
            timeout: float = 25.0,
            **kwargs: Any,
        ) -> SandboxRunResult:
            _ = (lesson_id, cmd, timeout, kwargs)
            plans_meta = json.loads((files or {}).get("plans.json") or "{}")
            lines: list[str] = []
            batch_idx = 0
            while f"scene_{batch_idx}.svg" in (files or {}):
                svg_text = (files or {})[f"scene_{batch_idx}.svg"]
                code_text = (files or {})[f"anim_{batch_idx}.js"]
                meta_i = plans_meta.get(str(batch_idx)) or {}
                plan_items = parse_motion_plan(meta_i.get("plan"))
                # Simulate the remote sandbox executing verify_batch.mjs inside Google DeepMind sandbox:
                os_prev = pytest.MonkeyPatch()
                os_prev.setenv("ANIM_LOCAL_SAMPLER", "1")
                try:
                    remote_v = await sample_and_verify_plate_local(
                        svg_text,
                        code_text,
                        plan=plan_items if plan_items else None,
                        strict_coherence=bool(meta_i.get("strict_coherence", True)),
                        build_sheet=bool(meta_i.get("build_sheet", False)),
                        narration=str(meta_i.get("narration") or ""),
                    )
                finally:
                    os_prev.undo()
                lines.append(f"__WD_ANIM_{batch_idx}__:" + json.dumps(remote_v))
                if not remote_v.get("ok"):
                    return SandboxRunResult(stdout="\n".join(lines) + "\n", stderr="", exit_code=1, ms=85, exec_ms=20)
                batch_idx += 1
            lines.append(json.dumps({"ok": True}))
            return SandboxRunResult(stdout="\n".join(lines) + "\n", stderr="", exit_code=0, ms=85, exec_ms=20)

    cfg = Settings(_env_file=(), FLAG_REMOTE_SANDBOX=True, GEMINI_API_KEY="")
    pool = RemoteSamplerFakePool()

    # Code A moves dots backwards; Code B moves dots forward along PSII -> PQ -> Cyt b6f -> PC -> PSI -> NADP reductase
    code_backwards = """
    const dots = parts.filter((p) => p.part_key === "flow-dot-1");
    api.loop((t) => {
      const u = (t % 4.0) / 4.0;
      for (const d of dots) {
        const px = 790 - 580 * u;
        api.set(d, { x: px - d.cx, y: 285 - d.cy, opacity: 0.9 * Math.sin(Math.PI * u) });
      }
    });
    """
    code_forwards = """
    const dots = parts.filter((p) => p.part_key === "flow-dot-1");
    const atp = parts.filter((p) => p.part_key === "atp-synthase");
    api.loop((t) => {
      const u = (t % 4.0) / 4.0;
      for (const d of dots) {
        const px = 210 + 580 * u;
        api.set(d, { x: px - d.cx, y: 285 - d.cy, opacity: 0.9 * Math.sin(Math.PI * u) });
      }
      for (const a of atp) {
        api.set(a, { scale: 1 + 0.04 * Math.sin(Math.PI * 2 * u), about: [a.cx, a.cy] });
      }
    });
    """

    seen_payloads: list[dict[str, Any]] = []

    async def role_runner_fix_once(name: str, payload: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        _ = (name, kwargs)
        seen_payloads.append(dict(payload))
        if "previous" not in payload:
            return {
                "data": {
                    "plan": [{"part_key": "psii", "motion": "flow-along-path", "path": [[790, 285], [210, 285]], "why": "Test"}],
                    "summary": "Backwards electron flow",
                    "code": code_backwards,
                },
                "ms": 120,
            }
        return {
            "data": {
                "plan": [
                    {"part_key": "psii", "motion": "flow-along-path", "path": [[210, 285], [790, 285]], "why": "Electrons step PSII to NADP reductase"},
                    {"part_key": "atp-synthase", "motion": "pulse-scale", "pivot": [890, 310], "why": "ATP synthase turns"},
                ],
                "summary": "Electrons step PSII -> NADP reductase while ATP synthase pulses",
                "code": code_forwards,
            },
            "ms": 135,
        }

    critic_calls = 0

    async def fake_rasterizer(html: str) -> bytes | None:
        assert "<svg" in html
        return b"\x89PNG\r\n\x1a\nfake-contact-sheet"

    async def fake_vision_critic(
        png_bytes: bytes,
        *,
        summary: str = "",
        **kwargs: Any,
    ) -> tuple[bool, str, int]:
        nonlocal critic_calls
        _ = (png_bytes, kwargs)
        critic_calls += 1
        if "Backwards" in summary:
            return False, "Electrons move right-to-left (NADP reductase toward PSII) instead of PSII -> PSI -> NADP reductase.", 95
        return True, "Electrons step cleanly left-to-right from PSII to NADP reductase while arrows stay still.", 90

    outcomes = await write_and_verify_animations(
        "lesson-lr",
        [
            AnimationSpec(
                svg=sanitize_and_prepare_svg(LIGHT_REACTIONS_SVG, inject_carriers=True),
                wish="Electrons step PSII -> PQ -> Cyt b6f -> PC -> PSI -> NADP reductase",
                narration="Sunlight splits water at PSII and sends electrons along the thylakoid chain to NADP reductase.",
            )
        ],
        pool=pool,  # type: ignore[arg-type]
        role_runner=role_runner_fix_once,
        rasterizer=fake_rasterizer,
        vision_critic=fake_vision_critic,
        enable_visual_check=True,
        settings=cfg,
    )
    assert len(outcomes) == 1
    assert outcomes[0].verified is True
    assert outcomes[0].fixes_used == 1
    assert critic_calls == 2
    assert "NADP reductase" in seen_payloads[1]["previous"]["error"]

    # When vision critique fails both initial attempt and the single retry (`max_fixes=1`), falls back to gentle draw-on (`code=None`)
    async def always_reject_critic(png_bytes: bytes, **kwargs: Any) -> tuple[bool, str, int]:
        _ = (png_bytes, kwargs)
        return False, "Motion still does not match the narration.", 80

    fallback_outcomes = await write_and_verify_animations(
        "lesson-lr-fb",
        [
            AnimationSpec(
                svg=sanitize_and_prepare_svg(LIGHT_REACTIONS_SVG, inject_carriers=True),
                wish="Electrons step along thylakoid chain",
                narration="Sunlight splits water at PSII.",
            )
        ],
        pool=pool,  # type: ignore[arg-type]
        role_runner=role_runner_fix_once,
        rasterizer=fake_rasterizer,
        vision_critic=always_reject_critic,
        enable_visual_check=True,
        settings=cfg,
    )
    assert fallback_outcomes[0].code is None
    assert fallback_outcomes[0].verified is False
    assert fallback_outcomes[0].fallback_no_animation is True
    assert fallback_outcomes[0].attempts == 2  # initial + 1 retry (`DEFAULT_MAX_FIXES == 1`)


async def test_dive_in_tiers_gentle_vs_animated_and_structured_logging(
    caplog: pytest.LogCaptureFixture,
) -> None:
    reset_explainer_state()
    assert classify_dive_animation_tier("part", None, "mitral-valve") == "gentle"
    assert classify_dive_animation_tier("question", "What is the xylem?", "xylem") == "gentle"
    assert (
        classify_dive_animation_tier(
            "question",
            "How do electrons flow step by step through the thylakoid transport chain?",
            None,
        )
        == "animated"
    )

    class FakeF13:
        async def draw(self, request: str, **kwargs: Any) -> DrawResult:
            _ = kwargs
            prepped_svg = sanitize_and_prepare_svg(LEAF_CROSS_SECTION_SVG, inject_carriers=True)
            return DrawResult(
                request=request,
                svg=prepped_svg,
                kind="diagram",
                parts=[Part(id=1, name="Xylem"), Part(id=2, name="Phloem")],
                labels=["Xylem"],
                bytes=len(prepped_svg),
                ms=120,
            )

        async def aclose(self) -> None:
            return None

    async def fake_tts(text: str, fmt: str = "wav", *, audience: str = "teen") -> SynthesizedSpeech:
        _ = (fmt, audience)
        words = text.split()
        return SynthesizedSpeech(
            audio=b"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00",
            duration=5.4,
            voice_id="voice-teen",
            format="wav",
            sample_rate=16000,
            timings=tuple(WordTiming(text=w, start_s=i * 0.25, stop_s=(i + 1) * 0.25) for i, w in enumerate(words[:16])),
        )

    async def fake_research(topic: str, **kwargs: Any) -> dict[str, Any]:
        _ = (topic, kwargs)
        return {
            "facts": [{"text": "Xylem vessels pull water upward by transpiration.", "source_url": "https://www.britannica.com/science/xylem"}],
            "sources": [{"url": "https://www.britannica.com/science/xylem", "title": "Xylem", "snippet": "Water transport tissue."}],
        }

    animator_invocations = 0

    async def fake_role_runner(name: str, payload: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        nonlocal animator_invocations
        _ = (payload, kwargs)
        if name == "svg-colorist":
            return {"data": {"assignments": []}, "ms": 5}
        if name == "explainer-planner":
            return {
                "data": {
                    "title": "Xylem Water Lift",
                    "summary": "How water rises up xylem vessels.",
                    "scenes": [
                        {
                            "title": "Xylem Conduit",
                            "f13_request": "plant leaf xylem cross section, labelled",
                            "narration": "Water molecules rise smoothly upward through the hollow xylem tubes.",
                            "animation_wish": "Move water droplets smoothly upward inside the xylem.",
                            "camera_hold": "full",
                            "focus_part": "xylem",
                            "zoom": 1.0,
                            "highlights": [],
                        }
                    ],
                },
                "ms": 40,
            }
        animator_invocations += 1
        return {
            "data": {
                "plan": [{"part_key": "xylem", "motion": "flow-along-path", "path": [[482, 490], [482, 200]], "why": "Water rises up xylem"}],
                "summary": "Water droplets flow upward along xylem",
                "code": """
                const dots = parts.filter((p) => p.part_key === "flow-dot-1");
                api.loop((t) => {
                  const u = (t % 4.0) / 4.0;
                  for (const d of dots) {
                    const wy = 490 - 290 * u;
                    api.set(d, { x: 482 - d.cx, y: wy - d.cy, opacity: 0.9 * Math.sin(Math.PI * u) });
                  }
                });
                """,
            },
            "ms": 55,
        }

    async def fake_skill_runner(name: str, payload: dict[str, Any]) -> dict[str, Any]:
        _ = name
        eligible = payload.get("eligible_boundaries") or []
        if eligible:
            return {"data": {"after_segment_id": eligible[0]["after_segment_id"], "at_end": False, "reason": "Ahead"}}
        return {"data": {"after_segment_id": None, "at_end": True, "reason": "End"}}

    class FakeAnimatedPool:
        async def acquire(self, lesson_id: str) -> Any:
            _ = lesson_id
            return type("_L", (), {"environment_id": "env-dive-1"})()

        async def run(self, lesson_id: str, files: dict[str, Any] | None = None, **kwargs: Any) -> SandboxRunResult:
            _ = (lesson_id, kwargs)
            plans_meta = json.loads((files or {}).get("plans.json") or "{}")
            out_lines = []
            idx = 0
            while f"scene_{idx}.svg" in (files or {}):
                meta_i = plans_meta.get(str(idx)) or {}
                mp = pytest.MonkeyPatch()
                mp.setenv("ANIM_LOCAL_SAMPLER", "1")
                try:
                    v = await sample_and_verify_plate_local(
                        (files or {})[f"scene_{idx}.svg"],
                        (files or {})[f"anim_{idx}.js"],
                        plan=parse_motion_plan(meta_i.get("plan")) or None,
                        strict_coherence=True,
                    )
                finally:
                    mp.undo()
                out_lines.append(f"__WD_ANIM_{idx}__:" + json.dumps(v))
                idx += 1
            out_lines.append(json.dumps({"ok": True}))
            return SandboxRunResult(stdout="\n".join(out_lines) + "\n", stderr="", exit_code=0, ms=60, exec_ms=12)

    caplog.set_level(logging.INFO, logger="app.jobs.build_explainer")

    # 1. Gentle tier (part click): skips sandbox animator, guarantees highlight pulse + camera push + gentle draw-on
    gentle_res = await build_explainer(
        "part",
        None,
        "aorta",
        {"scene_idx": 1, "t": 10.0},
        lesson_id="heart",
        job_id="job-gentle-1",
        f13_client=FakeF13(),  # type: ignore[arg-type]
        tts_fn=fake_tts,
        research_fn=fake_research,
        role_runner=fake_role_runner,
        skill_runner=fake_skill_runner,
        settings=Settings(_env_file=(), FLAG_REMOTE_SANDBOX=True, FLAG_RESEARCH=True),
        sandbox_pool=FakeAnimatedPool(),  # type: ignore[arg-type]
    )
    assert animator_invocations == 0
    assert len(gentle_res.segments) == 1
    g_seg = gentle_res.segments[0]
    assert g_seg.animation_code is None
    assert len(g_seg.highlights) >= 1
    assert g_seg.camera.push_to == "part:xylem"
    assert g_seg.camera.zoom >= 1.15
    tier_logs_g = [r for r in caplog.records if "build_explainer.animation_tier" in r.getMessage()]
    assert len(tier_logs_g) == 1
    assert "tier=gentle" in tier_logs_g[0].getMessage()
    assert "verified=True" in tier_logs_g[0].getMessage()

    # 2. Complex typed query -> animated tier -> runs sandbox-verified animator & logs tier=animated, verified=True
    caplog.clear()
    anim_res = await build_explainer(
        "question",
        "How does water flow upward step by step through the xylem vessels during transpiration?",
        None,
        {"scene_idx": 1, "t": 10.0},
        lesson_id="heart",
        job_id="job-animated-1",
        f13_client=FakeF13(),  # type: ignore[arg-type]
        tts_fn=fake_tts,
        research_fn=fake_research,
        role_runner=fake_role_runner,
        skill_runner=fake_skill_runner,
        settings=Settings(_env_file=(), FLAG_REMOTE_SANDBOX=True, FLAG_RESEARCH=True),
        sandbox_pool=FakeAnimatedPool(),  # type: ignore[arg-type]
    )
    assert animator_invocations == 1
    a_seg = anim_res.segments[0]
    assert a_seg.animation_code is not None and "api.loop" in a_seg.animation_code
    assert a_seg.animation is not None and a_seg.animation.status == "verified"
    tier_logs_a = [r for r in caplog.records if "build_explainer.animation_tier" in r.getMessage()]
    assert len(tier_logs_a) == 1
    assert "tier=animated" in tier_logs_a[0].getMessage()
    assert "verified=True" in tier_logs_a[0].getMessage()


async def test_all_three_demo_bundles_pass_strict_01s_coherence_offline() -> None:
    """Every regenerated demo segment (`solar-system` main, `heart` v2 main, `volcano` all, `photosynthesis` all) passes strict 0.1 s coherence."""
    from app.core.config import REPO_ROOT
    from app.routers.animate import AnimationCheckItem, verify_animations_local_node

    demo_root = REPO_ROOT / "apps" / "web" / "fixtures" / "demo"
    check_items: list[AnimationCheckItem] = []

    for demo_name, include_bonus in (
        ("solar-system", False),
        ("heart", False),
        ("volcano", True),
        ("photosynthesis", True),
    ):
        ddir = demo_root / demo_name
        lesson = json.loads((ddir / "lesson.json").read_text(encoding="utf-8"))
        explainers = json.loads((ddir / "explainers.json").read_text(encoding="utf-8"))

        svg_cache: dict[str, tuple[Any, list[Any]]] = {}

        def _get_meta(svg_rel: str) -> tuple[Any, list[Any]]:
            fname = svg_rel.rsplit("/", 1)[-1]
            if fname not in svg_cache:
                raw_svg = (ddir / "assets" / fname).read_text(encoding="utf-8")
                svg_cache[fname] = extract_svg_parts_and_viewbox(raw_svg)
            return svg_cache[fname]

        for seg in lesson["segments"]:
            assert seg["animation"]["status"] == "verified"
            vb, parts = _get_meta(seg["svg"])
            check_items.append(
                AnimationCheckItem(
                    id=f"{demo_name}-seg-{seg['idx']}",
                    code=seg["animation_code"],
                    view_box=vb,
                    parts=parts,
                    strict_coherence=True,
                )
            )

        if include_bonus:
            for exp_idx, exp in enumerate(explainers):
                for s_idx, bseg in enumerate(exp.get("segments") or []):
                    assert bseg["animation"]["status"] == "verified"
                    vb, parts = _get_meta(bseg["svg"])
                    check_items.append(
                        AnimationCheckItem(
                            id=f"{demo_name}-bonus-{exp_idx}-{s_idx}",
                            code=bseg["animation_code"],
                            view_box=vb,
                            parts=parts,
                            strict_coherence=True,
                        )
                    )

    assert len(check_items) >= 78
    outcomes = await verify_animations_local_node(check_items, timeout_s=20.0)
    failed = [o for o in outcomes if not o.ok]
    assert not failed, f"Demo animations failed strict 0.1s coherence check: {failed}"


async def test_security_default_flag_off_blocks_local_node_and_chrome_and_passes_good_animations(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Security regression (#157 review): with ANIM_LOCAL_SAMPLER off and NO local node/chrome,
    model-generated JS never runs in a local Node vm or local Chrome, and good animations still pass without fallback."""
    import base64
    import zlib
    import app.jobs.verify_animation as va_mod

    monkeypatch.delenv("ANIM_LOCAL_SAMPLER", raising=False)
    assert va_mod.is_local_sampler_enabled() is False

    # Simulate a production container with zero local node / chrome binaries and forbid subprocess.run!
    def _forbid_local_subprocess(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError(f"Forbidden local subprocess.run invoked in production path: {args!r}")

    monkeypatch.setattr(va_mod.subprocess, "run", _forbid_local_subprocess)
    monkeypatch.setattr(va_mod.shutil, "which", lambda _name: None)
    monkeypatch.setattr(va_mod, "_find_local_chrome_binary", lambda: None)
    monkeypatch.setattr(va_mod, "screen_animation_acorn_async", lambda _code: asyncio.sleep(0, result=None))

    # 1. Direct call to `sample_and_verify_plate_local` must refuse immediately without spawning Node
    direct = await sample_and_verify_plate_local(
        LEAF_CROSS_SECTION_SVG,
        'api.loop((t) => { api.set(parts, { opacity: 0.9 }); });',
    )
    assert direct["ok"] is False
    assert "ANIM_LOCAL_SAMPLER" in str(direct.get("error", ""))

    # 2. `write_and_verify_animations` with visual check ON, ANIM_LOCAL_SAMPLER OFF, and NO renderer available:
    #    0.1s sampler + sheet_z64 run in the remote sandbox, remote Chrome is unavailable -> relies on 0.1s verifier & PASSES!
    sheet_raw = '<!doctype html><html><body><script>alert(1)</script><svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="10"/></svg></body></html>'
    sheet_z64 = base64.b64encode(zlib.compress(sheet_raw.encode("utf-8"))).decode("ascii")

    class ProductionRemotePoolNoChrome:
        def __init__(self) -> None:
            self.cmds: list[str] = []

        async def run(self, lesson_id: str, files: dict[str, Any] | None = None, cmd: str = "", **kwargs: Any) -> SandboxRunResult:
            _ = (lesson_id, kwargs)
            self.cmds.append(cmd)
            if "sheet.html" in (files or {}):
                # Verify <script> was stripped before sending static HTML to remote Chrome, and simulate missing Chrome
                assert "<script" not in str((files or {})["sheet.html"]).lower()
                return SandboxRunResult(stdout="", stderr="google-chrome: not found", exit_code=127, ms=30, exec_ms=5)
            plans_meta = json.loads((files or {})["plans.json"])
            assert plans_meta["0"]["build_sheet"] is True
            stdout = f'__WD_ANIM_0__:{json.dumps({"ok": True, "mutations": 42, "sheet_z64": sheet_z64})}\n{{"ok":true}}\n'
            return SandboxRunResult(stdout=stdout, stderr="", exit_code=0, ms=90, exec_ms=15)

    good_code = """
    const guards = parts.filter((p) => p.part_key === "guard-cell");
    api.loop((t) => {
      const u = (t % 4.0) / 4.0;
      const gap = 0.5 - 0.5 * Math.cos(Math.PI * 2 * u);
      for (const g of guards) {
        api.set(g, { scaleX: 1 + 0.05 * gap, about: [500, 595] });
      }
    });
    """

    async def role_runner_good(name: str, payload: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        _ = (name, payload, kwargs)
        return {
            "data": {
                "plan": [{"part_key": "guard-cell", "motion": "hinge-open-close", "pivot": [500, 595], "why": "Guard cells open stoma"}],
                "summary": "Guard cells open and close the stoma",
                "code": good_code,
            },
            "ms": 80,
        }

    pool = ProductionRemotePoolNoChrome()
    cfg = Settings(_env_file=(), FLAG_REMOTE_SANDBOX=True, GEMINI_API_KEY="stub-key")
    res = await write_and_verify_animations(
        "prod-sec-test",
        [AnimationSpec(svg=LEAF_CROSS_SECTION_SVG, wish="Open stoma", narration="Guard cells open the stoma.")],
        pool=pool,  # type: ignore[arg-type]
        role_runner=role_runner_good,
        enable_visual_check=True,
        settings=cfg,
    )
    assert len(res) == 1
    assert res[0].verified is True
    assert res[0].fallback_no_animation is False
    assert res[0].code is not None and "guard-cell" in res[0].code
    assert len(pool.cmds) == 2  # 1) verify_batch.mjs + check_dom.mjs in remote sandbox, 2) remote Chrome attempt in sandbox


