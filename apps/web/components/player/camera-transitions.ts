/**
 * Content-aware camera transitions & thin-target zoom guard (#107 Goal 4).
 *
 * Supports `camera.transition` per segment from #106:
 *   - `zoom_dive`   (zoom into a part — ONLY allowed on 2D parts with area)
 *   - `step_reveal` (reveal parts/terms in reading order with highlight)
 *   - `morph`       (cross-dissolve + gentle scale blend between plates)
 *   - `pan`         (smooth lateral pan across the stage / between plates)
 *   - `fade`        (clean cross-fade — default)
 *
 * Hard rule: Never zoom into a line, label, or equation; if a zoom target's
 * bounding box is thinner than ~4% (`0.04`) of the stage in either axis,
 * automatically fall back to `step_reveal`.
 */

import type { CameraSpec } from "@/lib/types";
import {
  clamp,
  measureElementPureGeometryBox,
  normalizePartSlug,
  type BoundingBox,
  type SceneSvgRuntime,
  type ViewBoxTuple,
} from "./svg-stage";

export type CameraTransition =
  | "zoom_dive"
  | "step_reveal"
  | "morph"
  | "pan"
  | "fade";

/** Minimum bounding-box span relative to stage width and height (~4%). */
export const MIN_ZOOM_TARGET_STAGE_RATIO = 0.04;

export type ZoomRejectReason =
  | "ok"
  | "missing_target"
  | "semantic_non_area"
  | "label_only"
  | "line_or_stroke_only"
  | "thin_bbox";

export interface ZoomTargetEvaluation {
  canZoom: boolean;
  reason: ZoomRejectReason;
  widthRatio: number;
  heightRatio: number;
  box: BoundingBox | null;
}

export interface ResolvedCameraTransition {
  requested: CameraTransition;
  effective: CameraTransition;
  fellBackToStepReveal: boolean;
  targetEvaluation: ZoomTargetEvaluation | null;
}

const VALID_TRANSITIONS = new Set<CameraTransition>([
  "zoom_dive",
  "step_reveal",
  "morph",
  "pan",
  "fade",
]);

const NON_AREA_PREFIX_RE = /^(label|line|equation|formula|text|axis|term):/i;
const EQUATION_CHARS_RE = /[=≈≠≤≥∑∫√±×÷]/;
const NON_AREA_TOKEN_RE =
  /(?:^|[-_\s])(equation|formula|label|leader|axis|axes|arrow|underline|divider)(?:$|[-_\s\d])/i;
const PURE_LINE_SLUG_RE = /^(line|curve|ray|vector|pointer|tick)(?:$|[-_\s\d])/i;

function slugifyRaw(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function readFirstCommentSlug(el: Element): string {
  const doc = el.ownerDocument;
  if (!doc || typeof doc.createTreeWalker !== "function") return "";
  const NodeFilterRef =
    typeof NodeFilter !== "undefined" ? NodeFilter.SHOW_COMMENT : 128;
  const walker = doc.createTreeWalker(el, NodeFilterRef);
  const node = walker.nextNode();
  return node?.nodeValue ? slugifyRaw(node.nodeValue) : "";
}

function hasFilled2DArea(el: SVGElement): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === "line" || tag === "text" || tag === "tspan") {
    return false;
  }

  const cs =
    typeof window !== "undefined" && typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(el)
      : null;
  const rawFill = (el.getAttribute("fill") ?? cs?.fill ?? "").trim().toLowerCase();
  const fillOpacityRaw = el.getAttribute("fill-opacity") ?? cs?.fillOpacity ?? "1";
  const fillOpacity = Number.parseFloat(fillOpacityRaw);
  const hasVisibleFill =
    rawFill !== "none" &&
    rawFill !== "transparent" &&
    rawFill !== "rgba(0, 0, 0, 0)" &&
    (!Number.isFinite(fillOpacity) || fillOpacity > 0.01);

  if (tag === "circle" || tag === "ellipse" || tag === "rect" || tag === "polygon") {
    // Closed 2D primitives have real interior area unless explicitly degenerated in bbox check
    return true;
  }

  if (tag === "polyline") {
    return hasVisibleFill;
  }

  if (tag === "path") {
    if (hasVisibleFill) return true;
    const d = (el.getAttribute("d") ?? "").trim();
    // Closed outline path (`...Z`) encloses a 2D region; open stroke-only path is a curve/line
    return /z\s*$/i.test(d);
  }

  return false;
}

