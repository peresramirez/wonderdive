import type { Scene, ScenePart } from "@/lib/types";
import type { ActiveDiveBadge } from "./badge-store";

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PositionedDiveBadge extends ActiveDiveBadge {
  /** Stage-relative left pixel coordinate. */
  x: number;
  /** Stage-relative top pixel coordinate. */
  y: number;
  /** Badge pill width in px. */
  width: number;
  /** Badge pill height in px. */
  height: number;
  /** Stage-relative anchor point (part dot / box center). */
  anchorX: number;
  anchorY: number;
}

export interface StageSizeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface RawPartCandidate {
  partKey: string;
  name: string;
  svgAnchorX: number;
  svgAnchorY: number;
  anchorX: number;
  anchorY: number;
  partBox: PixelRect;
  textRect: PixelRect | null;
  hasDive: boolean;
  isSceneDiveDoor: boolean;
}

const BADGE_HEIGHT = 19;
const BADGE_WIDTH_SHORT = 26;
const BADGE_WIDTH_WIDE = 31;
const STAGE_MARGIN_X = 8;
const TOP_SAFE_MARGIN = 40;
const BOTTOM_SAFE_MARGIN = 62;
const COLLISION_PAD = 3;

function formatPartSlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function parseViewBox(
  svg: SVGSVGElement
): [number, number, number, number] {
  const raw = svg.getAttribute("viewBox");
  if (raw) {
    const nums = raw
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (
      nums.length === 4 &&
      nums.every(Number.isFinite) &&
      nums[2] > 0 &&
      nums[3] > 0
    ) {
      return [nums[0], nums[1], nums[2], nums[3]];
    }
  }
  return [0, 0, 640, 360];
}

function projectSvgPoint(
  svg: SVGSVGElement,
  sx: number,
  sy: number,
  stageRect: StageSizeRect,
  vb: [number, number, number, number]
): { x: number; y: number } {
  try {
    if (typeof svg.getScreenCTM === "function") {
      const ctm = svg.getScreenCTM();
      if (
        ctm &&
        [ctm.a, ctm.b, ctm.c, ctm.d, ctm.e, ctm.f].every(Number.isFinite) &&
        Math.abs(ctm.a * ctm.d - ctm.b * ctm.c) > 1e-9
      ) {
        return {
          x: ctm.a * sx + ctm.c * sy + ctm.e - stageRect.left,
          y: ctm.b * sx + ctm.d * sy + ctm.f - stageRect.top,
        };
      }
    }
  } catch {
    // Fallback to analytical preserveAspectRatio="xMidYMid meet"
  }

  const [vx, vy, vw, vh] = vb;
  const sw = Math.max(1, stageRect.width);
  const sh = Math.max(1, stageRect.height);
  const scale = Math.min(sw / vw, sh / vh);
  const offsetX = (sw - vw * scale) / 2;
  const offsetY = (sh - vh * scale) / 2;

  return {
    x: offsetX + (sx - vx) * scale,
    y: offsetY + (sy - vy) * scale,
  };
}

function measureTextGroupRect(
  g: SVGGElement,
  svg: SVGSVGElement,
  stageRect: StageSizeRect,
  vb: [number, number, number, number]
): { rect: PixelRect | null; svgCenter: { x: number; y: number } | null } {
  const texts = Array.from(g.querySelectorAll("text"));
  if (texts.length === 0) return { rect: null, svgCenter: null };

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const t of texts) {
    const r = t.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && stageRect.width > 0) {
      minX = Math.min(minX, r.left - stageRect.left);
      minY = Math.min(minY, r.top - stageRect.top);
      maxX = Math.max(maxX, r.right - stageRect.left);
      maxY = Math.max(maxY, r.bottom - stageRect.top);
      continue;
    }

    // Fallback estimation for jsdom or pre-layout environments
    const tx = parseFloat(t.getAttribute("x") || "0") || 0;
    const ty = parseFloat(t.getAttribute("y") || "0") || 0;
    const fs = Math.max(8, parseFloat(t.getAttribute("font-size") || "13") || 13);
    const content = (t.textContent || "").trim();
    const estSvgW = Math.max(20, content.length * fs * 0.62);
    const anchor = (t.getAttribute("text-anchor") || "start").toLowerCase();
    const sx1 =
      anchor === "end"
        ? tx - estSvgW
        : anchor === "middle"
          ? tx - estSvgW / 2
          : tx;
    const sx2 = sx1 + estSvgW;
    const sy1 = ty - fs * 0.9;
    const sy2 = ty + fs * 0.32;

    const p1 = projectSvgPoint(svg, sx1, sy1, stageRect, vb);
    const p2 = projectSvgPoint(svg, sx2, sy2, stageRect, vb);
    minX = Math.min(minX, p1.x, p2.x);
    minY = Math.min(minY, p1.y, p2.y);
    maxX = Math.max(maxX, p1.x, p2.x);
    maxY = Math.max(maxY, p1.y, p2.y);
  }

  const firstText = texts[0];
  const rawTx = parseFloat(firstText.getAttribute("x") || "NaN");
  const rawTy = parseFloat(firstText.getAttribute("y") || "NaN");
  const svgCenter =
    Number.isFinite(rawTx) && Number.isFinite(rawTy)
      ? { x: rawTx, y: rawTy }
      : null;

  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) {
    return { rect: null, svgCenter };
  }

  return {
    rect: {
      x: minX,
      y: minY,
      width: maxX - minX,
      height: maxY - minY,
    },
    svgCenter,
  };
}

