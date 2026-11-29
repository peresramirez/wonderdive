import { ApiClientError } from "@/lib/api";
import { getApiBaseUrl, isFixtureMode } from "@/lib/env";
import type { SelectedArea, SelectedAreaBBox } from "@/lib/player-store";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import type {
  ApiErrorResponse,
  ExplainerCreateResponse,
  Scene,
} from "@/lib/types";

/** Minimum screen drag distance (px) on each axis to distinguish a box drag from a tap/click. */
export const MIN_AREA_DRAG_PX = 6;

export interface ClientPoint {
  clientX: number;
  clientY: number;
}

export interface OverlayPixelRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface AffineMatrix2D {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
  inverse?: () => AffineMatrix2D;
}

function roundCoord(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseViewBox(
  svg: SVGSVGElement
): [number, number, number, number] | null {
  const raw = svg.getAttribute("viewBox");
  if (!raw) return null;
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
  return null;
}

/**
 * Locates the active stage `<svg>` element:
 * 1. Prefers `svg[data-stage-svg]` / `[data-stage-svg] svg` exposed by the player.
 * 2. Falls back to the active visible SVG layer inside `[data-testid="player-stage"]`.
 * 3. Falls back to `.stage-screen svg` or any viewBox/labelled SVG outside `VoiceLayer`.
 */
export function findStageSvg(
  root: ParentNode = typeof document !== "undefined" ? document : ({} as ParentNode)
): SVGSVGElement | null {
  if (!root || typeof root.querySelector !== "function") return null;

  const explicit =
    root.querySelector<SVGSVGElement>("svg[data-stage-svg]") ??
    root.querySelector<SVGSVGElement>("[data-stage-svg] svg");
  if (explicit) return explicit;

  const playerStage = root.querySelector<HTMLElement>(
    '[data-testid="player-stage"]'
  );
  if (playerStage) {
    const layers = Array.from(
      playerStage.querySelectorAll<HTMLElement>(
        '[data-testid="stage-layer-a"], [data-testid="stage-layer-b"]'
      )
    );
    const activeLayer = layers.find(
      (layer) =>
        layer.style.opacity !== "0" && layer.style.pointerEvents !== "none"
    );
    const activeSvg = activeLayer?.querySelector<SVGSVGElement>("svg");
    if (activeSvg) return activeSvg;
    const fallbackStageSvg = playerStage.querySelector<SVGSVGElement>("svg");
    if (fallbackStageSvg) return fallbackStageSvg;
  }

  const allSvgs = Array.from(root.querySelectorAll<SVGSVGElement>("svg"));
  for (const svg of allSvgs) {
    if (svg.closest('[data-stub="VoiceLayer"]')) continue;
    if (
      svg.closest(".stage-screen") ||
      svg.hasAttribute("data-stage-svg") ||
      svg.querySelector("[data-label], [data-part]") ||
      svg.hasAttribute("viewBox")
    ) {
      return svg;
    }
  }

  return null;
}

/**
 * Finds the stage wrapper element hosting the active SVG so the voice layer's
 * drag overlay aligns accurately over the video stage.
 */
export function findStageContainer(
  svg: SVGSVGElement | null,
  root: ParentNode = typeof document !== "undefined" ? document : ({} as ParentNode)
): HTMLElement | null {
  if (svg) {
    const stageHost =
      svg.closest<HTMLElement>('[data-testid="player-stage"], .stage-screen') ??
      svg.parentElement?.closest<HTMLElement>("[data-stage-svg]") ??
      null;
    if (stageHost) return stageHost;
    if (svg.parentElement) return svg.parentElement;
  }
  if (!root || typeof root.querySelector !== "function") return null;
  return root.querySelector<HTMLElement>(
    '[data-testid="player-stage"], .stage-screen'
  );
}

/**
 * Converts a viewport client point `(clientX, clientY)` into SVG user-space
 * coordinates using `svg.getScreenCTM()` (with analytical affine inversion when
 * `createSVGPoint` / `inverse()` are omitted in headless test DOMs, and a
 * `getBoundingClientRect` + `viewBox` fallback only when `getScreenCTM()` is null).
 */
export function clientPointToSvgPoint(
  svg: SVGSVGElement,
  clientX: number,
  clientY: number
): { x: number; y: number } | null {
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;

  let ctm: AffineMatrix2D | null = null;
  if (typeof svg.getScreenCTM === "function") {
    try {
      ctm = svg.getScreenCTM() as unknown as AffineMatrix2D | null;
    } catch {
      ctm = null;
    }
  }

  if (ctm) {
    // 1a. Native SVGPoint + matrixTransform(ctm.inverse()) when supported
    if (
      typeof svg.createSVGPoint === "function" &&
      typeof ctm.inverse === "function"
    ) {
      try {
        const pt = svg.createSVGPoint();
        pt.x = clientX;
        pt.y = clientY;
        const transformed = pt.matrixTransform(ctm.inverse() as DOMMatrixInit);
        if (
          Number.isFinite(transformed.x) &&
          Number.isFinite(transformed.y)
        ) {
          return { x: transformed.x, y: transformed.y };
        }
      } catch {
        // Fall through to direct 2D affine matrix inversion
      }
    }

    // 1b. Exact analytical 2D affine matrix inversion of `getScreenCTM()`
    const { a, b, c, d, e, f } = ctm;
    const det = a * d - b * c;
    if (
      [a, b, c, d, e, f].every(Number.isFinite) &&
      Math.abs(det) > 1e-12
    ) {
      const dx = clientX - e;
      const dy = clientY - f;
      return {
        x: (d * dx - c * dy) / det,
        y: (-b * dx + a * dy) / det,
      };
    }
  }

  // 2. Fallback when `getScreenCTM()` returns null (e.g. unmounted jsdom layout)
  const rect = svg.getBoundingClientRect();
  const vb = parseViewBox(svg) ?? [0, 0, rect.width || 640, rect.height || 360];
  const [vx, vy, vw, vh] = vb;
  const rw = rect.width || vw;
  const rh = rect.height || vh;
  if (rw <= 0 || rh <= 0) return null;

  // Respect SVG default `preserveAspectRatio="xMidYMid meet"`
  const scale = Math.min(rw / vw, rh / vh);
  const offsetX = rect.left + (rw - vw * scale) / 2;
  const offsetY = rect.top + (rh - vh * scale) / 2;

  return {
    x: vx + (clientX - offsetX) / scale,
    y: vy + (clientY - offsetY) / scale,
  };
}

/**
 * Converts a dragged screen rectangle `(start, end)` into a normalized SVG
 * user-space bounding box `{ x, y, width, height }` via `svg.getScreenCTM()`.
 * Returns `null` if the drag is smaller than `minDragPx` or degenerate.
 */
export function screenRectToSvgBBox(
  svg: SVGSVGElement,
  start: ClientPoint,
  end: ClientPoint,
  minDragPx = MIN_AREA_DRAG_PX
): SelectedAreaBBox | null {
  const dxPx = Math.abs(end.clientX - start.clientX);
  const dyPx = Math.abs(end.clientY - start.clientY);
  if (dxPx < minDragPx || dyPx < minDragPx) {
    return null;
  }

  const corners: ClientPoint[] = [
    { clientX: start.clientX, clientY: start.clientY },
    { clientX: end.clientX, clientY: start.clientY },
    { clientX: start.clientX, clientY: end.clientY },
    { clientX: end.clientX, clientY: end.clientY },
  ];

  const svgPoints = corners
    .map((c) => clientPointToSvgPoint(svg, c.clientX, c.clientY))
    .filter((p): p is { x: number; y: number } => p !== null);

  if (svgPoints.length < 4) return null;

  let minX = Math.min(...svgPoints.map((p) => p.x));
  let maxX = Math.max(...svgPoints.map((p) => p.x));
  let minY = Math.min(...svgPoints.map((p) => p.y));
  let maxY = Math.max(...svgPoints.map((p) => p.y));

  // Clamp to visible viewBox bounds if drag extended slightly outside the SVG frame
  const vb = parseViewBox(svg);
  if (vb) {
    const [vx, vy, vw, vh] = vb;
    minX = Math.max(vx, Math.min(vx + vw, minX));
    maxX = Math.max(vx, Math.min(vx + vw, maxX));
    minY = Math.max(vy, Math.min(vy + vh, minY));
    maxY = Math.max(vy, Math.min(vy + vh, maxY));
  }

  const x = roundCoord(minX);
  const y = roundCoord(minY);
  const width = roundCoord(maxX - minX);
  const height = roundCoord(maxY - minY);

  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    Math.abs(x) >= 1e6 ||
    Math.abs(y) >= 1e6 ||
    width >= 1e6 ||
    height >= 1e6
  ) {
    return null;
  }

  return { x, y, width, height };
}

