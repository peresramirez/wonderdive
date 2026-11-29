"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type RefObject,
} from "react";

export interface SpotlightRect {
  top: number;
  left: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

export interface SpotlightCandidateSpec {
  /** Value of `data-tour="<anchorAttr>"` to query. */
  anchorAttr: string;
  /** Extra breathing room (px) added around the element's bounding box. */
  padding: number;
  /** Corner radius (px) for the SVG cutout hole and spotlight ring. */
  borderRadius: number;
}

export interface SpotlightStepConfig {
  /**
   * Each group resolves at most ONE visible element (first candidate in priority order).
   * Step 4 uses two groups (`checkpoint` + `xp`) so both zones are cut out simultaneously.
   */
  targetGroups: readonly (readonly SpotlightCandidateSpec[])[];
  /** Preferred sides of the primary target on which to place the tooltip card. */
  preferredPlacements: readonly ("top" | "bottom" | "left" | "right")[];
  /** Whether to locate and highlight a sample interactive part inside the stage (Step 2). */
  highlightSamplePart?: boolean;
}

export interface SpotlightCutout extends SpotlightRect {
  id: string;
  anchorAttr: string;
  padding: number;
  borderRadius: number;
}

export interface SamplePartBeacon {
  cx: number;
  cy: number;
  rect: SpotlightRect;
  label: string;
  /** True when framing an existing visible SVG `<text>` label directly on the stage. */
  hasSvgLabel?: boolean;
}

export type TooltipPlacement = "top" | "bottom" | "left" | "right" | "center";
export type ArrowSide = "top" | "bottom" | "left" | "right";

export interface TooltipLayout {
  placement: TooltipPlacement;
  width: number;
  top: number;
  left: number;
  /** Offset in px along the arrow's edge (from left for top/bottom arrow, from top for left/right arrow). */
  arrowOffset: number | null;
  /** Edge of the tooltip card on which the arrow sits (pointing toward the target). */
  arrowSide: ArrowSide | null;
  /** True when no anchor for the current step is visible on screen (renders centered card without arrow). */
  isFallback: boolean;
}

export interface SpotlightSnapshot {
  viewport: { width: number; height: number };
  cutouts: SpotlightCutout[];
  primaryCutout: SpotlightCutout | null;
  samplePart: SamplePartBeacon | null;
  tooltip: TooltipLayout;
  reducedMotion: boolean;
}

const DEFAULT_TOOLTIP_WIDTH = 320;
const COMPACT_SIDE_TOOLTIP_WIDTH = 268;
const DEFAULT_TOOLTIP_HEIGHT = 176;
const ARROW_GAP = 14;
const VIEWPORT_MARGIN = 12;
const ARROW_EDGE_INSET = 22;
const MIN_VISIBLE_PX = 8;

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

export const STEP_SPOTLIGHT_CONFIGS: readonly SpotlightStepConfig[] = [
  // Step 1: Sidebar ▶ Play button in Controls -> "Press Play in Controls: sound and mic on."
  {
    targetGroups: [
      [
        { anchorAttr: "controls-play", padding: 6, borderRadius: 14 },
      ],
    ],
    preferredPlacements: ["left", "top", "bottom", "right"],
  },
  // Step 2: The stage (a sample part pulses) -> "Point at anything to pause and ask out loud."
  {
    targetGroups: [
      [{ anchorAttr: "stage", padding: 6, borderRadius: 18 }],
    ],
    preferredPlacements: ["right", "bottom", "top", "left"],
    highlightSamplePart: true,
  },
  // Step 3: A part card's Dive in / ✨ Create dive-in (or chapters strip dive marker)
  {
    targetGroups: [
      [
        { anchorAttr: "part-dive", padding: 7, borderRadius: 999 },
        { anchorAttr: "controls-dive", padding: 7, borderRadius: 999 },
        { anchorAttr: "chapter-dive", padding: 6, borderRadius: 999 },
        { anchorAttr: "dive-section", padding: 8, borderRadius: 16 },
      ],
    ],
    preferredPlacements: ["left", "bottom", "top", "right"],
  },
  // Step 4: Checkpoint marker in chapters strip + XP in the top bar
  {
    targetGroups: [
      [{ anchorAttr: "checkpoint", padding: 6, borderRadius: 999 }],
      [{ anchorAttr: "xp", padding: 6, borderRadius: 999 }],
    ],
    preferredPlacements: ["bottom", "left", "top", "right"],
  },
] as const;

function clampNum(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

export function detectReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function getViewportSize(): { width: number; height: number } {
  if (typeof window === "undefined") {
    return { width: 1280, height: 720 };
  }
  return {
    width: Math.max(320, window.innerWidth || 1280),
    height: Math.max(320, window.innerHeight || 720),
  };
}

function isHiddenByStyle(el: Element): boolean {
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return false;
  }
  let cur: Element | null = el;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const style = window.getComputedStyle(cur);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.opacity === "0"
    ) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

/**
 * Computes the visible on-screen rectangle for `el`, intersecting with the viewport
 * and any clipping overflow ancestors that have real layout dimensions.
 * Returns `null` when the element is hidden, zero-sized, or off-screen.
 */
export function getVisibleElementRect(
  el: Element,
  viewport: { width: number; height: number }
): SpotlightRect | null {
  if (isHiddenByStyle(el)) return null;

  const raw = el.getBoundingClientRect();
  if (raw.width <= 0 || raw.height <= 0) return null;

  let left = Math.max(0, raw.left);
  let top = Math.max(0, raw.top);
  let right = Math.min(viewport.width, raw.right);
  let bottom = Math.min(viewport.height, raw.bottom);

  // Respect scrollable / clipping ancestors (e.g. horizontal chapters-strip-track)
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    let parent = el.parentElement;
    while (parent && parent !== document.body && parent !== document.documentElement) {
      const ps = window.getComputedStyle(parent);
      const clipsX =
        ps.overflowX === "hidden" ||
        ps.overflowX === "auto" ||
        ps.overflowX === "scroll" ||
        ps.overflowX === "clip";
      const clipsY =
        ps.overflowY === "hidden" ||
        ps.overflowY === "auto" ||
        ps.overflowY === "scroll" ||
        ps.overflowY === "clip";

      if (clipsX || clipsY) {
        const pr = parent.getBoundingClientRect();
        // Only clip when ancestor actually has measured layout bounds (preserves jsdom mocks)
        if (pr.width > 0 && pr.height > 0) {
          if (clipsX) {
            left = Math.max(left, pr.left);
            right = Math.min(right, pr.right);
          }
          if (clipsY) {
            top = Math.max(top, pr.top);
            bottom = Math.min(bottom, pr.bottom);
          }
        }
      }
      parent = parent.parentElement;
    }
  }

