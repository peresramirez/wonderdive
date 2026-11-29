"""Multi-drawing F13 plate composer and fixed-palette scene backdrop injector (`compose.py`).

Implements Issue #140:
1. Inserts a full-viewBox `<rect data-role="backdrop">` filled from a fixed 9-token Field Guide
   gradient palette (`sky`, `soil`, `water`, `cell-interior`, `space`, `lava`, `city`, `lab`,
   `paper`) behind every plate — never accepting model-supplied raw colors.
2. Composes 1–3 F13 SVGs (`main`, `support`, `background`) into a single sanitized `<svg>`:
   - Nests each drawing inside `<g id="d-<role>-<n>" transform="translate(..) scale(..)">`
     according to its `place` (`center`, `left`, `right`, `background`, `inset`) and `scale`.
   - Renders `background` drawings behind `main` at reduced opacity so the main subject and
     labels remain the most readable elements on the plate.
   - Wraps foreground `support` drawings (`d-support-1`, `d-support-2`) in an inner addressable
     component group (`data-part="d-support-<n>"`) so the animator can move a whole support
     drawing (e.g. a car driving along a street) without overwriting its outer placement transform.
   - Prefixes internal SVG IDs and part/label slugs across drawings to keep every `id`,
     `data-part`, `data-label`, and `<!--name-->` comment unique, clickable, and valid through
     both the server sanitizer and `apps/web/lib/svg-sanitize.ts` (`DOMPurify`).
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
import html
import math
import re
from typing import Any, Literal

from app.jobs.verify_animation import sanitize_and_prepare_svg
from app.services.f13.client import DrawResult, Kind, Part, strip_background

BackdropToken = Literal[
    "sky",
    "soil",
    "water",
    "cell-interior",
    "space",
    "lava",
    "city",
    "lab",
    "paper",
]
DrawingRole = Literal["main", "support", "background"]
DrawingPlace = Literal["center", "left", "right", "background", "inset"]

BACKDROP_TOKENS: tuple[BackdropToken, ...] = (
    "sky",
    "soil",
    "water",
    "cell-interior",
    "space",
    "lava",
    "city",
    "lab",
    "paper",
)

# Fixed 3-stop vertical gradients (top, middle, bottom) in soft Field-Guide washes.
# High luminance preserves WCAG AAA contrast (>= 9:1) for dark F13 strokes and labels,
# and hex values are strictly hardcoded (never model-supplied).
BACKDROP_PALETTE: dict[BackdropToken, tuple[str, str, str]] = {
    "sky": ("#cfe8fc", "#e6f3fe", "#f7f9fc"),
    "soil": ("#eddcc4", "#e4ccb0", "#d6b894"),
    "water": ("#ccf0f5", "#daf3f8", "#bde3ee"),
    "cell-interior": ("#f9e8dc", "#f4ede2", "#e7f2ea"),
    "space": ("#ccd4ec", "#dde2f4", "#eceff9"),
    "lava": ("#fbd5be", "#fce4cf", "#f7cbb2"),
    "city": ("#dce4ee", "#eaeff5", "#e2e5ea"),
    "lab": ("#d9f0ec", "#eaf7f5", "#f2f8f7"),
    "paper": ("#f6eedc", "#fbf5e8", "#efe4ce"),
}

_HEX_COLOR_RE = re.compile(r"\A#[0-9a-f]{6}\Z")
for _tok, _stops in BACKDROP_PALETTE.items():
    if len(_stops) != 3 or not all(_HEX_COLOR_RE.match(c) for c in _stops):
        raise RuntimeError(f"Invalid hardcoded hex stop in BACKDROP_PALETTE[{_tok!r}]")

VALID_ROLES: frozenset[str] = frozenset({"main", "support", "background"})
VALID_PLACES: frozenset[str] = frozenset({"center", "left", "right", "background", "inset"})

MAX_DRAWINGS_PER_PLATE = 3
COMPOSED_WIDTH = 960.0
COMPOSED_HEIGHT = 540.0
BACKGROUND_DRAWING_OPACITY = 0.28

_SLUG_CLEAN_RE = re.compile(r"[^a-z0-9]+")
_SAFE_XML_ID_RE = re.compile(r"[^A-Za-z0-9_-]+")
_SVG_OPEN_RE = re.compile(r"<svg\b[^>]*>", re.IGNORECASE)
_SVG_CLOSE_RE = re.compile(r"</svg\s*>", re.IGNORECASE)
_VIEWBOX_RE = re.compile(
    r"""\bviewBox\s*=\s*["']\s*([+-]?\d+(?:\.\d+)?)\s*[,\s]\s*([+-]?\d+(?:\.\d+)?)\s*[,\s]\s*([+-]?\d+(?:\.\d+)?)\s*[,\s]\s*([+-]?\d+(?:\.\d+)?)""",
    re.IGNORECASE,
)
_WIDTH_RE = re.compile(r"""<svg\b[^>]*?\bwidth\s*=\s*["']\s*([+-]?\d+(?:\.\d+)?)""", re.IGNORECASE)
_HEIGHT_RE = re.compile(r"""<svg\b[^>]*?\bheight\s*=\s*["']\s*([+-]?\d+(?:\.\d+)?)""", re.IGNORECASE)
_DEFS_BLOCK_RE = re.compile(r"<defs\b[^>]*>([\s\S]*?)</defs\s*>", re.IGNORECASE)
_TITLE_BLOCK_RE = re.compile(r"<title\b[^>]*>([\s\S]*?)</title\s*>", re.IGNORECASE)
_DESC_BLOCK_RE = re.compile(r"<desc\b[^>]*>[\s\S]*?</desc\s*>", re.IGNORECASE)
_EXISTING_BACKDROP_RECT_RE = re.compile(
    r"""<rect\b[^>]*\bdata-role\s*=\s*["']backdrop["'][^>]*(?:/>|>[\s\S]*?</rect\s*>)""",
    re.IGNORECASE,
)
_EXISTING_BACKDROP_GRAD_RE = re.compile(
    r"""<linearGradient\b[^>]*\bid\s*=\s*["']component-backdrop-[a-z0-9-]+["'][^>]*>[\s\S]*?</linearGradient\s*>""",
    re.IGNORECASE,
)
_ID_ATTR_CAPTURE_RE = re.compile(r"""\bid\s*=\s*["']([^"']+)["']""", re.IGNORECASE)
_URL_REF_RE = re.compile(r"""url\(\s*(['"]?)#([A-Za-z0-9_.:-]+)\1\s*\)""", re.IGNORECASE)
_HREF_FRAG_RE = re.compile(
    r"""(\b(?:xlink:)?href\s*=\s*["'])#([A-Za-z0-9_.:-]+)(["'])""",
    re.IGNORECASE,
)
_ARIA_IDREFS_RE = re.compile(
    r"""(\baria-(?:labelledby|describedby)\s*=\s*["'])([^"']+)(["'])""",
    re.IGNORECASE,
)
_DATA_PART_ATTR_RE = re.compile(
    r"""(\bdata-part\s*=\s*["'])([^"']+)(["'])""",
    re.IGNORECASE,
)
_DATA_LABEL_ATTR_RE = re.compile(
    r"""(\bdata-label\s*=\s*["'])([^"']+)(["'])""",
    re.IGNORECASE,
)
_COMPONENT_G_OPEN_RE = re.compile(
    r"""<g\b(?P<pre>[^>]*?)\bid\s*=\s*["']component-(?P<cid>[A-Za-z0-9_-]+)["'](?P<post>[^>]*?)>""",
    re.IGNORECASE,
)
_LEADING_COMMENT_RE = re.compile(r"\A\s*<!--([\s\S]*?)-->")