/**
 * Forward-projects an SVG `bbox` back into pixel coordinates relative to `containerRect`
 * so a committed `selectedArea` stays accurately highlighted over the stage.
 */
export function svgBBoxToOverlayRect(
  svg: SVGSVGElement,
  bbox: SelectedAreaBBox,
  containerRect: DOMRect
): OverlayPixelRect | null {
  let ctm: AffineMatrix2D | null = null;
  if (typeof svg.getScreenCTM === "function") {
    try {
      ctm = svg.getScreenCTM() as unknown as AffineMatrix2D | null;
    } catch {
      ctm = null;
    }
  }

  const project = (sx: number, sy: number): { cx: number; cy: number } | null => {
    if (ctm && [ctm.a, ctm.b, ctm.c, ctm.d, ctm.e, ctm.f].every(Number.isFinite)) {
      return {
        cx: ctm.a * sx + ctm.c * sy + ctm.e,
        cy: ctm.b * sx + ctm.d * sy + ctm.f,
      };
    }
    const rect = svg.getBoundingClientRect();
    const vb = parseViewBox(svg) ?? [0, 0, rect.width || 640, rect.height || 360];
    const [vx, vy, vw, vh] = vb;
    const rw = rect.width || vw;
    const rh = rect.height || vh;
    if (rw <= 0 || rh <= 0) return null;
    const scale = Math.min(rw / vw, rh / vh);
    const offsetX = rect.left + (rw - vw * scale) / 2;
    const offsetY = rect.top + (rh - vh * scale) / 2;
    return {
      cx: offsetX + (sx - vx) * scale,
      cy: offsetY + (sy - vy) * scale,
    };
  };

  const p1 = project(bbox.x, bbox.y);
  const p2 = project(bbox.x + bbox.width, bbox.y + bbox.height);
  if (!p1 || !p2) return null;

  const left = Math.min(p1.cx, p2.cx) - containerRect.left;
  const top = Math.min(p1.cy, p2.cy) - containerRect.top;
  const width = Math.abs(p2.cx - p1.cx);
  const height = Math.abs(p2.cy - p1.cy);
  if (width <= 0 || height <= 0) return null;

  return { left, top, width, height };
}