function mergeContiguousBoxes(
  boxes: BoundingBox[],
  gapToleranceX: number,
  gapToleranceY: number
): BoundingBox[] {
  const clusters = boxes.map((b) => ({ ...b }));
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i]!;
        const b = clusters[j]!;
        const overlapsX =
          a.x <= b.x2 + gapToleranceX && b.x <= a.x2 + gapToleranceX;
        const overlapsY =
          a.y <= b.y2 + gapToleranceY && b.y <= a.y2 + gapToleranceY;
        if (overlapsX && overlapsY) {
          clusters[i] = {
            x: Math.min(a.x, b.x),
            y: Math.min(a.y, b.y),
            x2: Math.max(a.x2, b.x2),
            y2: Math.max(a.y2, b.y2),
          };
          clusters.splice(j, 1);
          merged = true;
          break;
        }
      }
      if (merged) break;
    }
  }
  return clusters;
}

/**
 * Parses `camera.transition` with safe tolerance for missing/future fields.
 * Defaults to `"zoom_dive"` when `camera.dive_at_end === true` and `transition`
 * is omitted, or `"fade"` otherwise.
 */
export function parseRequestedCameraTransition(
  camera: (CameraSpec & { transition?: string | null }) | Record<string, unknown> | null | undefined
): CameraTransition {
  if (camera && typeof camera === "object") {
    const raw = (camera as { transition?: unknown }).transition;
    if (typeof raw === "string") {
      const normalized = raw.trim().toLowerCase() as CameraTransition;
      if (VALID_TRANSITIONS.has(normalized)) {
        return normalized;
      }
    }
    if ((camera as { dive_at_end?: unknown }).dive_at_end === true) {
      return "zoom_dive";
    }
  }
  return "fade";
}

/**
 * Evaluates whether `rawTarget` in `rt` is a genuine 2D part with area (`>= 4%`
 * of the stage in BOTH axes) rather than a line, label, or equation.
 */
