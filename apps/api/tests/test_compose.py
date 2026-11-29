"""Unit and pipeline integration tests for `compose.py`, backdrops, and multi-drawing plates (#140)."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
import re
import subprocess
import time
from typing import Any
import xml.etree.ElementTree as ET

import pytest

from app.core.config import REPO_ROOT, Settings
from app.jobs.build_lesson import (
    LESSON_STORE,
    PipelineDeps,
    SupabaseBridge,
    WarmSandboxAdapter,
    extract_svg_metadata,
    run_build_lesson,
    sanitize_svg,
)
from app.jobs.lanes import LessonLanes, PriorityLane
from app.models import LessonCreateRequest
from app.services.compose import (
    BACKDROP_PALETTE,
    BACKDROP_TOKENS,
    BACKGROUND_DRAWING_OPACITY,
    ComposedDrawingInput,
    apply_backdrop,
    compose_plate,
    infer_backdrop,
    normalize_scene_drawings,
    resolve_backdrop_token,
)
from app.services.f13 import DrawResult, F13Error, Part
from app.services.gradium import SynthesizedSpeech, WordTiming
from app.services.tavily import ResearchOutput

MAIN_LEAF_SVG = """\
<svg xmlns="http://www.w3.org/2000/svg" viewBox="-300 -200 600 400" width="600" height="400">
  <title id="ti-leaf-title">Plant leaf</title>
  <defs><clipPath id="gp-clip-0"><rect x="-300" y="-200" width="600" height="400"/></clipPath></defs>
  <rect x="-300" y="-200" width="600" height="400" fill="#ffffff" data-role="background"/>
  <g data-part="leaf-blade" clip-path="url(#gp-clip-0)"><!--Leaf blade-->
    <path d="M-180 0 C-120 -110 120 -110 180 0 C120 110 -120 110 -180 0 Z" fill="#e8f5e9" stroke="#000000" stroke-width="2"/>
  </g>
  <g data-part="chloroplast"><!--Chloroplast-->
    <ellipse cx="20" cy="-10" rx="42" ry="24" fill="#c8e6c9" stroke="#000000" stroke-width="2"/>
  </g>
  <g data-label="leaf-blade">
    <circle cx="-100" cy="-40" r="3" fill="#000000"/>
    <line x1="-100" y1="-40" x2="-210" y2="-90" stroke="#000000" stroke-width="1"/>
    <text x="-215" y="-94" data-role="label" text-anchor="end">Leaf blade</text>
  </g>
  <g data-label="chloroplast">
    <circle cx="20" cy="-10" r="3" fill="#000000"/>
    <line x1="20" y1="-10" x2="150" y2="-70" stroke="#000000" stroke-width="1"/>
    <text x="155" y="-74" data-role="label">Chloroplast</text>
  </g>
</svg>"""

SUPPORT_SUN_SVG = """\
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <title id="ti-leaf-title">Shining sun</title>
  <defs><clipPath id="gp-clip-0"><rect x="0" y="0" width="1024" height="1024"/></clipPath></defs>
  <rect x="0" y="0" width="1024" height="1024" fill="#ffffff" data-role="background"/>
  <g id="component-1" clip-path="url(#gp-clip-0)"><!--sun core-->
    <circle cx="512" cy="512" r="220" fill="#fde047" stroke="#000000" stroke-width="6"/>
  </g>
  <g id="component-2"><!--sun rays-->
    <path d="M512 120 L512 240 M512 784 L512 904 M120 512 L240 512 M784 512 L904 512" stroke="#f59e0b" stroke-width="16"/>
  </g>
</svg>"""

SUPPORT_WATER_SVG = """\
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <rect x="0" y="0" width="1024" height="1024" fill="#ffffff" data-role="background"/>
  <g id="component-1"><!--droplet-->
    <path d="M512 160 C680 420 760 560 760 680 C760 816 648 910 512 910 C376 910 264 816 264 680 C264 560 344 420 512 160 Z" fill="#60a5fa" stroke="#000000" stroke-width="6"/>
  </g>