export interface StageCardCoords {
  left: number;
  top: number;
}

/**
 * Projects an SVG coordinate `(sx, sy)` to viewport `(clientX, clientY)` via `getScreenCTM()`.
 */
export function svgPointToClientCoords(
  svg: SVGSVGElement,
  sx: number,
  sy: number
): ClientPoint | null {
  let ctm: AffineMatrix2D | null = null;
  if (typeof svg.getScreenCTM === "function") {
    try {
      ctm = svg.getScreenCTM() as unknown as AffineMatrix2D | null;
    } catch {
      ctm = null;
    }
  }

  if (
    ctm &&
    [ctm.a, ctm.b, ctm.c, ctm.d, ctm.e, ctm.f].every(Number.isFinite)
  ) {
    return {
      clientX: ctm.a * sx + ctm.c * sy + ctm.e,
      clientY: ctm.b * sx + ctm.d * sy + ctm.f,
    };
  }

  const rect = svg.getBoundingClientRect();
  const vb = parseViewBox(svg) ?? [0, 0, rect.width || 640, rect.height || 360];
  const [vx, vy, vw, vh] = vb;
  const rw = rect.width || vw;
  const rh = rect.height || vh;
  if (rw <= 0 || rh <= 0) return null;
  const scale = Math.min(rw / vw, rh / vh);
  const offsetX = rect.left + (rw - vw * scale) / 2;
  const offsetY = rect.top + (rh - vh * scale) / 2;

  return {
    clientX: offsetX + (sx - vx) * scale,
    clientY: offsetY + (sy - vy) * scale,
  };
}