_BACKDROP_KEYWORDS: tuple[tuple[BackdropToken, tuple[str, ...]], ...] = (
    (
        "lava",
        (
            "volcan",
            "magma",
            "lava",
            "crater",
            "erupt",
            "mantle",
            "tectonic",
            "subduction",
            "igneous",
            "geothermal",
            "caldera",
        ),
    ),
    (
        "space",
        (
            "space",
            "planet",
            "solar system",
            "galaxy",
            "star",
            "nebula",
            "orbit",
            "cosmos",
            "astronaut",
            "moon",
            "lunar",
            "satellite",
            "black hole",
            "asteroid",
            "comet",
            "supernova",
        ),
    ),
    (
        "water",
        (
            "ocean",
            "sea",
            "river",
            "water cycle",
            "underwater",
            "marine",
            "coral",
            "tide",
            "wave",
            "submarine",
            "aquatic",
            "glacier",
            "raindrop",
            "droplet",
            "fish",
            "whale",
        ),
    ),
    (
        "cell-interior",
        (
            "cell",
            "mitochondr",
            "chloroplast",
            "thylakoid",
            "nucleus",
            "ribosome",
            "cytoplasm",
            "membrane",
            "organelle",
            "enzyme",
            "atp",
            "neuron",
            "synapse",
            "axon",
            "ventricle",
            "atrium",
            "myocard",
            "aorta",
            "artery",
            "vein",
            "capillary",
            "heart",
            "nephron",
            "glomerul",
            "kidney",
            "alveol",
            "blood",
        ),
    ),
    (
        "soil",
        (
            "soil",
            "root",
            "underground",
            "earthworm",
            "burrow",
            "seedling",
            "germinat",
            "mycelium",
            "fungi",
            "fossil",
            "bedrock",
            "sediment",
            "aquifer",
        ),
    ),
    (
        "city",
        (
            "city",
            "street",
            "urban",
            "road",
            "highway",
            "traffic",
            "bridge",
            "building",
            "skyscraper",
            "train",
            "subway",
            "car ",
            "bicycle",
            "bus ",
        ),
    ),
    (
        "lab",
        (
            "battery",
            "circuit",
            "anode",
            "cathode",
            "electrolyte",
            "atom",
            "bohr",
            "molecule",
            "electron",
            "proton",
            "quantum",
            "laser",
            "prism",
            "lens",
            "optics",
            "beaker",
            "flask",
            "titration",
            "pendulum",
            "turbine",
            "engine",
            "piston",
            "gear",
            "laboratory",
        ),
    ),
    (
        "sky",
        (
            "sky",
            "cloud",
            "atmosphere",
            "weather",
            "wind",
            "airplane",
            "wing",
            "bird",
            "flight",
            "rainbow",
            "sunlight",
            "photosynthesis",
            "leaf",
            "plant",
            "tree",
            "flower",
            "pollinat",
            "bee",
        ),
    ),
)


def _slugify(text: str, *, fallback: str = "part") -> str:
    cleaned = _SLUG_CLEAN_RE.sub("-", html.unescape(text or "").strip().lower()).strip("-")
    return cleaned[:80] or fallback


def _safe_xml_id(text: str) -> str:
    cleaned = _SAFE_XML_ID_RE.sub("-", (text or "").strip()).strip("-")
    return cleaned[:80] or "id"