  const width = right - left;
  const height = bottom - top;
  if (width < MIN_VISIBLE_PX || height < MIN_VISIBLE_PX) {
    return null;
  }

  return {
    left,
    top,
    right,
    bottom,
    width,
    height,
  };
}

function expandCutoutRect(
  rect: SpotlightRect,
  spec: SpotlightCandidateSpec,
  index: number,
  viewport: { width: number; height: number }
): SpotlightCutout {
  const pad = spec.padding;
  const left = Math.max(2, Math.round(rect.left - pad));
  const top = Math.max(2, Math.round(rect.top - pad));
  const right = Math.min(viewport.width - 2, Math.round(rect.right + pad));
  const bottom = Math.min(viewport.height - 2, Math.round(rect.bottom + pad));
  const width = Math.max(12, right - left);
  const height = Math.max(12, bottom - top);
  const maxRadius = Math.round(Math.min(width, height) / 2);

  return {
    id: `${spec.anchorAttr}-${index}`,
    anchorAttr: spec.anchorAttr,
    padding: pad,
    borderRadius: Math.min(spec.borderRadius, maxRadius),
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  };
}

function formatPartSlug(raw: string): string {
  return raw
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

const SAMPLE_SLUG_PRIORITY: Record<string, number> = {
  heart: 900,
  "left-ventricle": 750,
  myocardium: 650,
  mitochondrion: 600,
  "atp-synthase": 600,
  aorta: 350,
};

function measureSvgPartCompactRect(partEl: Element): {
  rect: DOMRect;
  hasTextRect: boolean;
} | null {
  // Prefer framing the crisp `<text>` label(s) of `g[data-label]` so the pulse hugs
  // the part name cleanly without spanning long leader lines across the diagram.
  const textNodes = Array.from(partEl.querySelectorAll("text"));
  let minL = Infinity;
  let minT = Infinity;
  let maxR = -Infinity;
  let maxB = -Infinity;
  for (const t of textNodes) {
    const tr = t.getBoundingClientRect();
    if (tr.width > 0 && tr.height > 0) {
      minL = Math.min(minL, tr.left);
      minT = Math.min(minT, tr.top);
      maxR = Math.max(maxR, tr.right);
      maxB = Math.max(maxB, tr.bottom);
    }
  }
  if (Number.isFinite(minL) && maxR > minL && maxB > minT) {
    return {
      rect: {
        left: minL,
        top: minT,
        right: maxR,
        bottom: maxB,
        width: maxR - minL,
        height: maxB - minT,
        x: minL,
        y: minT,
        toJSON: () => ({}),
      } as DOMRect,
      hasTextRect: true,
    };
  }

  const raw = partEl.getBoundingClientRect();
  if (raw.width <= 0 || raw.height <= 0) return null;

  if (raw.width <= 240 && raw.height <= 120) {
    return { rect: raw, hasTextRect: textNodes.length > 0 };
  }

  const subNodes = Array.from(partEl.querySelectorAll("circle, text"));
  for (const sub of subNodes) {
    const sr = sub.getBoundingClientRect();
    if (sr.width > 0 && sr.height > 0) {
      minL = Math.min(minL, sr.left);
      minT = Math.min(minT, sr.top);
      maxR = Math.max(maxR, sr.right);
      maxB = Math.max(maxB, sr.bottom);
    }
  }
  if (Number.isFinite(minL) && maxR > minL && maxB > minT) {
    return {
      rect: {
        left: minL,
        top: minT,
        right: maxR,
        bottom: maxB,
        width: maxR - minL,
        height: maxB - minT,
        x: minL,
        y: minT,
        toJSON: () => ({}),
      } as DOMRect,
      hasTextRect: textNodes.length > 0,
    };
  }

  return { rect: raw, hasTextRect: false };
}

/**
 * Finds a sample interactive part inside `[data-tour="stage"]` for Step 2 so a real
 * diagram label/part softly pulses on the stage.
 */
export function resolveStageSamplePart(
  stageEl: Element | null,
  stageRect: SpotlightRect,
  viewport: { width: number; height: number },
  rootDoc: Document = document
): SamplePartBeacon {
  const stageCx = stageRect.left + stageRect.width / 2;
  const stageCy = stageRect.top + stageRect.height / 2;

  // 1. Live F13 SVG mounted on stage: pick a visible `svg g[data-label]` / `[data-part]`
  if (stageEl) {
    const candidates = Array.from(
      stageEl.querySelectorAll("svg g[data-label], svg [data-part]")
    );

    let best: {
      rect: SpotlightRect;
      label: string;
      hasSvgLabel: boolean;
      score: number;
    } | null = null;

    for (const node of candidates) {
      if (isHiddenByStyle(node)) continue;
      const measured = measureSvgPartCompactRect(node);
      if (!measured) continue;
      const compact = measured.rect;

      const padX = measured.hasTextRect ? 10 : 8;
      const padY = measured.hasTextRect ? 5 : 6;
      const left = Math.max(stageRect.left + 8, compact.left - padX);
      const top = Math.max(stageRect.top + 8, compact.top - padY);
      const right = Math.min(stageRect.right - 8, compact.right + padX);
      const bottom = Math.min(stageRect.bottom - 8, compact.bottom + padY);
      if (right - left < 16 || bottom - top < 12) continue;

      const width = Math.max(48, Math.min(220, right - left));
      const height = Math.max(24, Math.min(84, bottom - top));
      const cx = (left + right) / 2;
      const cy = (top + bottom) / 2;
      const clampedLeft = clampNum(
        Math.round(cx - width / 2),
        stageRect.left + 8,
        stageRect.right - 8 - width
      );
      const clampedTop = clampNum(
        Math.round(cy - height / 2),
        stageRect.top + 8,
        stageRect.bottom - 8 - height
      );

      const rawSlug =
        node.getAttribute("data-label") || node.getAttribute("data-part") || "";
      const textContent = Array.from(node.querySelectorAll("text"))
        .map((t) => (t.textContent || "").trim())
        .filter(Boolean)
        .join(" ");
      const label = textContent || formatPartSlug(rawSlug) || "Sample part";

      const dist = Math.hypot(cx - stageCx, cy - stageCy);
      let score = -dist;
      if (node.getAttribute("data-voice-selected") === "true") {
        score += 10_000;
      }
      if (SAMPLE_SLUG_PRIORITY[rawSlug]) {
        score += SAMPLE_SLUG_PRIORITY[rawSlug]!;
      }

      if (!best || score > best.score) {
        best = {
          rect: {
            left: clampedLeft,
            top: clampedTop,
            width: Math.round(width),
            height: Math.round(height),
            right: Math.round(clampedLeft + width),
            bottom: Math.round(clampedTop + height),
          },
          label,
          hasSvgLabel: measured.hasTextRect,
          score,
        };
      }
    }

    if (best) {
      return {
        cx: Math.round(best.rect.left + best.rect.width / 2),
        cy: Math.round(best.rect.top + best.rect.height / 2),
        rect: best.rect,
        label: best.label,
        hasSvgLabel: best.hasSvgLabel,
      };
    }
  }

  // 2. While StartGate / BuildProgress is covering the stage, target the Plate 01 drawing preview
  const previewEl =
    rootDoc.querySelector('[data-testid="build-first-drawing"]') ??
    rootDoc.querySelector('[data-tour="stage-preview"]');
  if (previewEl) {
    const previewRect = getVisibleElementRect(previewEl, viewport);
    if (previewRect) {
      const w = Math.round(Math.min(132, Math.max(68, previewRect.width * 0.42)));
      const h = Math.round(Math.min(52, Math.max(32, previewRect.height * 0.24)));
      const cx = Math.round(previewRect.left + previewRect.width * 0.5);
      const cy = Math.round(previewRect.top + previewRect.height * 0.46);
      const left = clampNum(
        Math.round(cx - w / 2),
        previewRect.left + 6,
        previewRect.right - 6 - w
      );
      const top = clampNum(
        Math.round(cy - h / 2),
        previewRect.top + 6,
        previewRect.bottom - 6 - h
      );
      return {
        cx: Math.round(left + w / 2),
        cy: Math.round(top + h / 2),
        rect: {
          left,
          top,
          width: w,
          height: h,
          right: left + w,
          bottom: top + h,
        },
        label: "Sample part",
      };
    }
  }

  // 3. Generic stage focal point fallback (e.g. minimal stage container in tests)
  const fallbackW = Math.round(Math.min(132, Math.max(64, stageRect.width * 0.24)));
  const fallbackH = Math.round(Math.min(48, Math.max(30, stageRect.height * 0.16)));
  const fallbackCx = Math.round(stageRect.left + stageRect.width * 0.5);
  const fallbackCy = Math.round(stageRect.top + stageRect.height * 0.46);
  const fallbackLeft = clampNum(
    Math.round(fallbackCx - fallbackW / 2),
    stageRect.left + 6,
    stageRect.right - 6 - fallbackW
  );
  const fallbackTop = clampNum(
    Math.round(fallbackCy - fallbackH / 2),
    stageRect.top + 6,
    stageRect.bottom - 6 - fallbackH
  );

  return {
    cx: Math.round(fallbackLeft + fallbackW / 2),
    cy: Math.round(fallbackTop + fallbackH / 2),
    rect: {
      left: fallbackLeft,
      top: fallbackTop,
      width: fallbackW,
      height: fallbackH,
      right: fallbackLeft + fallbackW,
      bottom: fallbackTop + fallbackH,
    },
    label: "Sample part",
  };
}

function computeOverlapArea(a: SpotlightRect, b: SpotlightRect): number {
  const ox = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const oy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return ox * oy;
}

function buildSidePlacementCandidate(
  side: "top" | "bottom" | "left" | "right",
  primary: SpotlightCutout,
  allCutouts: readonly SpotlightCutout[],
  cardWidth: number,
  cardHeight: number,
  viewport: { width: number; height: number }
): {
  layout: TooltipLayout;
  fitsViewport: boolean;
  overlapArea: number;
} {
  const targetCx = primary.left + primary.width / 2;
  const targetCy = primary.top + primary.height / 2;

  let rawLeft = 0;
  let rawTop = 0;
  let fitsAxis = false;
  let arrowSide: ArrowSide = "top";

  if (side === "top") {
    rawTop = Math.round(primary.top - ARROW_GAP - cardHeight);
    rawLeft = Math.round(targetCx - cardWidth / 2);
    fitsAxis = rawTop >= VIEWPORT_MARGIN;
    arrowSide = "bottom";
  } else if (side === "bottom") {
    rawTop = Math.round(primary.bottom + ARROW_GAP);
    rawLeft = Math.round(targetCx - cardWidth / 2);
    fitsAxis = rawTop + cardHeight <= viewport.height - VIEWPORT_MARGIN;
    arrowSide = "top";
  } else if (side === "left") {
    rawLeft = Math.round(primary.left - ARROW_GAP - cardWidth);
    rawTop = Math.round(targetCy - cardHeight / 2);
    fitsAxis = rawLeft >= VIEWPORT_MARGIN;
    arrowSide = "right";
  } else {
    rawLeft = Math.round(primary.right + ARROW_GAP);
    rawTop = Math.round(targetCy - cardHeight / 2);
    fitsAxis = rawLeft + cardWidth <= viewport.width - VIEWPORT_MARGIN;
    arrowSide = "left";
  }

  const left = clampNum(
    rawLeft,
    VIEWPORT_MARGIN,
    viewport.width - VIEWPORT_MARGIN - cardWidth
  );
  const top = clampNum(
    rawTop,
    VIEWPORT_MARGIN,
    viewport.height - VIEWPORT_MARGIN - cardHeight
  );

  const cardRect: SpotlightRect = {
    left,
    top,
    width: cardWidth,
    height: cardHeight,
    right: left + cardWidth,
    bottom: top + cardHeight,
  };

  let overlapArea = 0;
  for (const cutout of allCutouts) {
    overlapArea += computeOverlapArea(cardRect, cutout);
  }

  const arrowOffset =
    side === "top" || side === "bottom"
      ? Math.round(
          clampNum(
            targetCx - left,
            ARROW_EDGE_INSET,
            Math.max(ARROW_EDGE_INSET, cardWidth - ARROW_EDGE_INSET)
          )
        )
      : Math.round(
          clampNum(
            targetCy - top,
            ARROW_EDGE_INSET,
            Math.max(ARROW_EDGE_INSET, cardHeight - ARROW_EDGE_INSET)
          )
        );

  return {
    layout: {
      placement: side,
      width: cardWidth,
      top,
      left,
      arrowOffset,
      arrowSide,
      isFallback: false,
    },
    fitsViewport: fitsAxis,
    overlapArea,
  };
}

/**
 * Pure layout calculator for positioning the tour tooltip next to `primaryCutout`
 * with an arrow, or falling back to a centered card when no anchor is on screen.
 */
export function computeTooltipLayout(options: {
  primaryCutout: SpotlightCutout | null;
  allCutouts: readonly SpotlightCutout[];
  preferredPlacements: readonly ("top" | "bottom" | "left" | "right")[];
  viewport: { width: number; height: number };
  measuredHeight?: number;
}): TooltipLayout {
  const {
    primaryCutout,
    allCutouts,
    preferredPlacements,
    viewport,
    measuredHeight,
  } = options;

  const standardWidth = Math.min(
    DEFAULT_TOOLTIP_WIDTH,
    Math.max(240, viewport.width - VIEWPORT_MARGIN * 2)
  );
  const cardHeight = Math.max(120, measuredHeight || DEFAULT_TOOLTIP_HEIGHT);

  // Fallback: no anchor on screen -> centered card without directional arrow
  if (!primaryCutout || allCutouts.length === 0) {
    return {
      placement: "center",
      width: standardWidth,
      left: Math.max(
        VIEWPORT_MARGIN,
        Math.round((viewport.width - standardWidth) / 2)
      ),
      top: Math.max(
        VIEWPORT_MARGIN,
        Math.round((viewport.height - cardHeight) / 2)
      ),
      arrowOffset: null,
      arrowSide: null,
      isFallback: true,
    };
  }

  // Pass 1: Standard width on preferred side with zero cutout overlap
  const standardCandidates = preferredPlacements.map((side) =>
    buildSidePlacementCandidate(
      side,
      primaryCutout,
      allCutouts,
      standardWidth,
      cardHeight,
      viewport
    )
  );

  const cleanStandard = standardCandidates.find(
    (c) => c.fitsViewport && c.overlapArea === 0
  );
  if (cleanStandard) {
    return cleanStandard.layout;
  }

  // Pass 2: Compact width for side gutters (e.g. 288px ControlsPanel gutter next to 16:9 stage)
  if (viewport.width >= 768 && COMPACT_SIDETOOLTIP_OK(standardWidth)) {
    const compactWidth = Math.min(COMPACT_SIDE_TOOLTIP_WIDTH, standardWidth);
    for (const side of preferredPlacements) {
      if (side !== "left" && side !== "right") continue;
      const compactCandidate = buildSidePlacementCandidate(
        side,
        primaryCutout,
        allCutouts,
        compactWidth,
        cardHeight,
        viewport
      );
      if (compactCandidate.fitsViewport && compactCandidate.overlapArea === 0) {
        return compactCandidate.layout;
      }
    }
  }

  // Pass 3: Pick candidate with minimum overlap area (preferring ones that fit viewport)
  const sorted = [...standardCandidates].sort((a, b) => {
    if (a.fitsViewport !== b.fitsViewport) {
      return a.fitsViewport ? -1 : 1;
    }
    return a.overlapArea - b.overlapArea;
  });

  return sorted[0]!.layout;
}

function COMPACT_SIDETOOLTIP_OK(standardWidth: number): boolean {
  return standardWidth > COMPACT_SIDE_TOOLTIP_WIDTH;
}

/**
 * Resolves the live DOM spotlight cutouts, sample-part beacon, and tooltip layout
 * for a given 0-based tour step (`0..3`).
 */
export function measureSpotlightStep(
  stepIndex: number,
  tooltipHeight?: number,
  rootDoc: Document = document
): Omit<SpotlightSnapshot, "reducedMotion"> {
  const viewport = getViewportSize();
  const clampedIdx = clampNum(
    stepIndex,
    0,
    STEP_SPOTLIGHT_CONFIGS.length - 1
  );
  const stepConfig = STEP_SPOTLIGHT_CONFIGS[clampedIdx]!;

  const cutouts: SpotlightCutout[] = [];
  let matchedStageEl: Element | null = null;

  stepConfig.targetGroups.forEach((group, groupIdx) => {
    for (const candidate of group) {
      const elements = Array.from(
        rootDoc.querySelectorAll(`[data-tour="${candidate.anchorAttr}"]`)
      );
      for (const el of elements) {
        const visibleRect = getVisibleElementRect(el, viewport);
        if (!visibleRect) continue;
        cutouts.push(expandCutoutRect(visibleRect, candidate, groupIdx, viewport));
        if (candidate.anchorAttr === "stage" && !matchedStageEl) {
          matchedStageEl = el;
        }
        return;
      }
    }
  });

  const primaryCutout = cutouts[0] ?? null;

  let samplePart: SamplePartBeacon | null = null;
  if (stepConfig.highlightSamplePart && primaryCutout) {
    samplePart = resolveStageSamplePart(
      matchedStageEl,
      primaryCutout,
      viewport,
      rootDoc
    );
  }

  const tooltip = computeTooltipLayout({
    primaryCutout,
    allCutouts: cutouts,
    preferredPlacements: stepConfig.preferredPlacements,
    viewport,
    measuredHeight: tooltipHeight,
  });

  return {
    viewport,
    cutouts,
    primaryCutout,
    samplePart,
    tooltip,
  };
}

export interface UseSpotlightOptions {
  open: boolean;
  stepIndex: number;
  tooltipRef: RefObject<HTMLElement | null>;
}

/**
 * Tracks the active tour step's `[data-tour="…"]` anchor(s), computes SVG mask
 * cutout geometry + tooltip arrow placement, follows resize/scroll/DOM updates,
 * and subscribes to `prefers-reduced-motion: reduce`.
 */
export function useSpotlight({
  open,
  stepIndex,
  tooltipRef,
}: UseSpotlightOptions): SpotlightSnapshot {
  const [reducedMotion, setReducedMotion] = useState<boolean>(() =>
    detectReducedMotion()
  );

  const [snapshot, setSnapshot] = useState<
    Omit<SpotlightSnapshot, "reducedMotion">
  >(() =>
    typeof document !== "undefined" && open
      ? measureSpotlightStep(stepIndex)
      : {
          viewport: { width: 1280, height: 720 },
          cutouts: [],
          primaryCutout: null,
          samplePart: null,
          tooltip: computeTooltipLayout({
            primaryCutout: null,
            allCutouts: [],
            preferredPlacements: ["top"],
            viewport: { width: 1280, height: 720 },
          }),
        }
  );

  // Subscribe to OS / browser `prefers-reduced-motion` changes
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(mql.matches);
    const onChange = (ev: MediaQueryListEvent) => {
      setReducedMotion(ev.matches);
    };
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, []);

  const recompute = useCallback(() => {
    if (!open || typeof document === "undefined") return;
    const measuredH = tooltipRef.current?.offsetHeight || undefined;
    const next = measureSpotlightStep(stepIndex, measuredH, document);
    setSnapshot((prev) => {
      if (areSnapshotsEqual(prev, next)) return prev;
      return next;
    });
  }, [open, stepIndex, tooltipRef]);

  // Measure synchronously on open / step change so there is zero positioning flash
  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    recompute();
  }, [open, recompute, stepIndex]);

  // Follow window resize, nested scroll, element resize, and dynamic DOM mounts (e.g. lesson/SVG load)
  useEffect(() => {
    if (!open || typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    let rafId: number | null = null;
    const scheduleRecompute = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        recompute();
      });
    };

    const onImmediateLayout = () => {
      recompute();
    };

    window.addEventListener("resize", onImmediateLayout);
    window.addEventListener("scroll", onImmediateLayout, true);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        recompute();
      });
      ro.observe(document.documentElement);
      for (const el of document.querySelectorAll("[data-tour]")) {
        ro.observe(el);
      }
      if (tooltipRef.current) {
        ro.observe(tooltipRef.current);
      }
    }

    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      mo = new MutationObserver((mutations) => {
        // Ignore mutations inside the tour overlay itself to avoid feedback loops
        const relevant = mutations.some((m) => {
          const targetNode = m.target as Element | null;
          if (!targetNode) return false;
          if (
            typeof targetNode.closest === "function" &&
            targetNode.closest('[data-tour-overlay-root="true"]')
          ) {
            return false;
          }
          return true;
        });
        if (relevant) {
          scheduleRecompute();
        }
      });
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-tour", "data-open", "data-can-play", "style", "class"],
      });
    }

    return () => {
      window.removeEventListener("resize", onImmediateLayout);
      window.removeEventListener("scroll", onImmediateLayout, true);
      ro?.disconnect();
      mo?.disconnect();
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [open, recompute, stepIndex, tooltipRef]);

  return useMemo(
    () => ({
      ...snapshot,
      reducedMotion,
    }),
    [reducedMotion, snapshot]
  );
}