export function evaluateZoomTarget(
  rt: SceneSvgRuntime,
  rawTarget?: string | null
): ZoomTargetEvaluation {
  if (!rawTarget || !rawTarget.trim()) {
    return {
      canZoom: false,
      reason: "missing_target",
      widthRatio: 0,
      heightRatio: 0,
      box: null,
    };
  }

  const trimmed = rawTarget.trim();
  if (NON_AREA_PREFIX_RE.test(trimmed)) {
    return {
      canZoom: false,
      reason: "semantic_non_area",
      widthRatio: 0,
      heightRatio: 0,
      box: null,
    };
  }

  const slug = normalizePartSlug(trimmed);
  if (!slug) {
    return {
      canZoom: false,
      reason: "missing_target",
      widthRatio: 0,
      heightRatio: 0,
      box: null,
    };
  }

  const matchedLabel = rt.labels.find((l) => l.slug === slug) ?? null;
  const labelName = matchedLabel?.name ?? "";

  if (EQUATION_CHARS_RE.test(labelName) || EQUATION_CHARS_RE.test(trimmed)) {
    return {
      canZoom: false,
      reason: "semantic_non_area",
      widthRatio: 0,
      heightRatio: 0,
      box: null,
    };
  }

  // Locate artwork groups matching `slug` (strictly excluding `g[data-label]` / leader annotations)
  const artworkGroups: Element[] = [];
  for (const node of Array.from(rt.svg.querySelectorAll("[data-part], g[id^='component-']"))) {
    if (
      node.closest("g[data-label]") ||
      node.closest("g[data-labels]") ||
      node.getAttribute("data-role") === "label" ||
      node.getAttribute("data-role") === "leader"
    ) {
      continue;
    }
    const partAttr = slugifyRaw(node.getAttribute("data-part") || "");
    if (partAttr === slug) {
      artworkGroups.push(node);
      continue;
    }
    if (!partAttr && node.id.startsWith("component-")) {
      const commentSlug = readFirstCommentSlug(node);
      if (commentSlug === slug) {
        artworkGroups.push(node);
      }
    }
  }

  if (artworkGroups.length === 0) {
    return {
      canZoom: false,
      reason: "label_only",
      widthRatio: 0,
      heightRatio: 0,
      box: null,
    };
  }

  if (
    NON_AREA_TOKEN_RE.test(slug) ||
    PURE_LINE_SLUG_RE.test(slug) ||
    NON_AREA_TOKEN_RE.test(labelName)
  ) {
    return {
      canZoom: false,
      reason: "semantic_non_area",
      widthRatio: 0,
      heightRatio: 0,
      box: null,
    };
  }

  const shapeSelector = "path, polygon, polyline, line, circle, ellipse, rect";
  const candidateShapes: SVGElement[] = [];
  for (const group of artworkGroups) {
    if (group.matches(shapeSelector)) {
      candidateShapes.push(group as SVGElement);
    }
    for (const child of Array.from(group.querySelectorAll(shapeSelector))) {
      if (!child.closest("g[data-label]")) {
        candidateShapes.push(child as SVGElement);
      }
    }
  }

  if (candidateShapes.length === 0) {
    // e.g. `<g data-part="equation-term"><text>E = mc²</text></g>`
    return {
      canZoom: false,
      reason: "semantic_non_area",
      widthRatio: 0,
      heightRatio: 0,
      box: null,
    };
  }

  // Check if any text inside the part group itself is an equation
  for (const group of artworkGroups) {
    const innerText = (group.textContent || "").trim();
    if (innerText && EQUATION_CHARS_RE.test(innerText)) {
      return {
        canZoom: false,
        reason: "semantic_non_area",
        widthRatio: 0,
        heightRatio: 0,
        box: null,
      };
    }
  }

  const stageRefVb: ViewBoxTuple = rt.authoredVb ?? rt.vb0;
  const stageW = Math.max(1, stageRefVb[2]);
  const stageH = Math.max(1, stageRefVb[3]);

  const areaBoxes: BoundingBox[] = [];
  let allBoxesUnion: BoundingBox | null = null;

  for (const shape of candidateShapes) {
    const pureBox = measureElementPureGeometryBox(shape, rt.svg);
    if (!pureBox) continue;
    allBoxesUnion = allBoxesUnion
      ? {
          x: Math.min(allBoxesUnion.x, pureBox.x),
          y: Math.min(allBoxesUnion.y, pureBox.y),
          x2: Math.max(allBoxesUnion.x2, pureBox.x2),
          y2: Math.max(allBoxesUnion.y2, pureBox.y2),
        }
      : { ...pureBox };

    if (hasFilled2DArea(shape)) {
      const w = pureBox.x2 - pureBox.x;
      const h = pureBox.y2 - pureBox.y;
      if (w > 0 && h > 0) {
        areaBoxes.push(pureBox);
      }
    }
  }

  if (areaBoxes.length === 0) {
    const rawW = allBoxesUnion ? (allBoxesUnion.x2 - allBoxesUnion.x) / stageW : 0;
    const rawH = allBoxesUnion ? (allBoxesUnion.y2 - allBoxesUnion.y) / stageH : 0;
    return {
      canZoom: false,
      reason: "line_or_stroke_only",
      widthRatio: rawW,
      heightRatio: rawH,
      box: allBoxesUnion,
    };
  }

  // Merge touching/adjacent sub-shapes of the same part (within 1.5% of stage),
  // while keeping scattered thin stripes separate so thin repeated lines don't fake a wide box.
  const clusters = mergeContiguousBoxes(
    areaBoxes,
    stageW * 0.015,
    stageH * 0.015
  );

  let bestCluster: BoundingBox = clusters[0]!;
  let bestArea = 0;
  for (const c of clusters) {
    const area = Math.max(0, c.x2 - c.x) * Math.max(0, c.y2 - c.y);
    if (area > bestArea) {
      bestArea = area;
      bestCluster = c;
    }
  }

  const widthRatio = (bestCluster.x2 - bestCluster.x) / stageW;
  const heightRatio = (bestCluster.y2 - bestCluster.y) / stageH;

  if (
    widthRatio < MIN_ZOOM_TARGET_STAGE_RATIO ||
    heightRatio < MIN_ZOOM_TARGET_STAGE_RATIO
  ) {
    return {
      canZoom: false,
      reason: "thin_bbox",
      widthRatio,
      heightRatio,
      box: bestCluster,
    };
  }

  return {
    canZoom: true,
    reason: "ok",
    widthRatio,
    heightRatio,
    box: bestCluster,
  };
}

/**
 * Resolves the effective camera transition for a segment, enforcing the
 * content-aware fallback (`zoom_dive` on a missing, line/label/equation, or
 * `< 4%` thin target -> `step_reveal`).
 */