</svg>"""

BG_HILLS_SVG = """\
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 512" width="1024" height="512">
  <rect x="0" y="0" width="1024" height="512" fill="#ffffff" data-role="background"/>
  <g id="component-1"><!--distant hills-->
    <path d="M0 420 Q260 220 520 380 T1024 340 L1024 512 L0 512 Z" fill="#d6d3d1" stroke="#57534e" stroke-width="3"/>
  </g>
</svg>"""


def _collect_all_xml_ids(svg_text: str) -> list[str]:
    root = ET.fromstring(svg_text)
    ids: list[str] = []
    for elem in root.iter():
        val = elem.attrib.get("id")
        if val is not None:
            ids.append(val)
    return ids


@pytest.mark.parametrize("token", BACKDROP_TOKENS)
def test_all_fixed_backdrop_tokens_emit_valid_gradient_rect_and_strip_f13_white_bg(
    token: str,
) -> None:
    out_svg = apply_backdrop(MAIN_LEAF_SVG, backdrop=token, scene_title="Leaf Structure")
    root = ET.fromstring(out_svg)
    assert root.attrib.get("data-backdrop") == token

    # F13's opaque white `<rect data-role="background">` must be stripped
    assert 'data-role="background"' not in out_svg

    # Full-viewBox `<rect data-role="backdrop">` with palette gradient sits behind `<g id="d-main-1">`
    backdrop_pos = out_svg.find('data-role="backdrop"')
    main_pos = out_svg.find('id="d-main-1"')
    assert backdrop_pos > 0 and main_pos > backdrop_pos

    top_hex, mid_hex, bottom_hex = BACKDROP_PALETTE[token]  # type: ignore[index]
    assert top_hex in out_svg
    assert mid_hex in out_svg
    assert bottom_hex in out_svg
    assert f'id="component-backdrop-{token}"' in out_svg

    ids = _collect_all_xml_ids(out_svg)
    assert len(ids) == len(set(ids)), f"Duplicate XML IDs in single plate: {ids}"


def test_backdrop_never_accepts_model_supplied_raw_colors_or_injections() -> None:
    malicious_inputs = [
        "#ff00ff",
        "rgb(255, 0, 0)",
        "url(https://evil.example/bg.svg)",
        "sky; transform: scale(9)",
        "<script>alert(1)</script>",
    ]
    for raw in malicious_inputs:
        tok = resolve_backdrop_token(raw, title="Volcano Crater", request="volcano, labelled")
        assert tok == "lava"
        svg = apply_backdrop(MAIN_LEAF_SVG, backdrop=raw, scene_title="Volcano Crater")
        assert raw not in svg
        assert "evil.example" not in svg
        assert "<script" not in svg.lower()

    assert infer_backdrop(title="Solar System Orbits") == "space"
    assert infer_backdrop(title="City Traffic Flow") == "city"
    assert infer_backdrop(title="Ocean Currents") == "water"
    assert infer_backdrop(title="Plant Roots Underground") == "soil"
    assert infer_backdrop(title="Lithium Battery Circuit") == "lab"
    assert infer_backdrop(title="Right Triangle Proof") == "paper"


def test_compose_three_drawings_keeps_ids_unique_parts_addressable_and_background_dimmed() -> None:
    leaf_dr = DrawResult(
        request="cross-section of a green leaf, labelled",
        svg=MAIN_LEAF_SVG,
        kind="diagram",
        labels=["Leaf blade", "Chloroplast"],
        ms=620,
    )
    sun_dr = DrawResult(
        request="the shining sun with rays",
        svg=SUPPORT_SUN_SVG,
        kind="drawing",
        parts=[Part(1, "sun core"), Part(2, "sun rays")],
        ms=910,
    )
    water_dr = DrawResult(
        request="a blue water droplet",
        svg=SUPPORT_WATER_SVG,
        kind="drawing",
        parts=[Part(1, "droplet")],
        ms=840,
    )

    plate = compose_plate(
        [
            ComposedDrawingInput(
                svg=MAIN_LEAF_SVG,
                role="main",
                request=leaf_dr.request,
                place="center",
                scale=1.0,
                draw_result=leaf_dr,
            ),
            ComposedDrawingInput(
                svg=SUPPORT_SUN_SVG,
                role="support",
                request=sun_dr.request,
                place="left",
                scale=0.45,
                draw_result=sun_dr,
            ),
            ComposedDrawingInput(
                svg=SUPPORT_WATER_SVG,
                role="support",
                request=water_dr.request,
                place="right",
                scale=0.4,
                draw_result=water_dr,
            ),
        ],
        backdrop="sky",
        scene_title="Photosynthesis Inputs",
    )

    assert plate.backdrop == "sky"
    assert plate.view_box == (0.0, 0.0, 960.0, 540.0)
    assert len(plate.drawings) == 3
    assert [d.group_id for d in plate.drawings] == ["d-main-1", "d-support-1", "d-support-2"]

    # Every `<g id="d-<role>-<n>" transform="translate(..) scale(..)">` exists
    for gid in ("d-main-1", "d-support-1", "d-support-2"):
        assert re.search(
            rf'<g id="{gid}"[^>]*transform="translate\([^)]+\) scale\([^)]+\)"',
            plate.svg,
        ), f"Missing transform group {gid}"

    # Left / Center / Right placements do not sit at the same X coordinate
    xs = [d.placed_box[0] + d.placed_box[2] / 2.0 for d in plate.drawings]
    assert xs[1] < xs[0] < xs[2], f"Expected left < center < right centers, got {xs}"

    # Every XML `id` across `<defs>`, `<g id="d-...">`, and `<g id="component-N">` is unique
    ids = _collect_all_xml_ids(plate.svg)
    assert len(ids) == len(set(ids)), f"Duplicate IDs found: {ids}"

    # Colliding clip-path IDs (`gp-clip-0`) from leaf & sun were namespaced cleanly
    assert "component-d-main-1-gp-clip-0" in plate.svg
    assert "component-d-support-1-gp-clip-0" in plate.svg

    # Metadata extraction exposes both `d-support-1` / `d-support-2` whole-drawing targets and main parts
    meta = extract_svg_metadata(
        plate.svg,
        plate.draw_result,
        english_draw_result=plate.english_draw_result,
    )
    anim_keys = {p.part_key for p in meta.anim_parts}
    assert "d-support-1" in anim_keys
    assert "d-support-2" in anim_keys
    assert "d-main-1-chloroplast" in anim_keys
    assert "d-main-1-leaf-blade" in anim_keys

    # Also test `background` role z-order and reduced opacity
    bg_plate = compose_plate(
        [
            ComposedDrawingInput(svg=MAIN_LEAF_SVG, role="main", request="leaf, labelled", place="center"),
            ComposedDrawingInput(svg=BG_HILLS_SVG, role="background", request="distant hills", place="background"),
        ],
        backdrop="soil",
    )
    bg_pos = bg_plate.svg.find('id="d-background-1"')
    fg_pos = bg_plate.svg.find('id="d-main-1"')
    assert 0 < bg_pos < fg_pos, "Background drawing must render behind d-main-1"
    assert f'opacity="{BACKGROUND_DRAWING_OPACITY:g}"' in bg_plate.svg


def test_normalize_scene_drawings_caps_at_three_and_guarantees_main() -> None:
    specs = normalize_scene_drawings(
        [
            {"role": "support", "request": "car", "place": "left", "scale": 0.4},
            {"role": "support", "request": "tree", "place": "right", "scale": 0.5},
            {"role": "support", "request": "sun", "place": "inset", "scale": 0.3},
            {"role": "support", "request": "fourth extra", "place": "center", "scale": 0.5},
        ],
        fallback_request="city street, labelled",
    )
    assert len(specs) == 3
    assert specs[0].role == "main"
    assert [s.request for s in specs] == ["car", "tree", "sun"]


def _resolve_web_package_json() -> Path | None:
    candidates = [
        REPO_ROOT / "apps" / "web" / "package.json",
        REPO_ROOT.parent.parent / "apps" / "web" / "package.json",
        REPO_ROOT.parent.parent / "deploy" / "live-web" / "package.json",
    ]
    for pkg in candidates:
        nm = pkg.parent / "node_modules"
        if (nm / "dompurify").exists() and (nm / "jsdom").exists():
            return pkg
    return None


def test_composed_svg_passes_web_dompurify_sanitizer_and_keeps_parts_clickable() -> None:
    """Verify against the real `apps/web` DOMPurify + jsdom SVG sanitizer and clickable label/part contract."""
    web_pkg = _resolve_web_package_json()
    if web_pkg is None:
        pytest.skip("apps/web node_modules (dompurify + jsdom) not installed")

    untrusted_main = (
        MAIN_LEAF_SVG.replace(
            "</svg>",
            '<script>window.pwned=1</script><foreignObject><div>bad</div></foreignObject>'
            '<g data-part="stoma" onclick="alert(1)"><circle cx="0" cy="40" r="8" href="javascript:evil()"/></g></svg>',
        )
    )
    plate = compose_plate(
        [
            ComposedDrawingInput(svg=untrusted_main, role="main", request="plant leaf, labelled", place="center"),
            ComposedDrawingInput(svg=SUPPORT_SUN_SVG, role="support", request="shining sun", place="left", scale=0.45),
            ComposedDrawingInput(svg=MAIN_LEAF_SVG, role="support", request="second leaf", place="right", scale=0.5),
        ],
        backdrop="sky",
        scene_title="Leaf and Sun",
    )
    server_clean = sanitize_svg(plate.svg)

    node_check = r"""