function areRectsEqual(a: SpotlightRect, b: SpotlightRect): boolean {
  return (
    a.left === b.left &&
    a.top === b.top &&
    a.width === b.width &&
    a.height === b.height
  );
}

function areSnapshotsEqual(
  a: Omit<SpotlightSnapshot, "reducedMotion">,
  b: Omit<SpotlightSnapshot, "reducedMotion">
): boolean {
  if (
    a.viewport.width !== b.viewport.width ||
    a.viewport.height !== b.viewport.height
  ) {
    return false;
  }
  if (a.cutouts.length !== b.cutouts.length) return false;
  for (let i = 0; i < a.cutouts.length; i++) {
    const ca = a.cutouts[i]!;
    const cb = b.cutouts[i]!;
    if (
      ca.anchorAttr !== cb.anchorAttr ||
      ca.borderRadius !== cb.borderRadius ||
      !areRectsEqual(ca, cb)
    ) {
      return false;
    }
  }
  if (Boolean(a.samplePart) !== Boolean(b.samplePart)) return false;
  if (a.samplePart && b.samplePart) {
    if (
      a.samplePart.label !== b.samplePart.label ||
      !areRectsEqual(a.samplePart.rect, b.samplePart.rect)
    ) {
      return false;
    }
  }
  return (
    a.tooltip.placement === b.tooltip.placement &&
    a.tooltip.width === b.tooltip.width &&
    a.tooltip.top === b.tooltip.top &&
    a.tooltip.left === b.tooltip.left &&
    a.tooltip.arrowOffset === b.tooltip.arrowOffset &&
    a.tooltip.arrowSide === b.tooltip.arrowSide &&
    a.tooltip.isFallback === b.tooltip.isFallback
  );
}