export function resolveEffectiveCameraTransition(
  rt: SceneSvgRuntime | null,
  camera: (CameraSpec & { transition?: string | null }) | null | undefined,
  fallbackDiveInto?: string | null
): ResolvedCameraTransition {
  const requested = parseRequestedCameraTransition(camera);
  const targetSlug = camera?.push_to ?? fallbackDiveInto ?? null;
  const targetEvaluation =
    rt && targetSlug ? evaluateZoomTarget(rt, targetSlug) : null;

  if (requested === "zoom_dive") {
    if (!rt) {
      return {
        requested,
        effective: "step_reveal",
        fellBackToStepReveal: true,
        targetEvaluation: null,
      };
    }
    const evalResult = targetEvaluation ?? evaluateZoomTarget(rt, targetSlug);
    if (!evalResult.canZoom) {
      return {
        requested,
        effective: "step_reveal",
        fellBackToStepReveal: true,
        targetEvaluation: evalResult,
      };
    }
    return {
      requested,
      effective: "zoom_dive",
      fellBackToStepReveal: false,
      targetEvaluation: evalResult,
    };
  }

  return {
    requested,
    effective: requested,
    fellBackToStepReveal: false,
    targetEvaluation,
  };
}

/**
 * Returns true ONLY when within-segment camera zoom/push (`camera.zoom > 1`)
 * is safe to execute (i.e. NOT in `step_reveal`, and if `push_to` is set, the
 * target is a 2D area >= 4% of the stage, never a line, label, or equation).
 */
export function canPushCameraTowardTarget(
  rt: SceneSvgRuntime,
  camera: (CameraSpec & { transition?: string | null }) | null | undefined,
  fallbackDiveInto?: string | null
): boolean {
  const resolved = resolveEffectiveCameraTransition(rt, camera, fallbackDiveInto);
  if (resolved.effective === "step_reveal" || resolved.effective === "pan") {
    return false;
  }
  const rawTarget = camera?.push_to ?? fallbackDiveInto ?? null;
  if (!rawTarget) {
    return true;
  }
  const evalResult = resolved.targetEvaluation ?? evaluateZoomTarget(rt, rawTarget);
  return evalResult.canZoom;
}

/**
 * Duration (in seconds) for between-plate non-dive transitions.
 */
export function getTransitionDurationSec(mode: Exclude<CameraTransition, "zoom_dive">): number {
  switch (mode) {
    case "morph":
      return 0.72;
    case "pan":
      return 0.68;
    case "step_reveal":
      return 0.52;
    case "fade":
    default:
      return 0.48;
  }
}

/**
 * Applies CSS opacity & transform for normalized progress `rawU` in `[0, 1]`
 * between `outgoingLayer` and `incomingLayer` for `fade`, `morph`, `pan`, and `step_reveal`.
 */
export function applyLayerTransitionFrame(
  mode: Exclude<CameraTransition, "zoom_dive">,
  outgoingLayer: HTMLElement | null,
  incomingLayer: HTMLElement | null,
  rawU: number
): number {
  const u = clamp(rawU, 0, 1);
  const ease = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;

  if (mode === "morph") {
    if (outgoingLayer) {
      outgoingLayer.style.opacity = `${(1 - ease).toFixed(3)}`;
      outgoingLayer.style.transform = `scale(${(1 + 0.045 * ease).toFixed(4)})`;
      outgoingLayer.style.transformOrigin = "50% 50%";
    }
    if (incomingLayer) {
      incomingLayer.style.opacity = `${ease.toFixed(3)}`;
      incomingLayer.style.transform =
        u >= 1 ? "none" : `scale(${(0.955 + 0.045 * ease).toFixed(4)})`;
      incomingLayer.style.transformOrigin = "50% 50%";
    }
    return u;
  }

  if (mode === "pan") {
    const shiftOut = -7 * ease;
    const shiftIn = 7 * (1 - ease);
    if (outgoingLayer) {
      outgoingLayer.style.opacity = `${(1 - ease).toFixed(3)}`;
      outgoingLayer.style.transform = `translateX(${shiftOut.toFixed(2)}%)`;
    }
    if (incomingLayer) {
      incomingLayer.style.opacity = `${ease.toFixed(3)}`;
      incomingLayer.style.transform =
        u >= 1 ? "none" : `translateX(${shiftIn.toFixed(2)}%)`;
    }
    return u;
  }

  // `fade` and `step_reveal`: calm opacity cross-dissolve
  if (outgoingLayer) {
    outgoingLayer.style.opacity = `${(1 - ease).toFixed(3)}`;
    outgoingLayer.style.transform = "none";
  }
  if (incomingLayer) {
    incomingLayer.style.opacity = `${ease.toFixed(3)}`;
    incomingLayer.style.transform = "none";
  }
  return u;
}