import { createRequire } from "node:module";
import fs from "node:fs";

const require = createRequire(process.argv[1]);
const { JSDOM } = require("jsdom");
const createDOMPurify = require("dompurify");

const rawSvg = fs.readFileSync(0, "utf8");
const dom = new JSDOM("<!doctype html><html><body></body></html>");
const win = dom.window;
const DOMPurify = createDOMPurify(win);

const FORBIDDEN_SVG_TAGS = [
  "script", "foreignobject", "foreignObject", "iframe", "object", "embed",
  "a", "audio", "video", "form", "input", "textarea", "button", "link",
  "meta", "base", "style", "animate", "animatemotion", "animatetransform",
  "animatecolor", "set",
];
const EXTRA_ALLOWED_ATTR = [
  "viewBox", "preserveAspectRatio", "role", "aria-label", "aria-labelledby",
  "aria-describedby", "aria-hidden", "data-label", "data-labels", "data-part",
  "data-role", "vector-effect", "dominant-baseline", "text-anchor",
  "font-family", "font-size", "font-weight", "letter-spacing",
];

const clean = DOMPurify.sanitize(rawSvg, {
  USE_PROFILES: { svg: true, svgFilters: true },
  FORBID_TAGS: FORBIDDEN_SVG_TAGS,
  ADD_ATTR: EXTRA_ALLOWED_ATTR,
  ALLOW_DATA_ATTR: true,
  ALLOW_UNKNOWN_PROTOCOLS: false,
  RETURN_DOM: false,
});

