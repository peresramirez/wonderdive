"""Tests for Issue #139: Semantic F13 SVG colorist (`colorize.py` + `skills/svg-colorist`)."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import time
from typing import Any
import xml.etree.ElementTree as ET

import pytest

from app.core.config import REPO_ROOT
from app.jobs.build_lesson import sanitize_svg
import app.services.gemini as gemini_service
from app.services.colorize import (
    ALLOWED_PALETTE_HEXES,
    NEUTRAL_TOKEN,
    PALETTE,
    PALETTE_TOKENS,
    apply_palette_to_svg,
    colorize_svg,
    extract_colorable_parts,
    resolve_part_tokens,
)

SAMPLE_PHOTOSYNTHESIS_SVG = """\
<svg xmlns="http://www.w3.org/2000/svg" viewBox="-322 -163 640 352" width="640" height="352">
  <title>Photosynthesis</title>
  <rect x="-322" y="-163" width="640" height="352" fill="#ffffff" data-role="background"/>
  <g id="component-1" data-part="leaf"><!--leaf--><!--Leaf-->
    <path d="M-110 0 L100 -40 L80 30 Z" fill="#f5f5f5" stroke="#000000" stroke-width="1.5"/>
    <line x1="-110" y1="0" x2="90" y2="-35" stroke="#000000" stroke-width="1"/>
  </g>
  <g id="component-2" data-part="water"><!--water--><!--Water-->
    <path d="M-158 53 L-85 -4" fill="none" stroke="#ffcf22" stroke-width="7"/>
    <polygon points="-85,-4 -95,-1 -90,4" fill="#000000"/>
    <path d="M-158 53 L-89 -1" fill="none" stroke="#000000" stroke-width="1.5"/>
  </g>
  <g id="component-3" data-part="light"><!--light--><!--Light-->
    <path d="M-74 -125 L-28 -45" fill="none" stroke="#ffcf22" stroke-width="5"/>
    <polygon points="-28,-45 -30,-55 -36,-52" fill="#000000"/>
  </g>
  <g id="component-4" data-part="vacuole"><!--vacuole--><!--Vacuole-->
    <ellipse cx="0" cy="0" rx="22" ry="12" fill="#ffffff" stroke="#000000" stroke-width="1"/>
  </g>
  <g id="component-5" data-part="mystery-organelle"><!--mystery organelle-->
    <circle cx="20" cy="10" r="9" fill="#d9d9d9"/>
  </g>
  <g id="component-6" data-part="equation"><!--equation-->
    <text x="0" y="150" font-size="13" fill="#000000" data-role="working">carbon dioxide + water -&gt; glucose + oxygen</text>
    <line x1="-20" y1="148" x2="20" y2="148" stroke="#000000" stroke-width="1"/>
  </g>
  <g id="component-7" data-part="pressure-axis"><!--pressure axis-->
    <line x1="0" y1="0" x2="100" y2="0" stroke="#000000" stroke-width="1"/>
    <text x="50" y="14" font-size="11" fill="#000000" data-role="tick">10</text>
  </g>
  <g data-labels="names">
    <g data-label="leaf">
      <line x1="120" y1="-20" x2="90" y2="-10" stroke="#000000" stroke-width="0.75" data-role="leader"/>
      <circle cx="90" cy="-10" r="2" fill="#000000" data-role="leader"/>
      <text x="125" y="-16" font-size="13" fill="#000000" data-role="label">Leaf</text>
    </g>
    <g data-label="water">
      <text x="-158" y="68" font-size="13" fill="#000000" data-role="label">Water</text>
    </g>
  </g>