function measurePartShapeBox(
  svg: SVGSVGElement,
  partKey: string,
  stageRect: StageSizeRect
): PixelRect | null {
  const groups = Array.from(svg.querySelectorAll("g[data-part]")).filter(
    (el) => el.getAttribute("data-part") === partKey
  );
  if (groups.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const grp of groups) {
    const r = grp.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      minX = Math.min(minX, r.left - stageRect.left);
      minY = Math.min(minY, r.top - stageRect.top);
      maxX = Math.max(maxX, r.right - stageRect.left);
      maxY = Math.max(maxY, r.bottom - stageRect.top);
    }
  }

  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return null;
  return {
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

export function rectsOverlap(a: PixelRect, b: PixelRect, pad = 0): boolean {
  return !(
    a.x + a.width + pad <= b.x ||
    b.x + b.width + pad <= a.x ||
    a.y + a.height + pad <= b.y ||
    b.y + b.height + pad <= a.y
  );
}

export function overlapArea(a: PixelRect, b: PixelRect, pad = 0): number {
  const ox = Math.min(a.x + a.width + pad, b.x + b.width + pad) - Math.max(a.x, b.x);
  const oy = Math.min(a.y + a.height + pad, b.y + b.height + pad) - Math.max(a.y, b.y);
  if (ox <= 0 || oy <= 0) return 0;
  return ox * oy;
}

function clampRectToSafeBounds(
  rect: PixelRect,
  stageW: number,
  stageH: number
): PixelRect {
  const minX = STAGE_MARGIN_X;
  const maxX = Math.max(minX, stageW - rect.width - STAGE_MARGIN_X);
  const minY = Math.min(TOP_SAFE_MARGIN, Math.max(4, stageH * 0.1));
  const maxY = Math.max(
    minY,
    stageH - rect.height - Math.min(BOTTOM_SAFE_MARGIN, stageH * 0.16)
  );
  return {
    x: Math.min(maxX, Math.max(minX, rect.x)),
    y: Math.min(maxY, Math.max(minY, rect.y)),
    width: rect.width,
    height: rect.height,
  };
}

function generateCandidates(
  anchorX: number,
  anchorY: number,
  partBox: PixelRect,
  bw: number,
  bh: number,
  stageW: number,
  stageH: number
): PixelRect[] {
  const out: PixelRect[] = [];
  const push = (x: number, y: number) => {
    out.push(clampRectToSafeBounds({ x, y, width: bw, height: bh }, stageW, stageH));
  };

  // 1. Tightly anchored around the part's leader dot / anchor
  push(anchorX + 7, anchorY - bh - 4);
  push(anchorX - bw - 7, anchorY - bh - 4);
  push(anchorX + 7, anchorY + 5);
  push(anchorX - bw - 7, anchorY + 5);
  push(anchorX - bw / 2, anchorY - bh - 7);
  push(anchorX - bw / 2, anchorY + 7);
  push(anchorX + 9, anchorY - bh / 2);
  push(anchorX - bw - 9, anchorY - bh / 2);

  // 2. Part box perimeter corners (when the part has a meaningful drawn box)
  if (partBox.width >= 16 && partBox.height >= 16) {
    const pcx = partBox.x + partBox.width / 2;
    const pcy = partBox.y + partBox.height / 2;
    push(pcx - bw / 2, pcy - bh / 2);
    push(partBox.x + 2, partBox.y + 2);
    push(partBox.x + partBox.width - bw - 2, partBox.y + 2);
    push(partBox.x + 2, partBox.y + partBox.height - bh - 2);
    push(
      partBox.x + partBox.width - bw - 2,
      partBox.y + partBox.height - bh - 2
    );
  }

  // 3. Expanding radial search rings around anchor to guarantee zero overlap even on dense scenes
  const radii = [22, 34, 48, 64, 82, 104];
  const angles = 16;
  for (const r of radii) {
    for (let i = 0; i < angles; i++) {
      const theta = (i * Math.PI * 2) / angles - Math.PI / 4;
      push(
        anchorX + Math.cos(theta) * r - bw / 2,
        anchorY + Math.sin(theta) * r - bh / 2
      );
    }
  }

  return out;
}

/**
 * Computes deterministic, reading-order `D1`, `D2`, `D3`… dive badge positions
 * from F13 SVG part boxes & leader dots while strictly avoiding overlap with
 * SVG `<text>` labels, other badges, top HUD pills, and bottom captions.
 */
export function computeDiveBadgeLayout(options: {
  svg: SVGSVGElement | null;
  stageRect: StageSizeRect | null;
  scene?: Scene | null;
  allParts?: ScenePart[];
  isBonus?: boolean;
  readyExplainerParts?: ReadonlySet<string> | string[];
}): PositionedDiveBadge[] {
  const {
    svg,
    stageRect,
    scene = null,
    allParts = [],
    isBonus,
    readyExplainerParts,
  } = options;
  if (!svg || !stageRect || stageRect.width <= 0 || stageRect.height <= 0) {
    return [];
  }

  const labelGroups = Array.from(
    svg.querySelectorAll<SVGGElement>("g[data-label]")
  );
  if (labelGroups.length === 0) return [];

  const vb = parseViewBox(svg);
  const effectiveIsBonus = isBonus ?? options.scene === null;
  const readySet =
    readyExplainerParts instanceof Set
      ? readyExplainerParts
      : new Set(readyExplainerParts ?? []);

  // Bonus / dive-in plates have no parent `Scene` entry: they use strictly the
  // parts and `<text>` labels drawn on their own SVG (never parent-lesson `allParts`).
  const scenePartMap = new Map<string, ScenePart>();
  if (!effectiveIsBonus) {
    for (const p of allParts) {
      scenePartMap.set(p.part_key, p);
    }
    for (const p of scene?.parts ?? []) {
      scenePartMap.set(p.part_key, p);
    }
  }

  const seenKeys = new Set<string>();
  const rawCandidates: RawPartCandidate[] = [];
  const labelTextObstacles: PixelRect[] = [];

  for (const g of labelGroups) {
    const partKey = (g.getAttribute("data-label") || "").trim();
    if (!partKey || seenKeys.has(partKey)) continue;
    seenKeys.add(partKey);

    const { rect: textRect, svgCenter: textSvgCenter } = measureTextGroupRect(
      g,
      svg,
      stageRect,
      vb
    );
    if (textRect) {
      labelTextObstacles.push(textRect);
    }

    const dot = g.querySelector("circle");
    const rawCx = dot ? parseFloat(dot.getAttribute("cx") || "NaN") : NaN;
    const rawCy = dot ? parseFloat(dot.getAttribute("cy") || "NaN") : NaN;

    let svgAnchorX: number;
    let svgAnchorY: number;
    if (Number.isFinite(rawCx) && Number.isFinite(rawCy)) {
      svgAnchorX = rawCx;
      svgAnchorY = rawCy;
    } else if (textSvgCenter) {
      svgAnchorX = textSvgCenter.x;
      svgAnchorY = textSvgCenter.y;
    } else {
      svgAnchorX = vb[0] + vb[2] / 2;
      svgAnchorY = vb[1] + vb[3] / 2;
    }

    const projected = projectSvgPoint(
      svg,
      svgAnchorX,
      svgAnchorY,
      stageRect,
      vb
    );
    const shapeBox = measurePartShapeBox(svg, partKey, stageRect);
    const partBox: PixelRect = shapeBox ?? {
      x: projected.x - 10,
      y: projected.y - 10,
      width: 20,
      height: 20,
    };

    const meta = scenePartMap.get(partKey);
    const domTextName = Array.from(g.querySelectorAll("text"))
      .map((t) => (t.textContent || "").trim())
      .filter(Boolean)
      .join(" ");
    const name = meta?.name || domTextName || formatPartSlug(partKey);

    const isSceneDiveDoor = Boolean(
      !effectiveIsBonus && scene?.dive_into && scene.dive_into === partKey
    );
    const hasDive = effectiveIsBonus
      ? false
      : isSceneDiveDoor || Boolean(meta?.has_explainer) || readySet.has(partKey);

    rawCandidates.push({
      partKey,
      name,
      svgAnchorX,
      svgAnchorY,
      anchorX: projected.x,
      anchorY: projected.y,
      partBox,
      textRect,
      hasDive,
      isSceneDiveDoor,
    });
  }

  // Also protect any loose `<text>` nodes outside `g[data-label]` from badge overlap
  for (const looseText of Array.from(svg.querySelectorAll("text"))) {
    if (looseText.closest("g[data-label]")) continue;
    const r = looseText.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      labelTextObstacles.push({
        x: r.left - stageRect.left,
        y: r.top - stageRect.top,
        width: r.width,
        height: r.height,
      });
    }
  }

  // Stable reading order in static SVG user-space (invariant to viewBox zoom/pan):
  // row bands top-to-bottom based on the parts' own vertical span, then left-to-right.
  const anchorYs = rawCandidates.map((c) => c.svgAnchorY);
  const spanY =
    anchorYs.length > 1
      ? Math.max(...anchorYs) - Math.min(...anchorYs)
      : vb[3];
  const rowBand = Math.max(18, spanY * 0.09);
  const sorted = [...rawCandidates].sort((a, b) => {
    const rowA = Math.round(a.svgAnchorY / rowBand);
    const rowB = Math.round(b.svgAnchorY / rowBand);
    if (rowA !== rowB) return rowA - rowB;
    if (Math.abs(a.svgAnchorX - b.svgAnchorX) > 2) {
      return a.svgAnchorX - b.svgAnchorX;
    }
    return a.partKey.localeCompare(b.partKey);
  });

  const placedBadgeRects: PixelRect[] = [];
  const positioned: PositionedDiveBadge[] = [];

  sorted.forEach((item, idx) => {
    const index = idx + 1;
    const label = `D${index}`;
    const bw = label.length >= 3 ? BADGE_WIDTH_WIDE : BADGE_WIDTH_SHORT;
    const bh = BADGE_HEIGHT;

    const candidates = generateCandidates(
      item.anchorX,
      item.anchorY,
      item.partBox,
      bw,
      bh,
      stageRect.width,
      stageRect.height
    );

    let bestRect = candidates[0];
    let bestScore = Infinity;

    for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
      const cand = candidates[cIdx];
      let textPenalty = 0;
      for (const obs of labelTextObstacles) {
        if (rectsOverlap(cand, obs, COLLISION_PAD)) {
          textPenalty += overlapArea(cand, obs, COLLISION_PAD) + 200;
        }
      }

      let badgePenalty = 0;
      for (const prev of placedBadgeRects) {
        if (rectsOverlap(cand, prev, COLLISION_PAD)) {
          badgePenalty += overlapArea(cand, prev, COLLISION_PAD) + 120;
        }
      }

      if (textPenalty === 0 && badgePenalty === 0) {
        bestRect = cand;
        bestScore = 0;
        break;
      }

      // Strongly prioritize avoiding text overlap over distance from anchor
      const distPenalty = cIdx * 0.25;
      const score = textPenalty * 10 + badgePenalty * 4 + distPenalty;
      if (score < bestScore) {
        bestScore = score;
        bestRect = cand;
      }
    }

    placedBadgeRects.push(bestRect);
    positioned.push({
      label,
      index,
      partKey: item.partKey,
      name: item.name,
      hasDive: item.hasDive,
      isSceneDiveDoor: item.isSceneDiveDoor,
      x: Math.round(bestRect.x * 10) / 10,
      y: Math.round(bestRect.y * 10) / 10,
      width: bw,
      height: bh,
      anchorX: Math.round(item.anchorX * 10) / 10,
      anchorY: Math.round(item.anchorY * 10) / 10,
    });
  });

  return positioned;
}