function findPartBadgeOverlayRect(
  partKey: string,
  containerRect: DOMRect,
  root: ParentNode = typeof document !== "undefined" ? document : ({} as ParentNode)
): OverlayPixelRect | null {
  if (!partKey || !root || typeof root.querySelectorAll !== "function") {
    return null;
  }
  const badges = Array.from(
    root.querySelectorAll<HTMLElement>(
      '[data-testid="dive-badges-layer"] button[data-part-key]'
    )
  );
  const badgeEl = badges.find(
    (el) => el.getAttribute("data-part-key") === partKey
  );
  if (!badgeEl) return null;

  const rect = badgeEl.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) {
    return {
      left: rect.left - containerRect.left,
      top: rect.top - containerRect.top,
      width: rect.width,
      height: rect.height,
    };
  }

  // Fallback for unmeasured layout environments (e.g. jsdom) using explicit inline coordinates
  const inlineLeft = Number.parseFloat(badgeEl.style.left);
  const inlineTop = Number.parseFloat(badgeEl.style.top);
  const inlineWidth = Number.parseFloat(badgeEl.style.width) || 28;
  const inlineHeight = Number.parseFloat(badgeEl.style.height) || 22;
  if (Number.isFinite(inlineLeft) && Number.isFinite(inlineTop)) {
    return {
      left: inlineLeft,
      top: inlineTop,
      width: inlineWidth,
      height: inlineHeight,
    };
  }

  return null;
}

function placeNextToStagePoint(
  px: number,
  py: number,
  containerWidth: number,
  containerHeight: number,
  cardWidth: number,
  cardHeight: number,
  pad: number,
  gap: number
): StageCardCoords {
  const clampX = (rawLeft: number) =>
    Math.max(
      pad,
      Math.min(rawLeft, Math.max(pad, containerWidth - cardWidth - pad))
    );
  const clampY = (rawTop: number) =>
    Math.max(
      pad,
      Math.min(rawTop, Math.max(pad, containerHeight - cardHeight - pad))
    );

  const rightCandidate = Math.max(pad, px + gap);
  const leftCandidate = px - cardWidth - gap;

  if (rightCandidate + cardWidth <= containerWidth - pad && rightCandidate > px) {
    return {
      left: roundCoord(rightCandidate),
      top: roundCoord(clampY(py - 28)),
    };
  }

  if (leftCandidate >= pad && leftCandidate + cardWidth < px) {
    return {
      left: roundCoord(leftCandidate),
      top: roundCoord(clampY(py - 28)),
    };
  }

  // Narrow stage fallback: flip vertically above or below the point so the card never sits under the cursor
  const belowCandidate = Math.max(pad, py + gap);
  if (belowCandidate + cardHeight <= containerHeight - pad && belowCandidate > py) {
    return {
      left: roundCoord(clampX(px - cardWidth / 2)),
      top: roundCoord(belowCandidate),
    };
  }

  const aboveCandidate = py - cardHeight - gap;
  if (aboveCandidate >= pad && aboveCandidate + cardHeight < py) {
    return {
      left: roundCoord(clampX(px - cardWidth / 2)),
      top: roundCoord(aboveCandidate),
    };
  }

  // Final tight-viewport fallback: place on whichever horizontal side has more room
  const preferRight = px < containerWidth / 2;
  return {
    left: roundCoord(clampX(preferRight ? rightCandidate : leftCandidate)),
    top: roundCoord(clampY(py - 28)),
  };
}

/**
 * Computes stage-relative `(left, top)` coordinates for the Part / Area `InfoCard` (#95):
 * 1. Dragged `selectedArea` -> anchored next to the area box.
 * 2. Pointer `clickPoint` (part click or D1/D2 badge click) -> anchored next to the click
 *    point, flipping left/right/up/down to stay 100% inside the stage and NEVER under the cursor.
 * 3. Keyboard / voice selection (no `clickPoint`) -> anchored next to the part's D1/D2 badge
 *    (falling back to the SVG `[data-label]` / `[data-part]` anchor when badges aren't mounted).
 */