def _safe_comment_text(text: str) -> str:
    plain = re.sub(r"[\x00-\x1f\x7f<>]+", " ", html.unescape(text or "")).strip()
    plain = re.sub(r"\s+", " ", plain)
    while "--" in plain:
        plain = plain.replace("--", "-")
    return plain.strip("-").strip()[:100]


def _humanize_request(request: str, fallback: str) -> str:
    cleaned = re.sub(r",\s*labelled\b", "", (request or "").strip(), flags=re.IGNORECASE)
    cleaned = re.sub(r"^(?:a|an|the)\s+", "", cleaned, flags=re.IGNORECASE).strip()
    cleaned = re.sub(r",\s*(?:side|top|front|cutaway|cross-section)\s+view\b", "", cleaned, flags=re.IGNORECASE)
    return (cleaned[:60].strip() or fallback)[:60]


def infer_backdrop(*, title: str = "", request: str = "", prompt: str = "") -> BackdropToken:
    """Choose a deterministic fitting `BackdropToken` from scene text when none was supplied."""
    haystack = f" {title} {request} {prompt} ".lower()
    for token, keywords in _BACKDROP_KEYWORDS:
        if any(kw in haystack for kw in keywords):
            return token
    return "paper"


def resolve_backdrop_token(
    raw_backdrop: str | None,
    *,
    title: str = "",
    request: str = "",
    prompt: str = "",
) -> BackdropToken:
    """Validate `raw_backdrop` strictly against `BACKDROP_PALETTE`, falling back to `infer_backdrop`.

    Never accepts raw hex strings, CSS functions, or model-invented colors.
    """
    if isinstance(raw_backdrop, str):
        candidate = raw_backdrop.strip().lower().replace("_", "-")
        if candidate in BACKDROP_PALETTE:
            return candidate  # type: ignore[return-value]
    return infer_backdrop(title=title, request=request, prompt=prompt)


@dataclass(frozen=True)
class DrawingSpec:
    """Normalized storyboard drawing descriptor for one F13 call within a plate."""

    role: DrawingRole = "main"
    request: str = ""
    place: DrawingPlace = "center"
    scale: float = 1.0
    labels: bool | None = None


@dataclass(frozen=True)
class ComposedDrawingInput:
    """One rendered F13 SVG + its placement metadata to compose into a plate."""

    svg: str
    role: DrawingRole = "main"
    request: str = ""
    place: DrawingPlace = "center"
    scale: float = 1.0
    draw_result: DrawResult | None = None
    english_draw_result: DrawResult | None = None


@dataclass(frozen=True)
class PlacedDrawing:
    """Resolved transform and bounds of one `<g id="d-<role>-<n>">` inside a composed plate."""

    group_id: str
    role: DrawingRole
    place: DrawingPlace
    request: str
    translate_x: float
    translate_y: float
    scale: float
    opacity: float
    placed_box: tuple[float, float, float, float]  # (x, y, width, height) in composed viewBox


@dataclass(frozen=True)
class ComposedPlate:
    """Result of composing 1–3 F13 drawings + a palette backdrop into one sanitized SVG."""

    svg: str
    backdrop: BackdropToken
    view_box: tuple[float, float, float, float]
    drawings: tuple[PlacedDrawing, ...] = field(default_factory=tuple)
    draw_result: DrawResult | None = None
    english_draw_result: DrawResult | None = None


def normalize_scene_drawings(
    raw_drawings: Any,
    *,
    fallback_request: str,
    fallback_kind: str = "diagram",
    fallback_labels: bool | None = None,
) -> list[DrawingSpec]:
    """Normalize optional `scene['drawings']` (max 3) with safe defaults and guaranteed `main`."""
    default_main_labels = (
        bool(fallback_labels) if fallback_labels is not None else (fallback_kind == "drawing")
    )
    clean_fallback = (fallback_request or "").strip()[:120] or "classic brass compass, labelled"

    if not isinstance(raw_drawings, Sequence) or isinstance(raw_drawings, (str, bytes)):
        return [
            DrawingSpec(
                role="main",
                request=clean_fallback,
                place="center",
                scale=1.0,
                labels=default_main_labels,
            )
        ]

    parsed: list[DrawingSpec] = []
    seen_keys: set[tuple[str, str, str]] = set()
    for idx, item in enumerate(raw_drawings):
        if len(parsed) >= MAX_DRAWINGS_PER_PLATE:
            break
        if not isinstance(item, Mapping):
            continue
        req = str(item.get("request") or "").strip()[:120]
        if not req:
            continue

        raw_role = str(item.get("role") or ("main" if idx == 0 else "support")).strip().lower()
        role: DrawingRole = raw_role if raw_role in VALID_ROLES else ("main" if idx == 0 else "support")  # type: ignore[assignment]

        default_place = "background" if role == "background" else "center"
        raw_place = str(item.get("place") or default_place).strip().lower()
        place: DrawingPlace = raw_place if raw_place in VALID_PLACES else default_place  # type: ignore[assignment]
        if role == "background":
            place = "background"

        raw_scale = item.get("scale", 1.0)
        try:
            scale_val = float(raw_scale)
            if not math.isfinite(scale_val):
                scale_val = 1.0
        except (TypeError, ValueError):
            scale_val = 1.0
        scale_val = max(0.15, min(2.0, scale_val))

        raw_lbl = item.get("labels")
        if isinstance(raw_lbl, bool):
            lbl_val: bool | None = raw_lbl
        elif role == "main":
            # Diagrams/charts/maps carry built-in labels (`labels=False`); plain drawings follow fallback.
            is_diag_req = "labelled" in req.lower() or "labeled" in req.lower()
            lbl_val = False if is_diag_req else default_main_labels
        else:
            # Support & background drawings stay uncluttered (`labels=False`) so they render fast (0.6–4 s).
            lbl_val = False

        dedup_key = (role, req.lower(), place)
        if dedup_key in seen_keys:
            continue
        seen_keys.add(dedup_key)
        parsed.append(
            DrawingSpec(
                role=role,
                request=req,
                place=place,
                scale=scale_val,
                labels=lbl_val,
            )
        )

    if not parsed:
        return [
            DrawingSpec(
                role="main",
                request=clean_fallback,
                place="center",
                scale=1.0,
                labels=default_main_labels,
            )
        ]

    # Ensure exactly one primary `main` drawing exists; promote first if missing, demote extra `main`s.
    has_main = any(d.role == "main" for d in parsed)
    normalized: list[DrawingSpec] = []
    seen_main = False
    for idx, d in enumerate(parsed):
        if not has_main and idx == 0:
            normalized.append(
                DrawingSpec(
                    role="main",
                    request=d.request,
                    place="center" if d.place == "background" else d.place,
                    scale=d.scale,
                    labels=d.labels,
                )
            )
            seen_main = True
        elif d.role == "main":
            if not seen_main:
                normalized.append(d)
                seen_main = True
            else:
                normalized.append(
                    DrawingSpec(
                        role="support",
                        request=d.request,
                        place=d.place,
                        scale=d.scale,
                        labels=False if d.labels is None else d.labels,
                    )
                )
        else:
            normalized.append(d)

    return normalized[:MAX_DRAWINGS_PER_PLATE]