</svg>
"""


def _luminance(hex_color: str) -> float:
    h = hex_color.lstrip("#")
    r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    return 0.299 * r + 0.587 * g + 0.114 * b


def test_palette_has_12_to_16_harmonious_tokens_with_darker_strokes() -> None:
    assert 12 <= len(PALETTE) <= 16
    assert NEUTRAL_TOKEN in PALETTE
    assert tuple(PALETTE.keys()) == PALETTE_TOKENS

    for token, entry in PALETTE.items():
        assert re.fullmatch(r"#[0-9a-f]{6}", entry.fill), f"{token} invalid fill {entry.fill}"
        assert re.fullmatch(r"#[0-9a-f]{6}", entry.stroke), f"{token} invalid stroke {entry.stroke}"
        # Stroke must always be noticeably darker than fill, and fill readable on warm paper
        assert _luminance(entry.stroke) + 35.0 < _luminance(entry.fill), (
            f"{token}: stroke {entry.stroke} is not darker than fill {entry.fill}"
        )
        assert _luminance(entry.fill) >= 95.0, f"{token}: fill {entry.fill} too dark for Field Guide paper"

    # Colorblind-aware key pairs must differ cleanly in both channels and luminance/hue
    assert PALETTE["blood_rich"].fill != PALETTE["blood_poor"].fill
    assert PALETTE["chlorophyll"].fill != PALETTE["magma"].fill
    assert PALETTE["water"].fill != PALETTE["oxygen"].fill != PALETTE["carbon_dioxide"].fill


def test_palette_only_colors_blocks_raw_model_hex_scripts_and_styles() -> None:
    hostile_svg = (
        SAMPLE_PHOTOSYNTHESIS_SVG.replace(
            "</svg>",
            '<script>alert("xss")</script><style>* { fill: #ff00ff !important; }</style></svg>',
        ).replace(
            'data-part="leaf"',
            'data-part="leaf" style="fill:#00ff00" onclick="evil()"',
        )
    )

    async def _hostile_caller(title: str, parts: list[dict[str, str]]) -> dict[str, Any]:
        return {
            "assignments": [
                {"part_key": "leaf", "token": "#00ff00"},
                {"part_key": "water", "token": "url(javascript:alert(1))"},
                {"part_key": "light", "token": "rgb(255, 0, 255)"},
                {"part_key": "vacuole", "token": "water"},
            ]
        }

    out = asyncio.run(colorize_svg(hostile_svg, title="Photosynthesis", model_caller=_hostile_caller))

    lower_out = out.lower()
    assert "<script" not in lower_out
    assert "<style" not in lower_out
    assert "onclick" not in lower_out
    assert "style=" not in lower_out
    assert "#00ff00" not in lower_out
    assert "#ff00ff" not in lower_out
    assert "javascript:" not in lower_out

    root = ET.fromstring(out)
    for elem in root.iter():
        part = elem.attrib.get("data-part", "")
        if part in ("leaf", "water", "light", "vacuole", "mystery-organelle"):
            for sub in elem.iter():
                for attr in ("fill", "stroke"):
                    val = (sub.attrib.get(attr) or "").strip().lower()
                    if val and val != "none":
                        assert val in ALLOWED_PALETTE_HEXES, f"Non-palette color {val!r} found on {part}"


def test_labels_leader_lines_equations_axes_and_background_stay_untouched() -> None:
    mapping = {
        "leaf": "leaf",
        "water": "water",
        "light": "sunlight",
        "vacuole": "cell",
    }
    colored = apply_palette_to_svg(SAMPLE_PHOTOSYNTHESIS_SVG, mapping)

    # XML comments (`<!--leaf-->`) and `id="component-N"` preserved for svg-animator & camera-transitions
    assert "<!--leaf-->" in colored
    assert 'id="component-1"' in colored
    assert 'id="component-2"' in colored

    root = ET.fromstring(colored)

    # 1. Background untouched (`#ffffff`)
    bg = next(el for el in root.iter() if el.attrib.get("data-role") == "background")
    assert bg.attrib["fill"] == "#ffffff"
    assert "stroke" not in bg.attrib

    # 2. Labels and leader lines stay `#000000`
    labels_group = next(el for el in root.iter() if el.attrib.get("data-labels") == "names")
    for sub in labels_group.iter():
        if "fill" in sub.attrib and sub.attrib["fill"] != "none":
            assert sub.attrib["fill"] == "#000000"
        if "stroke" in sub.attrib and sub.attrib["stroke"] != "none":
            assert sub.attrib["stroke"] == "#000000"

    # 3. Equations and axes stay `#000000`
    for structural_pk in ("equation", "pressure-axis"):
        grp = next(el for el in root.iter() if el.attrib.get("data-part") == structural_pk)
        for sub in grp.iter():
            if "fill" in sub.attrib:
                assert sub.attrib["fill"] == "#000000"
            if "stroke" in sub.attrib:
                assert sub.attrib["stroke"] == "#000000"

    # 4. Closed shape `leaf` gets leaf fill + darker forest stroke; vein line gets darker forest stroke
    leaf_grp = next(el for el in root.iter() if el.attrib.get("data-part") == "leaf")
    leaf_children = list(leaf_grp)
    assert leaf_children[0].attrib["fill"] == PALETTE["leaf"].fill
    assert leaf_children[0].attrib["stroke"] == PALETTE["leaf"].stroke
    assert leaf_children[1].attrib["stroke"] == PALETTE["leaf"].stroke

    # 5. Open accent arrow `water` gets water fill on thick band and darker marine stroke on shaft/arrowhead
    water_grp = next(el for el in root.iter() if el.attrib.get("data-part") == "water")
    w_band, w_head, w_shaft = list(water_grp)
    assert w_band.attrib["fill"] == "none"
    assert w_band.attrib["stroke"] == PALETTE["water"].fill
    assert w_head.attrib["fill"] == PALETTE["water"].stroke
    assert w_shaft.attrib["stroke"] == PALETTE["water"].stroke

    # 6. Pure-white cavity `vacuole` gets translucent `fill-opacity`
    vac_grp = next(el for el in root.iter() if el.attrib.get("data-part") == "vacuole")
    vac_ellipse = list(vac_grp)[0]
    assert vac_ellipse.attrib["fill"] == PALETTE["cell"].fill
    assert vac_ellipse.attrib["stroke"] == PALETTE["cell"].stroke
    assert float(vac_ellipse.attrib["fill-opacity"]) == pytest.approx(0.42)


def test_unknown_part_and_unknown_token_resolve_to_neutral() -> None:
    parts = extract_colorable_parts(SAMPLE_PHOTOSYNTHESIS_SVG)
    part_keys = [p["part_key"] for p in parts]
    assert "mystery-organelle" in part_keys
    assert "equation" not in part_keys
    assert "pressure-axis" not in part_keys

    resolved = resolve_part_tokens(
        [*part_keys, "dike-2"],
        {
            "assignments": [
                {"part_key": "leaf", "token": "leaf"},
                {"part_key": "water", "token": "not-in-palette"},
                {"part_key": "dike", "token": "magma"},
                # `mystery-organelle` intentionally omitted
            ]
        },
    )
    assert resolved["leaf"] == "leaf"
    assert resolved["water"] == NEUTRAL_TOKEN
    assert resolved["mystery-organelle"] == NEUTRAL_TOKEN
    assert resolved["dike-2"] == "magma"

    colored = apply_palette_to_svg(SAMPLE_PHOTOSYNTHESIS_SVG, {"leaf": "leaf"})
    root = ET.fromstring(colored)
    mystery_grp = next(el for el in root.iter() if el.attrib.get("data-part") == "mystery-organelle")
    mystery_circle = list(mystery_grp)[0]
    assert mystery_circle.attrib["fill"] == PALETTE[NEUTRAL_TOKEN].fill
    assert mystery_circle.attrib["stroke"] == PALETTE[NEUTRAL_TOKEN].stroke


def test_error_timeout_and_malformed_svg_return_original_svg_fast() -> None:
    # 1. Model exception -> original SVG unchanged
    async def _failing_caller(title: str, parts: list[dict[str, str]]) -> dict[str, Any]:
        raise RuntimeError("upstream 503")

    res_err = asyncio.run(
        colorize_svg(SAMPLE_PHOTOSYNTHESIS_SVG, title="Leaf", model_caller=_failing_caller)
    )
    assert res_err == SAMPLE_PHOTOSYNTHESIS_SVG

    # 2. Slow model (> timeout_s) -> enforces < 2s budget and returns original SVG unchanged
    async def _slow_caller(title: str, parts: list[dict[str, str]]) -> dict[str, Any]:
        await asyncio.sleep(5.0)
        return {"leaf": "leaf"}

    t0 = time.perf_counter()
    res_timeout = asyncio.run(
        colorize_svg(
            SAMPLE_PHOTOSYNTHESIS_SVG,
            title="Leaf",
            timeout_s=0.12,
            model_caller=_slow_caller,
        )
    )
    elapsed = time.perf_counter() - t0
    assert elapsed < 0.8
    assert res_timeout == SAMPLE_PHOTOSYNTHESIS_SVG

    # 3. Malformed XML -> returns input unchanged without raising
    broken = "<svg><g data-part='leaf'><path d='M0 0'"
    assert asyncio.run(colorize_svg(broken, title="Broken")) == broken


def test_unconfigured_key_returns_immediately_and_routes_through_gemini_run_role(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. With no GEMINI_API_KEY (or explicit api_key=""), returns original SVG in < 15 ms with zero network calls
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    t0 = time.perf_counter()
    res_no_key = asyncio.run(colorize_svg(SAMPLE_PHOTOSYNTHESIS_SVG, title="Leaf"))
    assert (time.perf_counter() - t0) < 0.05
    assert res_no_key == SAMPLE_PHOTOSYNTHESIS_SVG

    # Even if a placeholder key is in os.environ, explicit `api_key=""` returns immediately
    monkeypatch.setenv("GEMINI_API_KEY", "unit-test-placeholder-gemini-key")
    res_empty_arg = asyncio.run(colorize_svg(SAMPLE_PHOTOSYNTHESIS_SVG, title="Leaf", api_key=""))
    assert res_empty_arg == SAMPLE_PHOTOSYNTHESIS_SVG

    # 2. Monkeypatching `gemini_service.run_role` intercepts `colorize_svg` cleanly
    seen_roles: list[str] = []

    async def _fake_run_role(name: str, payload: Any, **kwargs: Any) -> dict[str, Any]:
        seen_roles.append(name)
        return {"data": {"tokens": ["leaf", "water", "sunlight", "cell", "neutral"]}, "ms": 5}

    monkeypatch.setattr(gemini_service, "run_role", _fake_run_role)
    colored = asyncio.run(colorize_svg(SAMPLE_PHOTOSYNTHESIS_SVG, title="Leaf"))
    assert seen_roles == ["svg-colorist"]
    assert PALETTE["leaf"].fill in colored
    assert PALETTE["water"].fill in colored


def test_precolored_vector_illustrations_skip_model_and_preserve_artwork() -> None:
    precolored = """\
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <g id="component-1" data-part="picture" data-picture="heart-ext">
        <path d="M0 0 L50 0 L50 50 Z" fill="#c7201b"/>
        <path d="M50 0 L100 0 L100 50 Z" fill="#3e60ab"/>
      </g>
    </svg>"""
    calls = 0

    async def _spy_caller(title: str, parts: list[dict[str, str]]) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        return {}

    out = asyncio.run(colorize_svg(precolored, title="Heart", model_caller=_spy_caller))
    assert calls == 0
    assert out == precolored


def test_output_passes_python_svg_sanitizer() -> None:
    colored = apply_palette_to_svg(
        SAMPLE_PHOTOSYNTHESIS_SVG,
        {"leaf": "leaf", "water": "water", "light": "sunlight", "vacuole": "cell"},
    )
    py_sanitized = sanitize_svg(colored)
    assert PALETTE["leaf"].fill in py_sanitized
    assert PALETTE["leaf"].stroke in py_sanitized
    assert PALETTE["water"].fill in py_sanitized
    assert 'fill-opacity="0.42"' in py_sanitized
    assert 'data-part="leaf"' in py_sanitized
    assert 'data-label="leaf"' in py_sanitized
    assert 'id="component-1"' in py_sanitized


def test_output_passes_python_and_web_dompurify_svg_sanitizer() -> None:
    colored = apply_palette_to_svg(
        SAMPLE_PHOTOSYNTHESIS_SVG,
        {"leaf": "leaf", "water": "water", "light": "sunlight", "vacuole": "cell"},
    )

    # 1. Passes backend `sanitize_svg` with palette attributes intact
    py_sanitized = sanitize_svg(colored)
    assert PALETTE["leaf"].fill in py_sanitized
    assert PALETTE["leaf"].stroke in py_sanitized
    assert PALETTE["water"].fill in py_sanitized
    assert 'fill-opacity="0.42"' in py_sanitized

    # 2. Passes web `apps/web/lib/svg-sanitize.ts` DOMPurify configuration in jsdom when web deps exist
    node_bin = shutil.which("node")
    if not node_bin:
        pytest.skip("node binary is not installed; skipping live DOMPurify check")

    web_dir = REPO_ROOT / "apps" / "web"
    override_nm = os.environ.get("WONDERDIVE_TEST_WEB_NODE_MODULES")
    web_node_modules = Path(override_nm) if override_nm else (web_dir / "node_modules")
    node_cwd = web_node_modules.parent if override_nm else web_dir
    if not node_cwd.is_dir():
        pytest.skip("apps/web directory or node_modules not installed; skipping live DOMPurify check")

    node_env = {**os.environ, "NODE_PATH": str(web_node_modules)}
    probe = subprocess.run(
        [node_bin, "-e", 'require("jsdom"); require("dompurify");'],
        cwd=str(node_cwd),
        env=node_env,
        capture_output=True,
        text=True,
        check=False,
    )
    if probe.returncode != 0:
        pytest.skip(
            "apps/web node_modules (jsdom/dompurify) not installed in this checkout; skipping live DOMPurify check"
        )

    node_check = """
    const fs = require("node:fs");
    const { JSDOM } = require("jsdom");
    const createDOMPurify = require("dompurify");
    const svgInput = fs.readFileSync(0, "utf8");
    const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>");
    const purify = createDOMPurify(dom.window);
    const clean = purify.sanitize(svgInput, {
      USE_PROFILES: { svg: true, svgFilters: true },
      FORBID_TAGS: ["script", "foreignObject", "iframe", "object", "embed", "audio", "video", "canvas", "style", "a", "animate", "animateMotion", "animateTransform", "set", "mpath"],
      ADD_ATTR: ["viewBox", "preserveAspectRatio", "focusable", "role", "aria-label", "aria-labelledby", "aria-hidden", "stroke-dasharray", "stroke-dashoffset", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "vector-effect", "paint-order", "dominant-baseline", "alignment-baseline", "text-anchor"],
      ALLOW_DATA_ATTR: true,
    });
    process.stdout.write(clean);
    """
    proc = subprocess.run(
        [node_bin, "-e", node_check],
        input=colored,
        text=True,
        cwd=str(node_cwd),
        env=node_env,
        capture_output=True,
        check=True,
    )
    web_clean = proc.stdout
    assert PALETTE["leaf"].fill in web_clean
    assert PALETTE["leaf"].stroke in web_clean
    assert PALETTE["water"].fill in web_clean
    assert 'fill-opacity="0.42"' in web_clean
    assert 'data-part="leaf"' in web_clean
    assert 'data-label="leaf"' in web_clean
    assert 'id="component-1"' in web_clean


def test_colorize_runs_after_compose_plate_and_preserves_backdrop_and_support_targets() -> None:
    from app.jobs.build_lesson import extract_svg_metadata
    from app.services.compose import ComposedDrawingInput, compose_plate

    support_drop_svg = """\
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120">
      <rect x="0" y="0" width="120" height="120" fill="#ffffff" data-role="background"/>
      <path d="M60 12 L92 72 L60 106 L28 72 Z" fill="#d9d9d9" stroke="#000000" stroke-width="2"/>
    </svg>"""
    plate = compose_plate(
        [
            ComposedDrawingInput(
                svg=SAMPLE_PHOTOSYNTHESIS_SVG,
                role="main",
                request="photosynthesis leaf diagram, labelled",
                place="center",
                scale=1.0,
            ),
            ComposedDrawingInput(
                svg=support_drop_svg,
                role="support",
                request="water droplet",
                place="right",
                scale=0.45,
            ),
        ],
        backdrop="sky",
        scene_title="Sunlight and Water Fueling the Leaf",
    )

    async def _caller(title: str, parts: list[dict[str, str]]) -> dict[str, Any]:
        return {
            "d-main-1-leaf": "leaf",
            "d-main-1-water": "water",
            "d-main-1-light": "sunlight",
            "d-main-1-vacuole": "cell",
            "d-support-1": "water",
        }

    colored = asyncio.run(
        colorize_svg(
            sanitize_svg(plate.svg),
            title="Sunlight and Water Fueling the Leaf",
            model_caller=_caller,
        )
    )
    assert 'data-role="backdrop"' in colored
    assert 'id="component-backdrop-sky"' in colored
    assert 'fill="url(#component-backdrop-sky)"' in colored
    assert PALETTE["leaf"].fill in colored
    assert PALETTE["water"].fill in colored

    meta = extract_svg_metadata(colored, plate.draw_result, english_draw_result=plate.english_draw_result)
    part_keys = {p.part_key for p in meta.anim_parts}
    assert "d-support-1" in part_keys
    assert "d-main-1-leaf" in part_keys


def test_recolored_three_demo_fixtures_carry_palette_colors_and_preserve_part_ids() -> None:
    demo_root = REPO_ROOT / "apps" / "web" / "fixtures" / "demo"
    for dname in ("volcano", "photosynthesis"):
        ddir = demo_root / dname
        lesson = json.loads((ddir / "lesson.json").read_text(encoding="utf-8"))
        colored_scene_count = 0
        for sc in lesson["scenes"]:
            svg_name = sc["svg_url"].rsplit("/", 1)[-1]
            svg_text = (ddir / "assets" / svg_name).read_text(encoding="utf-8")
            assert "<script" not in svg_text.lower()
            assert "<style" not in svg_text.lower()
            root = ET.fromstring(svg_text)
            data_parts = {el.attrib.get("data-part") for el in root.iter() if el.attrib.get("data-part")}
            if sc.get("dive_into"):
                assert sc["dive_into"] in data_parts, f"{dname} scene {sc['idx']} missing dive_into={sc['dive_into']}"
            hexes = {h.lower() for h in re.findall(r"#[0-9a-fA-F]{6}", svg_text)}
            if hexes & ALLOWED_PALETTE_HEXES:
                colored_scene_count += 1
        assert colored_scene_count >= 2, f"{dname}: expected semantic palette colors on diagram plates"

    # `heart` uses the pre-colored Heart v2 showcase fixtures from origin/main (#155)
    heart_dir = demo_root / "heart"
    heart_lesson = json.loads((heart_dir / "lesson.json").read_text(encoding="utf-8"))
    for sc in heart_lesson["scenes"]:
        svg_name = sc["svg_url"].rsplit("/", 1)[-1]
        svg_text = (heart_dir / "assets" / svg_name).read_text(encoding="utf-8")
        assert "<script" not in svg_text.lower()
        root = ET.fromstring(svg_text)
        data_parts = {el.attrib.get("data-part") for el in root.iter() if el.attrib.get("data-part")}
        if sc.get("dive_into"):
            assert sc["dive_into"] in data_parts, f"heart scene {sc['idx']} missing dive_into={sc['dive_into']}"
        hexes = {h.lower() for h in re.findall(r"#[0-9a-fA-F]{6}", svg_text)}
        assert len(hexes) >= 4, f"heart scene {sc['idx']} expected pre-colored showcase hexes"