export function computeStageCardPosition(options: {
  svg: SVGSVGElement | null;
  containerRect: DOMRect | null;
  partKey?: string | null;
  selectedArea?: SelectedArea | null;
  clickPoint?: ClientPoint | null;
  fallbackClientPoint?: ClientPoint | null;
  cardWidth?: number;
  cardHeight?: number;
}): StageCardCoords {
  const {
    svg,
    containerRect,
    partKey,
    selectedArea,
    clickPoint,
    fallbackClientPoint,
    cardWidth = 310,
    cardHeight = 250,
  } = options;

  if (!containerRect || containerRect.width <= 0 || containerRect.height <= 0) {
    return { left: 16, top: 16 };
  }

  const pad = 12;
  const clampX = (rawLeft: number) =>
    Math.max(
      pad,
      Math.min(rawLeft, Math.max(pad, containerRect.width - cardWidth - pad))
    );
  const clampY = (rawTop: number) =>
    Math.max(
      pad,
      Math.min(rawTop, Math.max(pad, containerRect.height - cardHeight - pad))
    );

  // 1. Position next to a committed `selectedArea` rectangle
  if (selectedArea && svg) {
    const areaBox = svgBBoxToOverlayRect(svg, selectedArea.bbox, containerRect);
    if (areaBox) {
      const rightSide = areaBox.left + areaBox.width + 14;
      const leftSide = areaBox.left - cardWidth - 14;
      const chosenLeft =
        rightSide + cardWidth <= containerRect.width - pad
          ? rightSide
          : leftSide >= pad
            ? leftSide
            : clampX(areaBox.left);
      return {
        left: clampX(chosenLeft),
        top: clampY(areaBox.top),
      };
    }
  }

  // 2. Explicit pointer click on a stage part or D1/D2 badge -> anchor at cursor, flip inside stage, never under cursor
  if (
    clickPoint &&
    Number.isFinite(clickPoint.clientX) &&
    Number.isFinite(clickPoint.clientY)
  ) {
    const px = clickPoint.clientX - containerRect.left;
    const py = clickPoint.clientY - containerRect.top;
    return placeNextToStagePoint(
      px,
      py,
      containerRect.width,
      containerRect.height,
      cardWidth,
      cardHeight,
      pad,
      18
    );
  }

  // 3. Keyboard / voice selection -> anchor to the part's D1/D2 badge first
  if (partKey && typeof document !== "undefined") {
    const badgeBox = findPartBadgeOverlayRect(partKey, containerRect, document);
    if (badgeBox) {
      const rightOfBadge = badgeBox.left + badgeBox.width + 14;
      const leftOfBadge = badgeBox.left - cardWidth - 14;
      if (rightOfBadge + cardWidth <= containerRect.width - pad) {
        return {
          left: roundCoord(Math.max(pad, rightOfBadge)),
          top: roundCoord(clampY(badgeBox.top - 16)),
        };
      }
      if (leftOfBadge >= pad) {
        return {
          left: roundCoord(leftOfBadge),
          top: roundCoord(clampY(badgeBox.top - 16)),
        };
      }
      const badgeCenterX = badgeBox.left + badgeBox.width / 2;
      const badgeCenterY = badgeBox.top + badgeBox.height / 2;
      return placeNextToStagePoint(
        badgeCenterX,
        badgeCenterY,
        containerRect.width,
        containerRect.height,
        cardWidth,
        cardHeight,
        pad,
        16
      );
    }
  }

  // 4. Fallback: named SVG `[data-label]` / `[data-part]` element or `fallbackClientPoint`
  let anchorClient: ClientPoint | null = null;
  if (partKey && svg) {
    const nodes = Array.from(svg.querySelectorAll("[data-label], [data-part]"));
    const partEl = nodes.find(
      (el) =>
        el.getAttribute("data-label") === partKey ||
        el.getAttribute("data-part") === partKey
    );

    if (partEl) {
      const dot = partEl.querySelector("circle");
      const cx = dot ? Number(dot.getAttribute("cx")) : NaN;
      const cy = dot ? Number(dot.getAttribute("cy")) : NaN;
      if (Number.isFinite(cx) && Number.isFinite(cy)) {
        anchorClient = svgPointToClientCoords(svg, cx, cy);
      }
      if (!anchorClient) {
        const elRect = partEl.getBoundingClientRect();
        if (elRect.width > 0 || elRect.height > 0) {
          anchorClient = {
            clientX: elRect.left + elRect.width / 2,
            clientY: elRect.top + elRect.height / 2,
          };
        }
      }
    }
  }

  if (!anchorClient && fallbackClientPoint) {
    anchorClient = fallbackClientPoint;
  }

  if (anchorClient) {
    const px = anchorClient.clientX - containerRect.left;
    const py = anchorClient.clientY - containerRect.top;
    return placeNextToStagePoint(
      px,
      py,
      containerRect.width,
      containerRect.height,
      cardWidth,
      cardHeight,
      pad,
      18
    );
  }

  // 5. Default top-right stage anchor (e.g. general spoken question with no specific part)
  return {
    left: clampX(containerRect.width - cardWidth - 16),
    top: clampY(48),
  };
}