def _parse_svg_viewbox(svg: str) -> tuple[float, float, float, float]:
    m = _VIEWBOX_RE.search(svg)
    if m:
        vx, vy, vw, vh = (
            float(m.group(1)),
            float(m.group(2)),
            float(m.group(3)),
            float(m.group(4)),
        )
        if all(math.isfinite(v) for v in (vx, vy, vw, vh)) and vw > 0 and vh > 0:
            return vx, vy, vw, vh
    wm = _WIDTH_RE.search(svg)
    hm = _HEIGHT_RE.search(svg)
    w = float(wm.group(1)) if wm and float(wm.group(1)) > 0 else 1024.0
    h = float(hm.group(1)) if hm and float(hm.group(1)) > 0 else 1024.0
    return 0.0, 0.0, w, h


def _extract_svg_inner_and_defs(svg: str) -> tuple[str, list[str], str]:
    """Strip outer `<svg>...</svg>`, F13 white background rect, and lift `<defs>` + `<title>`."""
    no_bg = strip_background(svg)
    no_bg = _EXISTING_BACKDROP_RECT_RE.sub("", no_bg)
    no_bg = _EXISTING_BACKDROP_GRAD_RE.sub("", no_bg)

    title_m = _TITLE_BLOCK_RE.search(no_bg)
    title_txt = html.unescape(re.sub(r"<[^>]*>", "", title_m.group(1))).strip() if title_m else ""

    open_m = _SVG_OPEN_RE.search(no_bg)
    close_matches = list(_SVG_CLOSE_RE.finditer(no_bg))
    if open_m and close_matches:
        inner = no_bg[open_m.end() : close_matches[-1].start()]
    else:
        inner = no_bg

    inner = _TITLE_BLOCK_RE.sub("", inner)
    inner = _DESC_BLOCK_RE.sub("", inner)

    defs_chunks: list[str] = []

    def _collect_defs(match: re.Match[str]) -> str:
        content = match.group(1).strip()
        if content:
            defs_chunks.append(content)
        return ""

    body = _DEFS_BLOCK_RE.sub(_collect_defs, inner).strip()
    return body, defs_chunks, title_txt


def _namespace_non_component_ids(fragment: str, group_id: str) -> str:
    """Prefix every non-`component-*` `id` with `component-{group_id}-` and update `#ref` links."""
    id_map: dict[str, str] = {}
    for m in _ID_ATTR_CAPTURE_RE.finditer(fragment):
        orig_id = m.group(1).strip()
        if not orig_id or orig_id.lower().startswith("component-"):
            continue
        id_map[orig_id] = f"component-{group_id}-{_safe_xml_id(orig_id)}"

    if not id_map:
        return fragment

    def _replace_id(m: re.Match[str]) -> str:
        orig_id = m.group(1).strip()
        mapped = id_map.get(orig_id)
        return f'id="{mapped}"' if mapped else m.group(0)

    def _replace_url(m: re.Match[str]) -> str:
        ref = m.group(2)
        mapped = id_map.get(ref)
        return f"url(#{mapped})" if mapped else m.group(0)

    def _replace_href(m: re.Match[str]) -> str:
        ref = m.group(2)
        mapped = id_map.get(ref)
        return f"{m.group(1)}#{mapped}{m.group(3)}" if mapped else m.group(0)

    def _replace_aria(m: re.Match[str]) -> str:
        tokens = [id_map.get(tok, tok) for tok in m.group(2).split() if tok]
        return f"{m.group(1)}{' '.join(tokens)}{m.group(3)}"

    out = _ID_ATTR_CAPTURE_RE.sub(_replace_id, fragment)
    out = _URL_REF_RE.sub(_replace_url, out)
    out = _HREF_FRAG_RE.sub(_replace_href, out)
    out = _ARIA_IDREFS_RE.sub(_replace_aria, out)
    return out