const doc = new win.DOMParser().parseFromString(clean, "image/svg+xml");
const svg = doc.documentElement;
if (!svg || svg.nodeName.toLowerCase() !== "svg" || doc.querySelector("parsererror")) {
  throw new Error("Sanitized SVG failed XML parsing");
}

// Mirror hardenSvgTree url() / href checks from apps/web/lib/svg-sanitize.ts
for (const el of [svg, ...svg.querySelectorAll("*")]) {
  for (const attr of [...el.attributes]) {
    const val = attr.value.trim();
    if (/url\s*\(/i.test(val) && !/^url\(\s*['"]?#[a-zA-Z0-9_-]+['"]?\s*\)$/i.test(val)) {
      el.removeAttribute(attr.name);
    }
  }
}

const allIds = [...svg.querySelectorAll("[id]")].map((el) => el.getAttribute("id"));
const uniqueIds = new Set(allIds);
const backdropRect = svg.querySelector('rect[data-role="backdrop"]');
const gradEl = svg.querySelector('linearGradient[id^="component-backdrop-"]');
const drawingGroups = [...svg.querySelectorAll('g[id^="d-"]')].map((g) => g.getAttribute("id"));
const labelSlugs = new Set([...svg.querySelectorAll("g[data-label]")].map((g) => g.getAttribute("data-label")));

// Verify clickable part->label resolution (`probeLabelAtPointer` contract in svg-stage.ts)
const clickableSlugs = [];
for (const partG of svg.querySelectorAll("g[data-part]")) {
  const slug = partG.getAttribute("data-part");
  if (labelSlugs.has(slug)) {
    clickableSlugs.push(slug);
  }
}

process.stdout.write(JSON.stringify({
  idCount: allIds.length,
  uniqueIdCount: uniqueIds.size,
  hasBackdropRect: Boolean(backdropRect && backdropRect.getAttribute("fill")?.startsWith("url(#component-backdrop-")),
  hasGradientDef: Boolean(gradEl),
  drawingGroups,
  clickableSlugs: [...new Set(clickableSlugs)],
  hasScript: Boolean(svg.querySelector("script, foreignObject")),
  hasOnclick: clean.includes("onclick"),
  hasJsHref: clean.includes("javascript:"),
}));
"""
    proc = subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            node_check,
            str(web_pkg),
        ],
        input=server_clean.encode("utf-8"),
        capture_output=True,
        timeout=10,
        check=True,
    )
    verdict = json.loads(proc.stdout.decode("utf-8"))
    assert verdict["idCount"] == verdict["uniqueIdCount"]
    assert verdict["hasBackdropRect"] is True
    assert verdict["hasGradientDef"] is True
    assert verdict["drawingGroups"] == ["d-main-1", "d-support-1", "d-support-2"]
    assert "d-main-1-chloroplast" in verdict["clickableSlugs"]
    assert "d-main-1-leaf-blade" in verdict["clickableSlugs"]
    assert "d-support-1" in verdict["clickableSlugs"]
    assert "d-support-2-chloroplast" in verdict["clickableSlugs"]
    assert verdict["hasScript"] is False
    assert verdict["hasOnclick"] is False
    assert verdict["hasJsHref"] is False


def test_composed_plate_preserves_backdrop_and_comments_under_xml_colorist_pass() -> None:
    """Ensure composed plates keep backdrop gradient, comments, and `d-support-*` targets when passed through an ElementTree colorist step (#139/#150) before animation."""
    import xml.etree.ElementTree as ET

    plate = compose_plate(
        [
            ComposedDrawingInput(svg=MAIN_LEAF_SVG, role="main", request="cross-section of a green leaf, labelled", place="center", scale=1.0),
            ComposedDrawingInput(svg=SUPPORT_SUN_SVG, role="support", request="a yellow sun", place="left", scale=0.45),
            ComposedDrawingInput(svg=SUPPORT_WATER_SVG, role="support", request="a blue water drop", place="right", scale=0.40),
        ],
        backdrop="sky",
        scene_title="Sunlight and Water Fueling the Leaf",
    )
    sanitized = sanitize_svg(plate.svg)
    parser = ET.XMLParser(target=ET.TreeBuilder(insert_comments=True))
    root = ET.fromstring(sanitized, parser=parser)
    for el in root.iter():
        if isinstance(el.tag, str) and "style" in el.attrib:
            del el.attrib["style"]
    post_colorist_svg = ET.tostring(root, encoding="unicode")

    assert 'data-role="backdrop"' in post_colorist_svg
    assert 'id="component-backdrop-sky"' in post_colorist_svg
    assert 'fill="url(#component-backdrop-sky)"' in post_colorist_svg
    assert 'id="d-main-1"' in post_colorist_svg
    assert 'id="d-support-1"' in post_colorist_svg
    assert 'id="d-support-2"' in post_colorist_svg

    meta = extract_svg_metadata(post_colorist_svg, plate.draw_result, english_draw_result=plate.english_draw_result)
    part_keys = {p.part_key for p in meta.anim_parts}
    assert "d-support-1" in part_keys
    assert "d-support-2" in part_keys
    assert "d-main-1-chloroplast" in part_keys


def _make_storyboard_and_plan(*, scene2_drawings: list[dict[str, Any]]) -> tuple[dict[str, Any], dict[str, Any]]:
    scene_defs = [
        (
            "Overview: Green Plant in Sunlight",
            "See how a green plant captures sunlight and water.",
            "green plant in sunlight, labelled",
            "sky",
            "30 cm",
            "leaf-blade",
            "zoom_dive",
            "leaf-blade",
            "Leaf blade",
            "Broad surface that captures sunlight.",
        ),
        (
            "Core Parts: Inside the Leaf Cross-Section",
            "Explore leaf layers where air and water meet.",
            "cross-section of a green leaf, labelled",
            "cell-interior",
            "1 mm",
            "chloroplast",
            "zoom_dive",
            "chloroplast",
            "Chloroplast",
            "Organelle that drives photosynthesis.",
        ),
        (
            "Inputs: Sunlight and Water Fueling the Leaf",
            "Watch light from the sun and water droplets enter the leaf.",
            "cross-section of a green leaf, labelled",
            "sky",
            "0.5 mm",
            "chloroplast",
            "step_reveal",
            "chloroplast",
            "Chloroplast",
            "Receives solar photons and water.",
        ),
        (
            "Mechanism: Inside the Chloroplast Stacks",
            "Inspect grana stacks and stroma fluid inside a chloroplast.",
            "chloroplast organelle structure, labelled",
            "cell-interior",
            "5 um",
            "thylakoid",
            "zoom_dive",
            "thylakoid",
            "Thylakoid",
            "Membrane disc containing chlorophyll.",
        ),
        (
            "How It Works: Light Reactions Charge ATP",
            "Split water molecules to release oxygen and charge ATP.",
            "thylakoid membrane light reactions, labelled",
            "cell-interior",
            "20 nm",
            "atp-synthase",
            "step_reveal",
            "atp-synthase",
            "ATP synthase",
            "Spins to generate cellular energy.",
        ),
        (
            "Recap: Calvin Cycle Builds Glucose Sugar",
            "Combine carbon dioxide and ATP to synthesize glucose sugar.",
            "calvin cycle sugar synthesis, labelled",
            "lab",
            "10 nm",
            "",
            "fade",
            "glucose-output",
            "Glucose output",
            "Energy-rich sugar fueling the plant.",
        ),
    ]
    outline = []
    plan_scenes = []
    plan_segments = []
    for idx, (title, goal, req, bdrop, scale, dive, trans, pkey, pname, pnote) in enumerate(scene_defs):
        oi: dict[str, Any] = {
            "scene_idx": idx,
            "title": title,
            "goal": goal,
            "f13_request": req,
            "f13_kind": "diagram",
            "backdrop": bdrop,
            "scale": scale,
            "dive_into": dive,
            "transition": trans,
        }
        if idx == 2:
            oi["drawings"] = scene2_drawings
        outline.append(oi)

        plan_scenes.append(
            {
                "idx": idx,
                "title": title,
                "f13_request": req,
                "f13_kind": "diagram",
                "f13_labels": False,
                "scale": scale,
                "dive_into": dive,
                "transition": trans,
                "parts": [{"part_key": pkey, "name": pname, "note": pnote}],
            }
        )
        plan_segments.append(
            {
                "id": f"seg-{idx}",
                "idx": idx,
                "scene": idx,
                "start_ms": idx * 6000,
                "duration_ms": 6000,
                "narration": f"{goal} Key structure: {pname}.",
                "animation_wish": (
                    "Move light from the sun and water toward the leaf."
                    if idx == 2
                    else f"Gently pulse {pname.lower()}."
                ),
                "camera": {
                    "hold": "full",
                    "push_to": f"part:{dive}" if dive else "",
                    "dive_at_end": bool(dive and trans == "zoom_dive"),
                    "zoom": 1.2 if dive else 1.05,
                    "transition": trans,
                },
                "highlights": [{"part": pkey, "at": 1200, "duration_ms": 1200}],
            }
        )

    storyboard = {
        "title": "How Leaves Make Food",
        "audience": "teen",
        "outline": outline,
        "first_segment": {
            "id": "seg-0",
            "idx": 0,
            "scene": 0,
            "duration_s": 6.0,
            "f13_request": "green plant in sunlight, labelled",
            "f13_kind": "diagram",
            "backdrop": "sky",
            "narration": "Sunlight warms every leaf on this plant. Let's dive into the leaf blade.",
            "animation_wish": "Gently sway the leaf blade in warm light.",
            "camera": {
                "hold": "full",
                "push_to": "part:leaf-blade",
                "dive_at_end": True,
                "zoom": 1.2,
                "transition": "zoom_dive",
            },
            "highlights": [{"part": "leaf-blade", "at_ms": 1500, "duration_ms": 1200}],
        },
    }
    plan = {
        "title": "How Leaves Make Food",
        "audience": "teen",
        "language": "en",
        "complexity": "medium",
        "outro": "Leaves turn sunlight and water into energy-rich sugar.",
        "scenes": plan_scenes,
        "segments": plan_segments,
        "checkpoints": [],
    }
    return storyboard, plan


async def test_build_lesson_composes_parallel_drawings_and_falls_back_on_failed_or_slow_support() -> None:
    LESSON_STORE.clear()
    cfg = Settings(
        _env_file=(),
        GEMINI_API_KEY="",
        ESPRESSO_API_KEY="test-f13",
        GRADIUM_API_KEY="test-gradium",
        TAVILY_API_KEY="",
        SUPABASE_URL="",
        SUPABASE_ANON_KEY="",
        SUPABASE_SERVICE_ROLE_KEY="",
        FLAG_REMOTE_SANDBOX=False,
        FLAG_RESEARCH=False,
    )

    scene2_drawings = [
        {"role": "main", "request": "cross-section of a green leaf, labelled", "place": "center", "scale": 1.0},
        {"role": "support", "request": "the shining sun with rays", "place": "left", "scale": 0.45},
        {"role": "support", "request": "a blue water droplet", "place": "right", "scale": 0.4},
    ]
    storyboard, plan = _make_storyboard_and_plan(scene2_drawings=scene2_drawings)

    seen_wishes: dict[int, tuple[str, set[str]]] = {}
    f13_call_times: list[tuple[str, float]] = []

    async def fake_run_skill(name: str, payload: Any, **kwargs: Any) -> dict[str, Any]:
        if name == "storyboard":
            return storyboard
        if name == "lesson-planner":
            return plan
        return {"segments": [{"narration": "Inside the leaf.", "focus_parts": ["chloroplast"], "estimated_duration_s": 6.0}]}

    async def fake_research(*args: Any, **kwargs: Any) -> ResearchOutput:
        return ResearchOutput(facts=[], sources=[], ms=0, credits=0.0)

    fake_wav = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\xbb\x00\x00\x00\x77\x01\x00\x02\x00\x10\x00data\x00\x00\x00\x00"

    async def fake_tts(text: str, **kwargs: Any) -> SynthesizedSpeech:
        return SynthesizedSpeech(
            audio=fake_wav,
            duration=6.0,
            voice_id="test-voice",
            format="wav",
            timings=(WordTiming("Leaf", 0.1, 0.5),),
        )

    async def fake_animate(*, wish: str, svg_meta: Any, previous: Any = None) -> dict[str, Any]:
        seen_wishes[len(seen_wishes)] = (wish, {p.part_key for p in svg_meta.anim_parts})
        return {
            "summary": "Moves support sun and pulses leaf",
            "code": 'const s = api.byName("d-support-1"); const t0 = s.length ? s : api.root; api.loop((t) => { api.set(t0, { scale: 1 + 0.04 * api.wave(t, 2) }); });',
            "model": "gemini-4-hydrogen",
        }

    # 1. Happy path: 3 drawings succeed in parallel within rate-paced lane
    async def f13_all_ok(req: str, *, labels: bool = False, language: str = "en") -> DrawResult:
        f13_call_times.append((req, time.monotonic()))
        await asyncio.sleep(0.02)
        if "shining sun" in req:
            return DrawResult(request=req, svg=SUPPORT_SUN_SVG, kind="drawing", parts=[Part(1, "sun core")], ms=20)
        if "water droplet" in req:
            return DrawResult(request=req, svg=SUPPORT_WATER_SVG, kind="drawing", parts=[Part(1, "droplet")], ms=20)
        return DrawResult(request=req, svg=MAIN_LEAF_SVG, kind="diagram", labels=["Leaf blade", "Chloroplast"], ms=20)

    lanes_ok = LessonLanes(f13_concurrency=4, f13_min_interval_s=0.03)
    deps_ok = PipelineDeps(
        run_skill_fn=fake_run_skill,
        research_fn=fake_research,
        f13_draw_fn=f13_all_ok,
        tts_fn=fake_tts,
        animate_fn=fake_animate,
        sandbox=WarmSandboxAdapter(),
        supabase=SupabaseBridge(cfg),
        lanes=lanes_ok,
        planner_hedge_delay_s=0.05,
        pre_synthesize_part_notes=False,
    )
    lesson_ok = await run_build_lesson(
        "lesson-multi-ok",
        "job-multi-ok",
        LessonCreateRequest(prompt="How do plants make food?", audience="teen", language="en"),
        owner_id="user-1",
        settings=cfg,
        deps=deps_ok,
    )
    assert len(lesson_ok.scenes) == 6
    expected_backdrops = ("sky", "cell-interior", "sky", "cell-interior", "cell-interior", "lab")
    for sc_idx, exp_bdrop in enumerate(expected_backdrops):
        asset = LESSON_STORE.get_asset("lesson-multi-ok", f"scenes/{sc_idx}.svg")
        assert asset is not None
        svg_str = asset[0].decode("utf-8")
        assert 'data-role="backdrop"' in svg_str
        assert f'data-backdrop="{exp_bdrop}"' in svg_str
    s2_svg = LESSON_STORE.get_asset("lesson-multi-ok", "scenes/2.svg")[0].decode("utf-8")  # type: ignore[index]
    assert 'id="d-main-1"' in s2_svg
    assert 'id="d-support-1"' in s2_svg
    assert 'id="d-support-2"' in s2_svg
    assert any("d-support-1" in pkeys and "d-support-1" in w for w, pkeys in seen_wishes.values())

    # Check F13 start spacing respected `min_interval_s` (7 unique requests across 6 scenes; scene 1 & 2 share cached main leaf)
    starts = sorted(ts for _, ts in f13_call_times)
    assert len(starts) == 7
    for a, b in zip(starts, starts[1:]):
        assert (b - a) >= 0.02

    # 2. Failure & slow-support fallback: sun raises F13Error, water exceeds support_draw_budget_s -> ships main + backdrop!
    async def f13_sup_fails_and_slows(req: str, *, labels: bool = False, language: str = "en") -> DrawResult:
        if "shining sun" in req:
            raise F13Error("generation_failed", "F13 transient error on support sun", status=502)
        if "water droplet" in req:
            await asyncio.sleep(0.5)
            return DrawResult(request=req, svg=SUPPORT_WATER_SVG, kind="drawing", parts=[Part(1, "droplet")], ms=500)
        return DrawResult(request=req, svg=MAIN_LEAF_SVG, kind="diagram", labels=["Leaf blade", "Chloroplast"], ms=15)

    lanes_fb = LessonLanes(f13_concurrency=4, f13_min_interval_s=0.0)
    deps_fb = PipelineDeps(
        run_skill_fn=fake_run_skill,
        research_fn=fake_research,
        f13_draw_fn=f13_sup_fails_and_slows,
        tts_fn=fake_tts,
        animate_fn=fake_animate,
        sandbox=WarmSandboxAdapter(),
        supabase=SupabaseBridge(cfg),
        lanes=lanes_fb,
        planner_hedge_delay_s=0.05,
        pre_synthesize_part_notes=False,
        support_draw_budget_s=0.06,
    )
    lesson_fb = await run_build_lesson(
        "lesson-multi-fb",
        "job-multi-fb",
        LessonCreateRequest(prompt="How do plants make food?", audience="teen", language="en"),
        owner_id="user-1",
        settings=cfg,
        deps=deps_fb,
    )
    assert lesson_fb.status == "ready"
    s2_fb_svg = LESSON_STORE.get_asset("lesson-multi-fb", "scenes/2.svg")[0].decode("utf-8")  # type: ignore[index]
    assert 'data-role="backdrop"' in s2_fb_svg
    assert 'data-backdrop="sky"' in s2_fb_svg
    assert 'id="d-main-1"' in s2_fb_svg
    assert 'id="d-support-1"' not in s2_fb_svg
    assert 'id="d-support-2"' not in s2_fb_svg