/**
 * Resolves a stable `sceneId` string for `selectArea({ sceneId, bbox })`.
 */
export function resolveSceneId(
  scene: Scene | null | undefined,
  sceneIndex: number,
  stageSvg?: SVGSVGElement | null
): string {
  const fromAttr = stageSvg?.getAttribute("data-scene-id")?.trim();
  if (fromAttr) return fromAttr;

  const maybeSceneWithId = scene as (Scene & { id?: string | null }) | null | undefined;
  const fromModel = maybeSceneWithId?.id?.trim();
  if (fromModel) return fromModel;

  const idx = scene?.idx ?? sceneIndex;
  return `scene-${idx}`;
}

async function getLiveAuthHeaders(): Promise<Record<string, string>> {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return {};
  try {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}

export interface AreaExplainerRequestPayload {
  area: {
    scene_id: string;
    bbox: SelectedAreaBBox;
  };
  question?: string;
}

/**
 * Launches a bonus explainer job for a user-selected SVG region:
 * `POST /v1/lessons/{id}/explainer` with `{ area: { scene_id, bbox } }`.
 */
export async function requestAreaExplainer(
  lessonId: string,
  area: SelectedArea,
  options?: { question?: string }
): Promise<ExplainerCreateResponse> {
  const payload: AreaExplainerRequestPayload = {
    area: {
      scene_id: area.sceneId,
      bbox: {
        x: area.bbox.x,
        y: area.bbox.y,
        width: area.bbox.width,
        height: area.bbox.height,
      },
    },
  };
  if (options?.question?.trim()) {
    payload.question = options.question.trim().slice(0, 500);
  }

  if (isFixtureMode()) {
    return {
      job_id: `job-exp-area-${area.sceneId}-${Math.round(area.bbox.x)}-${Math.round(area.bbox.y)}`,
      lesson_id: lessonId,
      part_key: null,
      status: "queued",
    };
  }

  const baseUrl = getApiBaseUrl();
  const authHeaders = await getLiveAuthHeaders();
  const response = await fetch(
    `${baseUrl}/v1/lessons/${encodeURIComponent(lessonId)}/explainer`,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...authHeaders,
      },
      body: JSON.stringify(payload),
    }
  );

  if (!response.ok) {
    let errPayload: ApiErrorResponse | null = null;
    try {
      errPayload = (await response.json()) as ApiErrorResponse;
    } catch {
      // Non-JSON error body
    }
    throw new ApiClientError(
      errPayload?.error?.message ??
        `Area explainer request failed (${response.status})`,
      {
        code: errPayload?.error?.code ?? `http_${response.status}`,
        status: response.status,
        requestId: errPayload?.request_id,
      }
    );
  }

  return (await response.json()) as ExplainerCreateResponse;
}