def _prefix_part_and_label_attributes(
    body: str,
    group_id: str,
    *,
    prefix_slugs: bool,
) -> str:
    """Ensure `<g id="component-N">` groups carry `data-part` and prefix slugs when multi-drawing."""
    prefix = f"{group_id}-"

    def _map_slug(raw_slug: str) -> str:
        slug = _slugify(raw_slug)
        if not prefix_slugs:
            return slug
        return slug if slug.startswith(prefix) else f"{prefix}{slug}"

    out = _DATA_PART_ATTR_RE.sub(
        lambda m: f"{m.group(1)}{_map_slug(m.group(2))}{m.group(3)}",
        body,
    )
    out = _DATA_LABEL_ATTR_RE.sub(
        lambda m: f"{m.group(1)}{_map_slug(m.group(2))}{m.group(3)}",
        out,
    )

    # Ensure every `<g id="component-N">` also exposes `data-part` + prefixed comment so both
    # browser `sandbox.html` (after DOMPurify strips comments) and `check_dom.mjs` address it cleanly.
    rebuilt: list[str] = []
    cursor = 0
    for m in _COMPONENT_G_OPEN_RE.finditer(out):
        rebuilt.append(out[cursor : m.start()])
        pre = m.group("pre") or ""
        post = m.group("post") or ""
        cid = m.group("cid")
        attrs = f"{pre}{post}"

        after = out[m.end() : m.end() + 200]
        cm = _LEADING_COMMENT_RE.match(after)
        orig_comment = _safe_comment_text(cm.group(1)) if cm else ""

        dp_m = _DATA_PART_ATTR_RE.search(attrs) or _DATA_LABEL_ATTR_RE.search(attrs)
        if dp_m:
            part_slug = dp_m.group(2).strip()
        else:
            base_slug = _slugify(orig_comment, fallback=f"part-{cid}")
            part_slug = _map_slug(base_slug)
            post = f'{post} data-part="{part_slug}"'

        new_open = f'<g{pre} id="component-{cid}"{post}>'
        rebuilt.append(new_open)

        if cm:
            if prefix_slugs and orig_comment and not orig_comment.lower().startswith(prefix):
                new_comment = _safe_comment_text(f"{part_slug}: {orig_comment}")
            else:
                new_comment = orig_comment or part_slug
            rebuilt.append(f"<!--{new_comment}-->")
            cursor = m.end() + cm.end()
        else:
            fallback_comment = _safe_comment_text(part_slug)
            rebuilt.append(f"<!--{fallback_comment}-->")
            cursor = m.end()

    rebuilt.append(out[cursor:])
    return "".join(rebuilt)


def _compute_slots(
    specs: Sequence[tuple[DrawingRole, DrawingPlace, float]],
    *,
    canvas_w: float,
    canvas_h: float,
) -> list[tuple[float, float, float, float, float]]:
    """Compute `(slot_cx, slot_cy, slot_w, slot_h, scale_mult)` for each drawing on `(canvas_w, canvas_h)`."""
    fg_places = [place for role, place, _ in specs if role != "background" and place != "background"]
    has_left = "left" in fg_places
    has_right = "right" in fg_places
    has_center_main = any(role == "main" and place == "center" for role, place, _ in specs)
    has_inset = "inset" in fg_places

    left_indices = [i for i, (r, p, _) in enumerate(specs) if r != "background" and p == "left"]
    right_indices = [i for i, (r, p, _) in enumerate(specs) if r != "background" and p == "right"]
    inset_indices = [i for i, (r, p, _) in enumerate(specs) if r != "background" and p == "inset"]
    center_support_indices = [
        i for i, (r, p, _) in enumerate(specs) if r == "support" and p == "center"
    ]

    slots: list[tuple[float, float, float, float, float]] = []
    for idx, (role, place, raw_scale) in enumerate(specs):
        u_scale = max(0.15, min(2.0, float(raw_scale)))

        if role == "background" or place == "background":
            slots.append(
                (
                    canvas_w * 0.50,
                    canvas_h * 0.50,
                    canvas_w * 0.92,
                    canvas_h * 0.88,
                    max(0.75, min(1.15, u_scale)),
                )
            )
            continue

        if place == "center":
            if role == "main":
                if has_left and has_right:
                    cx = canvas_w * 0.50
                    sw = canvas_w * 0.44
                elif has_left:
                    cx = canvas_w * 0.62
                    sw = canvas_w * 0.56
                elif has_right:
                    cx = canvas_w * 0.38
                    sw = canvas_w * 0.56
                elif has_inset:
                    cx = canvas_w * 0.44
                    sw = canvas_w * 0.64
                else:
                    cx = canvas_w * 0.50
                    sw = canvas_w * 0.86
                slots.append(
                    (
                        cx,
                        canvas_h * 0.52,
                        sw,
                        canvas_h * 0.80,
                        max(0.60, min(1.20, u_scale)),
                    )
                )
            else:
                # Foreground support subject inside a center setting (e.g. car on a street)
                pos = center_support_indices.index(idx) if idx in center_support_indices else 0
                cx = canvas_w * (0.36 + 0.28 * (pos % 2))
                cy = canvas_h * 0.64
                eff_mult = u_scale if u_scale <= 0.65 else 0.38
                slots.append(
                    (
                        cx,
                        cy,
                        canvas_w * 0.78,
                        canvas_h * 0.72,
                        max(0.22, min(0.55, eff_mult)),
                    )
                )
            continue

        if place == "left":
            pos = left_indices.index(idx) if idx in left_indices else 0
            count = len(left_indices)
            if has_center_main and has_right:
                cx = canvas_w * 0.17
                sw = canvas_w * 0.26
            elif has_center_main:
                cx = canvas_w * 0.20
                sw = canvas_w * 0.30
            else:
                cx = canvas_w * 0.28
                sw = canvas_w * 0.40
            if count >= 2:
                cy = canvas_h * (0.31 if pos == 0 else 0.71)
                sh = canvas_h * 0.35
            else:
                cy = canvas_h * 0.50
                sh = canvas_h * (0.52 if role == "support" else 0.76)
            mult = (
                max(0.60, min(1.15, u_scale))
                if role == "main"
                else max(0.68, min(1.12, 0.65 + 0.35 * u_scale))
            )
            slots.append((cx, cy, sw, sh, mult))
            continue

        if place == "right":
            pos = right_indices.index(idx) if idx in right_indices else 0
            count = len(right_indices)
            if has_center_main and has_left:
                cx = canvas_w * 0.83
                sw = canvas_w * 0.26
            elif has_center_main:
                cx = canvas_w * 0.80
                sw = canvas_w * 0.30
            else:
                cx = canvas_w * 0.72
                sw = canvas_w * 0.40
            if count >= 2:
                cy = canvas_h * (0.31 if pos == 0 else 0.71)
                sh = canvas_h * 0.35
            else:
                cy = canvas_h * 0.50
                sh = canvas_h * (0.52 if role == "support" else 0.76)
            mult = (
                max(0.60, min(1.15, u_scale))
                if role == "main"
                else max(0.68, min(1.12, 0.65 + 0.35 * u_scale))
            )
            slots.append((cx, cy, sw, sh, mult))
            continue

        # `place == "inset"`
        pos = inset_indices.index(idx) if idx in inset_indices else 0
        cx = canvas_w * (0.82 if pos == 0 else 0.18)
        cy = canvas_h * 0.24
        sw = canvas_w * 0.26
        sh = canvas_h * 0.32
        mult = max(0.68, min(1.12, 0.65 + 0.35 * u_scale))
        slots.append((cx, cy, sw, sh, mult))

    return slots


def _renumber_component_groups(svg: str) -> tuple[str, list[Part], list[Part]]:
    """Renumber all `<g id="component-...">` sequentially (`1..M`) and collect localized + English `Part`s."""
    counter = 0
    parts: list[Part] = []
    eng_parts: list[Part] = []
    chunks: list[str] = []
    cursor = 0

    for m in _COMPONENT_G_OPEN_RE.finditer(svg):
        counter += 1
        chunks.append(svg[cursor : m.start()])
        pre = m.group("pre") or ""
        post = m.group("post") or ""
        chunks.append(f'<g{pre} id="component-{counter}"{post}>')

        after = svg[m.end() : m.end() + 200]
        cm = _LEADING_COMMENT_RE.match(after)
        attrs = f"{pre}{post}"
        dp = _DATA_PART_ATTR_RE.search(attrs) or _DATA_LABEL_ATTR_RE.search(attrs)
        slug_key = dp.group(2).strip() if dp else ""
        if cm and cm.group(1).strip():
            raw_comment = html.unescape(cm.group(1).strip())
            # Strip optional `{slug}: ` prefix for clean human-facing display name
            if ":" in raw_comment and slug_key and raw_comment.lower().startswith(slug_key.lower()):
                disp_name = raw_comment.split(":", 1)[1].strip() or raw_comment
            else:
                disp_name = raw_comment
        elif slug_key:
            disp_name = slug_key.replace("-", " ").title()
        else:
            disp_name = f"part-{counter}"
        stable_eng = slug_key or _slugify(disp_name, fallback=f"part-{counter}")
        parts.append(Part(id=counter, name=disp_name[:80]))
        eng_parts.append(Part(id=counter, name=stable_eng[:80]))
        cursor = m.end()

    chunks.append(svg[cursor:])
    return "".join(chunks), parts, eng_parts


def compose_plate(
    items: Sequence[ComposedDrawingInput],
    *,
    backdrop: str | None = None,
    scene_title: str = "",
    lesson_prompt: str = "",
) -> ComposedPlate:
    """Compose 1–3 F13 drawings + a fixed-palette gradient backdrop into one sanitized SVG plate."""
    valid_items: list[ComposedDrawingInput] = []
    for it in items:
        if len(valid_items) >= MAX_DRAWINGS_PER_PLATE:
            break
        if isinstance(it.svg, str) and "<svg" in it.svg.lower():
            valid_items.append(it)

    if not valid_items:
        raise ValueError("compose_plate requires at least one valid SVG drawing.")

    # Guarantee at least one `main` drawing
    if not any(it.role == "main" for it in valid_items):
        first = valid_items[0]
        valid_items[0] = ComposedDrawingInput(
            svg=first.svg,
            role="main",
            request=first.request,
            place="center" if first.place == "background" else first.place,
            scale=first.scale,
            draw_result=first.draw_result,
            english_draw_result=first.english_draw_result,
        )

    main_item = next(it for it in valid_items if it.role == "main")
    backdrop_token = resolve_backdrop_token(
        backdrop,
        title=scene_title,
        request=main_item.request or (main_item.draw_result.request if main_item.draw_result else ""),
        prompt=lesson_prompt,
    )
    top_hex, mid_hex, bottom_hex = BACKDROP_PALETTE[backdrop_token]

    is_multi = len(valid_items) >= 2
    single_identity = (
        not is_multi
        and valid_items[0].place == "center"
        and abs(float(valid_items[0].scale) - 1.0) < 1e-3
    )

    role_counts: dict[str, int] = {"main": 0, "support": 0, "background": 0}
    prepared_entries: list[dict[str, Any]] = []

    for it in valid_items:
        role: DrawingRole = it.role if it.role in VALID_ROLES else "support"
        place: DrawingPlace = it.place if it.place in VALID_PLACES else "center"
        if role == "background":
            place = "background"
        role_counts[role] = role_counts.get(role, 0) + 1
        group_id = f"d-{role}-{role_counts[role]}"

        sanitized_child = sanitize_and_prepare_svg(strip_background(it.svg))
        src_vb = _parse_svg_viewbox(sanitized_child)
        body, defs_list, child_title = _extract_svg_inner_and_defs(sanitized_child)

        namespaced_defs = [_namespace_non_component_ids(d, group_id) for d in defs_list]
        namespaced_body = _namespace_non_component_ids(body, group_id)
        prefixed_body = _prefix_part_and_label_attributes(
            namespaced_body,
            group_id,
            prefix_slugs=is_multi,
        )

        prepared_entries.append(
            {
                "input": it,
                "role": role,
                "place": place,
                "scale": float(it.scale),
                "group_id": group_id,
                "src_vb": src_vb,
                "body": prefixed_body,
                "defs": namespaced_defs,
                "title": child_title,
            }
        )

    if single_identity:
        vx, vy, vw, vh = prepared_entries[0]["src_vb"]
        transforms = [(0.0, 0.0, 1.0)]
    else:
        vx, vy, vw, vh = 0.0, 0.0, COMPOSED_WIDTH, COMPOSED_HEIGHT
        slot_specs = [(e["role"], e["place"], e["scale"]) for e in prepared_entries]
        slots = _compute_slots(slot_specs, canvas_w=vw, canvas_h=vh)
        transforms = []
        for entry, (slot_cx, slot_cy, slot_w, slot_h, mult) in zip(prepared_entries, slots):
            dx, dy, dw, dh = entry["src_vb"]
            fit_k = min(slot_w / max(1.0, dw), slot_h / max(1.0, dh))
            k = round(max(0.05, fit_k * mult), 4)
            src_cx = dx + dw / 2.0
            src_cy = dy + dh / 2.0
            tx = round(slot_cx - k * src_cx, 2)
            ty = round(slot_cy - k * src_cy, 2)
            transforms.append((tx, ty, k))

    all_defs: list[str] = []
    bg_groups: list[str] = []
    main_groups: list[str] = []
    support_groups: list[str] = []
    support_label_anchors: list[str] = []
    placed_drawings: list[PlacedDrawing] = []

    merged_labels: list[str] = []
    merged_eng_labels: list[str] = []

    for entry, (tx, ty, k) in zip(prepared_entries, transforms):
        it: ComposedDrawingInput = entry["input"]
        role = entry["role"]
        place = entry["place"]
        group_id = entry["group_id"]
        dx, dy, dw, dh = entry["src_vb"]
        body_markup = entry["body"]
        all_defs.extend(entry["defs"])

        is_bg = role == "background" or place == "background"
        opacity = BACKGROUND_DRAWING_OPACITY if is_bg else 1.0
        placed_w = round(dw * k, 2)
        placed_h = round(dh * k, 2)
        placed_x = round(tx + k * dx, 2)
        placed_y = round(ty + k * dy, 2)
        placed_cx = round(placed_x + placed_w / 2.0, 2)
        placed_cy = round(placed_y + placed_h / 2.0, 2)

        req_text = it.request or (it.draw_result.request if it.draw_result else "")
        human_name = _humanize_request(req_text or entry["title"], group_id)

        if role == "support" and not is_bg:
            wrap_comment = _safe_comment_text(f"{group_id}: {human_name}")
            # Invisible zero-length path gives `extract_svg_parts_and_viewbox` accurate local bounds
            # without drawing any stroke or altering `getBBox()` in the browser.
            bounds_hint = (
                f'<path d="M {round(dx, 1)} {round(dy, 1)} M {round(dx + dw, 1)} {round(dy + dh, 1)}" '
                f'fill="none" stroke="none"/>'
            )
            inner_content = (
                f'<g id="component-wrap" data-part="{group_id}">'
                f"<!--{wrap_comment}-->{bounds_hint}{body_markup}</g>"
            )
            if _DATA_LABEL_ATTR_RE.search(body_markup) is None:
                support_label_anchors.append(
                    f'<g data-label="{group_id}">'
                    f'<circle cx="{placed_cx:g}" cy="{placed_cy:g}" r="0.5" fill="none" stroke="none"/>'
                    f"</g>"
                )
            merged_labels.append(human_name)
            merged_eng_labels.append(group_id)
        else:
            inner_content = body_markup

        if it.draw_result is not None:
            src_eng_labels = (
                it.english_draw_result.labels
                if it.english_draw_result is not None
                and len(it.english_draw_result.labels) == len(it.draw_result.labels)
                else it.draw_result.labels
            )
            for eng_lbl, disp_lbl in zip(src_eng_labels, it.draw_result.labels):
                merged_labels.append(disp_lbl)
                if is_multi:
                    base_slug = _slugify(eng_lbl)
                    pref = f"{group_id}-"
                    merged_eng_labels.append(
                        base_slug if base_slug.startswith(pref) else f"{pref}{base_slug}"
                    )
                else:
                    merged_eng_labels.append(eng_lbl)

        opacity_attr = f' opacity="{opacity:g}"' if opacity < 1.0 else ""
        group_markup = (
            f'<g id="{group_id}" data-drawing="{group_id}" '
            f'data-drawing-role="{role}" data-drawing-place="{place}"'
            f'{opacity_attr} transform="translate({tx:g} {ty:g}) scale({k:g})">'
            f"{inner_content}</g>"
        )

        if is_bg:
            bg_groups.append(group_markup)
        elif role == "main":
            main_groups.append(group_markup)
        else:
            support_groups.append(group_markup)

        placed_drawings.append(
            PlacedDrawing(
                group_id=group_id,
                role=role,
                place=place,
                request=req_text,
                translate_x=tx,
                translate_y=ty,
                scale=k,
                opacity=opacity,
                placed_box=(placed_x, placed_y, placed_w, placed_h),
            )
        )

    grad_id = f"component-backdrop-{backdrop_token}"
    backdrop_defs = (
        f'<linearGradient id="{grad_id}" x1="0%" y1="0%" x2="0%" y2="100%">'
        f'<stop offset="0%" stop-color="{top_hex}"/>'
        f'<stop offset="55%" stop-color="{mid_hex}"/>'
        f'<stop offset="100%" stop-color="{bottom_hex}"/>'
        f"</linearGradient>"
    )
    defs_block = f"<defs>{backdrop_defs}{''.join(all_defs)}</defs>"
    backdrop_rect = (
        f'<rect data-role="backdrop" data-backdrop="{backdrop_token}" '
        f'x="{vx:g}" y="{vy:g}" width="{vw:g}" height="{vh:g}" '
        f'fill="url(#{grad_id})" stroke="url(#{grad_id})" stroke-width="0.5"/>'
    )

    resolved_title = _safe_comment_text(
        scene_title or prepared_entries[0]["title"] or main_item.request or "Wonderdive plate"
    )
    title_el = f"<title>{html.escape(resolved_title)}</title>" if resolved_title else ""
    svg_bg_style = (
        f"background: linear-gradient(180deg, {top_hex} 0%, {mid_hex} 55%, {bottom_hex} 100%)"
    )

    raw_composed_svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" '
        f'viewBox="{vx:g} {vy:g} {vw:g} {vh:g}" '
        f'width="{vw:g}" height="{vh:g}" '
        f'role="img" data-backdrop="{backdrop_token}" '
        f'style="{svg_bg_style}">'
        f"{title_el}"
        f"{defs_block}"
        f"{backdrop_rect}"
        f"{''.join(bg_groups)}"
        f"{''.join(main_groups)}"
        f"{''.join(support_groups)}"
        f"{''.join(support_label_anchors)}"
        f"</svg>"
    )

    numbered_svg, numbered_parts, numbered_eng_parts = _renumber_component_groups(raw_composed_svg)
    final_svg = sanitize_and_prepare_svg(numbered_svg)

    main_dr = main_item.draw_result
    main_eng_dr = main_item.english_draw_result or main_dr
    resolved_kind: Kind = (
        main_dr.kind
        if main_dr is not None
        else ("diagram" if 'data-role="label"' in final_svg else "drawing")
    )
    total_ms = sum((it.draw_result.ms if it.draw_result else 0) for it in valid_items)
    combined_req = " + ".join(
        filter(
            None,
            [it.request or (it.draw_result.request if it.draw_result else "") for it in valid_items],
        )
    )[:240] or "composed plate"

    svg_bytes = len(final_svg.encode("utf-8"))
    composed_dr = DrawResult(
        request=main_dr.request if (main_dr and not is_multi) else combined_req,
        svg=final_svg,
        kind=resolved_kind,
        parts=numbered_parts,
        labels=merged_labels or (list(main_dr.labels) if main_dr else []),
        photo_png=main_dr.photo_png if main_dr else None,
        bytes=svg_bytes,
        ms=max((it.draw_result.ms if it.draw_result else 0) for it in valid_items) if valid_items else total_ms,
    )
    composed_eng_dr = DrawResult(
        request=main_eng_dr.request if (main_eng_dr and not is_multi) else combined_req,
        svg=final_svg,
        kind=resolved_kind,
        parts=numbered_eng_parts,
        labels=merged_eng_labels or list(composed_dr.labels),
        photo_png=main_eng_dr.photo_png if main_eng_dr else None,
        bytes=svg_bytes,
        ms=composed_dr.ms,
    )

    return ComposedPlate(
        svg=final_svg,
        backdrop=backdrop_token,
        view_box=(vx, vy, vw, vh),
        drawings=tuple(placed_drawings),
        draw_result=composed_dr,
        english_draw_result=composed_eng_dr,
    )


def apply_backdrop(
    svg: str,
    backdrop: str | None = None,
    *,
    scene_title: str = "",
    request: str = "",
    lesson_prompt: str = "",
) -> str:
    """Convenience helper to apply a fixed-palette backdrop gradient to a single-drawing SVG."""
    plate = compose_plate(
        [ComposedDrawingInput(svg=svg, role="main", request=request, place="center", scale=1.0)],
        backdrop=backdrop,
        scene_title=scene_title,
        lesson_prompt=lesson_prompt,
    )
    return plate.svg
