/**
 * Low-level DOM theatre engine ported from `labs/zoom-theatre/index.html`.
 *
 * Drives F13 SVG stroke draw-on, fixed-point camera zoom & dives, part colour
 * sampling, timed highlight cues, pointer part probing, and subtle WebAudio SFX
 * at 60 fps without React re-renders.
 */

import { getSharedAudioContext } from "@/lib/audio-unlock";
import { parseSafeSvgElement } from "@/lib/svg-sanitize";
import type { PartHighlight } from "@/lib/types";

const SVG_NS = "http://www.w3.org/2000/svg";
const SHAPE_SELECTOR = "path, polygon, polyline, line, circle, ellipse, rect";
const INK = "#1b1b1b";

export const PAPER_RGB: readonly [number, number, number] = [255, 253, 248];
export const DRAW_DURATION_S = 4.6;
export const DIVE_DURATION_S = 2.8;
export const DIVE_ZOOM_MAX = 70;
export const DEFAULT_DRIFT_ZOOM = 1.22;
/** Breathing room around padded drawing+label bounds so gentle push has room without clipping. */
export const DRIFT_HEADROOM = 1.14;
/** Maximum dive progress `u` allowed while paused so the target part and outlines stay clearly visible. */
export const MAX_PAUSED_DIVE_U = 0.22;

export interface BoundingBox {
  x: number;
  y: number;
  x2: number;
  y2: number;
}

export type ViewBoxTuple = [number, number, number, number];

export function clamp(v: number, min = 0, max = 1): number {
  return Math.min(max, Math.max(min, v));
}

export function mixRgb(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number
): [number, number, number] {
  const k = clamp(t);
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ];
}

export function rgbString(c: readonly [number, number, number]): string {
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

function getElementLength(el: Element): number {
  try {
    const geom = el as unknown as SVGGeometryElement;
    if (typeof geom.getTotalLength === "function") {
      const len = geom.getTotalLength();
      return Number.isFinite(len) && len > 0 ? len : 0;
    }
  } catch {
    // jsdom or non-geometry element
  }
  return 0;
}

export interface LabelLineRuntime {
  el: SVGElement;
  len: number;
}

export interface LabelRuntime {
  g: SVGGElement;
  slug: string;
  name: string;
  dot: SVGCircleElement | null;
  texts: SVGTextElement[];
  lines: LabelLineRuntime[];
  x: number | null;
  y: number | null;
  a: number;
  b: number;
  last: number;
  ticked: boolean;
  ring?: SVGCircleElement;
  box?: { x: number; y: number; x2: number; y2: number } | null;
}

export interface ShapeRuntime {
  el: SVGElement;
  len: number;
  hasStroke: boolean;
  fo: number;
  a: number;
  b: number;
  last: number;
}

export interface SceneSvgRuntime {
  svgUrl: string;
  svg: SVGSVGElement;
  layer: HTMLDivElement;
  authoredVb: ViewBoxTuple | null;
  vb0: ViewBoxTuple;
  safeBox: ViewBoxTuple;
  contentBox: BoundingBox;
  currentVb: ViewBoxTuple;
  labels: LabelRuntime[];
  shapes: ShapeRuntime[];
  loose: SVGTextElement[];
  door: LabelRuntime | null;
  anchor: { x: number; y: number };
  drawStart: number;
  arriveStart: number | null;
  bgFrom: [number, number, number];
  bgTo: [number, number, number];
  p: number;
  z: number;
  strokesLocked: boolean;
}

type Matrix2D = [number, number, number, number, number, number];

const IDENTITY_MATRIX: Matrix2D = [1, 0, 0, 1, 0, 0];

function multiplyMatrix2D(m1: Matrix2D, m2: Matrix2D): Matrix2D {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function parseTransformAttribute(raw: string | null): Matrix2D {
  if (!raw) return IDENTITY_MATRIX;
  let mat: Matrix2D = IDENTITY_MATRIX;
  const re = /(matrix|translate|scale)\s*\(([^)]*)\)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const fn = match[1].toLowerCase();
    const nums = match[2]
      .trim()
      .split(/[\s,]+/)
      .map(Number)
      .filter(Number.isFinite);
    if (fn === "translate") {
      const tx = nums[0] ?? 0;
      const ty = nums[1] ?? 0;
      mat = multiplyMatrix2D(mat, [1, 0, 0, 1, tx, ty]);
    } else if (fn === "scale") {
      const sx = nums[0] ?? 1;
      const sy = nums[1] ?? sx;
      mat = multiplyMatrix2D(mat, [sx, 0, 0, sy, 0, 0]);
    } else if (fn === "matrix" && nums.length >= 6) {
      mat = multiplyMatrix2D(mat, [
        nums[0],
        nums[1],
        nums[2],
        nums[3],
        nums[4],
        nums[5],
      ]);
    }
  }
  return mat;
}

function getTransformToSvgRoot(el: Element, root: SVGSVGElement): Matrix2D {
  const chain: Matrix2D[] = [];
  let cur: Element | null = el;
  while (cur && cur !== root) {
    const tf = cur.getAttribute("transform");
    if (tf) {
      chain.push(parseTransformAttribute(tf));
    }
    cur = cur.parentElement;
  }
  let result: Matrix2D = IDENTITY_MATRIX;
  for (let i = chain.length - 1; i >= 0; i--) {
    result = multiplyMatrix2D(result, chain[i]);
  }
  return result;
}

function applyMatrixToBox(box: BoundingBox, mat: Matrix2D): BoundingBox {
  if (
    mat[0] === 1 &&
    mat[1] === 0 &&
    mat[2] === 0 &&
    mat[3] === 1 &&
    mat[4] === 0 &&
    mat[5] === 0
  ) {
    return box;
  }
  const corners = [
    [box.x, box.y],
    [box.x2, box.y],
    [box.x, box.y2],
    [box.x2, box.y2],
  ].map(([px, py]) => ({
    x: mat[0] * px + mat[2] * py + mat[4],
    y: mat[1] * px + mat[3] * py + mat[5],
  }));
  return {
    x: Math.min(...corners.map((c) => c.x)),
    y: Math.min(...corners.map((c) => c.y)),
    x2: Math.max(...corners.map((c) => c.x)),
    y2: Math.max(...corners.map((c) => c.y)),
  };
}

function estimateTextWidth(text: string, fontSize: number): number {
  let units = 0;
  for (const ch of text) {
    if (ch === " ") {
      units += 0.3;
    } else if ("iljtfr.,:;'!|()[]".includes(ch)) {
      units += 0.34;
    } else if ("mwMW@%—".includes(ch)) {
      units += 0.84;
    } else if ((ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9")) {
      units += 0.66;
    } else {
      units += 0.57;
    }
  }
  return units * fontSize * 1.06;
}

function readInheritedAttr(
  el: Element,
  attr: string,
  stopAt: Element
): string | null {
  let cur: Element | null = el;
  while (cur && cur !== stopAt) {
    const val = cur.getAttribute(attr);
    if (val !== null && val !== "") return val;
    cur = cur.parentElement;
  }
  return stopAt.getAttribute(attr);
}

function estimateTextElementBox(
  textEl: SVGTextElement,
  root: SVGSVGElement
): BoundingBox | null {
  const rawFs =
    readInheritedAttr(textEl, "font-size", root) ||
    textEl.style.fontSize ||
    "13";
  const fontSize = Math.max(6, parseFloat(rawFs) || 13);
  const anchor = (
    readInheritedAttr(textEl, "text-anchor", root) ||
    textEl.style.textAnchor ||
    "start"
  )
    .trim()
    .toLowerCase();

  const baseX = parseFloat(textEl.getAttribute("x") || "0") || 0;
  const baseY = parseFloat(textEl.getAttribute("y") || "0") || 0;

  const tspans = Array.from(textEl.querySelectorAll("tspan"));
  if (tspans.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let curY = baseY;
    for (const ts of tspans) {
      const content = (ts.textContent || "").replace(/\s+/g, " ").trim();
      if (!content) continue;
      const txAttr = ts.getAttribute("x");
      const tyAttr = ts.getAttribute("y");
      const dyAttr = ts.getAttribute("dy");
      const tx = txAttr !== null ? parseFloat(txAttr) || 0 : baseX;
      if (tyAttr !== null) {
        curY = parseFloat(tyAttr) || 0;
      } else if (dyAttr !== null) {
        const dyVal = parseFloat(dyAttr) || 0;
        curY += dyAttr.endsWith("em") ? dyVal * fontSize : dyVal;
      }
      const w = estimateTextWidth(content, fontSize);
      const x1 =
        anchor === "end"
          ? tx - w
          : anchor === "middle"
            ? tx - w / 2
            : tx;
      const x2 =
        anchor === "end"
          ? tx
          : anchor === "middle"
            ? tx + w / 2
            : tx + w;
      minX = Math.min(minX, x1);
      maxX = Math.max(maxX, x2);
      minY = Math.min(minY, curY - fontSize * 0.9);
      maxY = Math.max(maxY, curY + fontSize * 0.32);
    }
    if (Number.isFinite(minX)) {
      return { x: minX, y: minY, x2: maxX, y2: maxY };
    }
  }

  const content = (textEl.textContent || "").replace(/\s+/g, " ").trim();
  if (!content) return null;
  const w = estimateTextWidth(content, fontSize);
  const x1 =
    anchor === "end"
      ? baseX - w
      : anchor === "middle"
        ? baseX - w / 2
        : baseX;
  const x2 =
    anchor === "end"
      ? baseX
      : anchor === "middle"
        ? baseX + w / 2
        : baseX + w;
  return {
    x: x1,
    y: baseY - fontSize * 0.9,
    x2,
    y2: baseY + fontSize * 0.32,
  };
}

function measureTextElementBox(
  textEl: SVGTextElement,
  root: SVGSVGElement
): BoundingBox | null {
  let localBox: BoundingBox | null = null;
  try {
    if (typeof textEl.getBBox === "function") {
      const b = textEl.getBBox();
      if (
        b &&
        Number.isFinite(b.x) &&
        Number.isFinite(b.y) &&
        b.width > 0 &&
        b.height > 0
      ) {
        const padW = b.width * 0.04;
        localBox = {
          x: b.x - padW,
          y: b.y,
          x2: b.x + b.width + padW,
          y2: b.y + b.height,
        };
      }
    }
  } catch {
    localBox = null;
  }

  const estBox = estimateTextElementBox(textEl, root);
  if (!localBox) {
    localBox = estBox;
  } else if (estBox) {
    // Union DOM glyph metrics with conservative estimate so unswapped webfonts never clip
    localBox = {
      x: Math.min(localBox.x, estBox.x),
      y: Math.min(localBox.y, estBox.y),
      x2: Math.max(localBox.x2, estBox.x2),
      y2: Math.max(localBox.y2, estBox.y2),
    };
  }

  if (!localBox) return null;
  return applyMatrixToBox(localBox, getTransformToSvgRoot(textEl, root));
}

function estimatePathDataBox(d: string): BoundingBox | null {
  const tokens = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi);
  if (!tokens || tokens.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const include = (px: number, py: number) => {
    if (Number.isFinite(px) && Number.isFinite(py)) {
      minX = Math.min(minX, px);
      minY = Math.min(minY, py);
      maxX = Math.max(maxX, px);
      maxY = Math.max(maxY, py);
    }
  };

  let cmd = "";
  let cx = 0;
  let cy = 0;
  let startX = 0;
  let startY = 0;
  let i = 0;
  const nextNum = () => Number(tokens[i++]);
  const hasNum = () => i < tokens.length && !/^[a-zA-Z]$/.test(tokens[i]);

  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) {
      cmd = tokens[i++];
      if (cmd === "Z" || cmd === "z") {
        cx = startX;
        cy = startY;
      }
      continue;
    }
    switch (cmd) {
      case "M":
        cx = nextNum();
        cy = nextNum();
        startX = cx;
        startY = cy;
        include(cx, cy);
        cmd = "L";
        break;
      case "m":
        cx += nextNum();
        cy += nextNum();
        startX = cx;
        startY = cy;
        include(cx, cy);
        cmd = "l";
        break;
      case "L":
      case "T":
        cx = nextNum();
        cy = nextNum();
        include(cx, cy);
        break;
      case "l":
      case "t":
        cx += nextNum();
        cy += nextNum();
        include(cx, cy);
        break;
      case "H":
        cx = nextNum();
        include(cx, cy);
        break;
      case "h":
        cx += nextNum();
        include(cx, cy);
        break;
      case "V":
        cy = nextNum();
        include(cx, cy);
        break;
      case "v":
        cy += nextNum();
        include(cx, cy);
        break;
      case "C": {
        const x1 = nextNum();
        const y1 = nextNum();
        const x2 = nextNum();
        const y2 = nextNum();
        cx = nextNum();
        cy = nextNum();
        include(x1, y1);
        include(x2, y2);
        include(cx, cy);
        break;
      }
      case "c": {
        const x1 = cx + nextNum();
        const y1 = cy + nextNum();
        const x2 = cx + nextNum();
        const y2 = cy + nextNum();
        cx += nextNum();
        cy += nextNum();
        include(x1, y1);
        include(x2, y2);
        include(cx, cy);
        break;
      }
      case "S":
      case "Q": {
        const x1 = nextNum();
        const y1 = nextNum();
        cx = nextNum();
        cy = nextNum();
        include(x1, y1);
        include(cx, cy);
        break;
      }
      case "s":
      case "q": {
        const x1 = cx + nextNum();
        const y1 = cy + nextNum();
        cx += nextNum();
        cy += nextNum();
        include(x1, y1);
        include(cx, cy);
        break;
      }
      case "A": {
        const rx = Math.abs(nextNum());
        const ry = Math.abs(nextNum());
        nextNum();
        nextNum();
        nextNum();
        const ex = nextNum();
        const ey = nextNum();
        include(Math.min(cx, ex) - rx, Math.min(cy, ey) - ry);
        include(Math.max(cx, ex) + rx, Math.max(cy, ey) + ry);
        cx = ex;
        cy = ey;
        break;
      }
      case "a": {
        const rx = Math.abs(nextNum());
        const ry = Math.abs(nextNum());
        nextNum();
        nextNum();
        nextNum();
        const ex = cx + nextNum();
        const ey = cy + nextNum();
        include(Math.min(cx, ex) - rx, Math.min(cy, ey) - ry);
        include(Math.max(cx, ex) + rx, Math.max(cy, ey) + ry);
        cx = ex;
        cy = ey;
        break;
      }
      default:
        if (hasNum()) nextNum();
        else i++;
        break;
    }
  }

  return Number.isFinite(minX)
    ? { x: minX, y: minY, x2: maxX, y2: maxY }
    : null;
}

function measureShapeElementBox(
  el: SVGElement,
  root: SVGSVGElement
): BoundingBox | null {
  const sw =
    Math.max(0, parseFloat(el.getAttribute("stroke-width") || "0") || 0) * 0.5;
  let localBox: BoundingBox | null = null;

  try {
    const geom = el as unknown as SVGGraphicsElement;
    if (typeof geom.getBBox === "function") {
      const b = geom.getBBox();
      if (
        b &&
        Number.isFinite(b.x) &&
        Number.isFinite(b.y) &&
        (b.width > 0 || b.height > 0)
      ) {
        localBox = {
          x: b.x - sw,
          y: b.y - sw,
          x2: b.x + b.width + sw,
          y2: b.y + b.height + sw,
        };
      }
    }
  } catch {
    localBox = null;
  }

  if (!localBox) {
    const tag = el.tagName.toLowerCase();
    if (tag === "circle") {
      const cx = parseFloat(el.getAttribute("cx") || "0") || 0;
      const cy = parseFloat(el.getAttribute("cy") || "0") || 0;
      const r = Math.max(0, parseFloat(el.getAttribute("r") || "0") || 0);
      if (r > 0) {
        localBox = {
          x: cx - r - sw,
          y: cy - r - sw,
          x2: cx + r + sw,
          y2: cy + r + sw,
        };
      }
    } else if (tag === "ellipse") {
      const cx = parseFloat(el.getAttribute("cx") || "0") || 0;
      const cy = parseFloat(el.getAttribute("cy") || "0") || 0;
      const rx = Math.max(0, parseFloat(el.getAttribute("rx") || "0") || 0);
      const ry = Math.max(0, parseFloat(el.getAttribute("ry") || "0") || 0);
      if (rx > 0 || ry > 0) {
        localBox = {
          x: cx - rx - sw,
          y: cy - ry - sw,
          x2: cx + rx + sw,
          y2: cy + ry + sw,
        };
      }
    } else if (tag === "rect") {
      const rx = parseFloat(el.getAttribute("x") || "0") || 0;
      const ry = parseFloat(el.getAttribute("y") || "0") || 0;
      const rw = Math.max(0, parseFloat(el.getAttribute("width") || "0") || 0);
      const rh = Math.max(0, parseFloat(el.getAttribute("height") || "0") || 0);
      if (rw > 0 || rh > 0) {
        localBox = {
          x: rx - sw,
          y: ry - sw,
          x2: rx + rw + sw,
          y2: ry + rh + sw,
        };
      }
    } else if (tag === "line") {
      const x1 = parseFloat(el.getAttribute("x1") || "0") || 0;
      const y1 = parseFloat(el.getAttribute("y1") || "0") || 0;
      const x2 = parseFloat(el.getAttribute("x2") || "0") || 0;
      const y2 = parseFloat(el.getAttribute("y2") || "0") || 0;
      localBox = {
        x: Math.min(x1, x2) - sw,
        y: Math.min(y1, y2) - sw,
        x2: Math.max(x1, x2) + sw,
        y2: Math.max(y1, y2) + sw,
      };
    } else if (tag === "polygon" || tag === "polyline") {
      const pts = (el.getAttribute("points") || "")
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let k = 0; k + 1 < pts.length; k += 2) {
        if (Number.isFinite(pts[k]) && Number.isFinite(pts[k + 1])) {
          minX = Math.min(minX, pts[k]);
          minY = Math.min(minY, pts[k + 1]);
          maxX = Math.max(maxX, pts[k]);
          maxY = Math.max(maxY, pts[k + 1]);
        }
      }
      if (Number.isFinite(minX)) {
        localBox = {
          x: minX - sw,
          y: minY - sw,
          x2: maxX + sw,
          y2: maxY + sw,
        };
      }
    } else if (tag === "path") {
      const d = el.getAttribute("d") || "";
      const pb = estimatePathDataBox(d);
      if (pb) {
        localBox = {
          x: pb.x - sw,
          y: pb.y - sw,
          x2: pb.x2 + sw,
          y2: pb.y2 + sw,
        };
      }
    }
  }

  if (!localBox) return null;
  return applyMatrixToBox(localBox, getTransformToSvgRoot(el, root));
}

/**
 * Measures the pure 2D geometric bounding box of an SVG shape WITHOUT stroke-width
 * inflation, so 1D horizontal/vertical `<line>` elements have `0` thickness in one axis.
 */
export function measureElementPureGeometryBox(
  el: SVGElement,
  root: SVGSVGElement
): BoundingBox | null {
  let localBox: BoundingBox | null = null;
  const tag = el.tagName.toLowerCase();

  if (tag === "line") {
    const x1 = parseFloat(el.getAttribute("x1") || "0") || 0;
    const y1 = parseFloat(el.getAttribute("y1") || "0") || 0;
    const x2 = parseFloat(el.getAttribute("x2") || "0") || 0;
    const y2 = parseFloat(el.getAttribute("y2") || "0") || 0;
    localBox = {
      x: Math.min(x1, x2),
      y: Math.min(y1, y2),
      x2: Math.max(x1, x2),
      y2: Math.max(y1, y2),
    };
    return applyMatrixToBox(localBox, getTransformToSvgRoot(el, root));
  }

  try {
    const geom = el as unknown as SVGGraphicsElement;
    if (typeof geom.getBBox === "function") {
      const b = geom.getBBox();
      if (
        b &&
        Number.isFinite(b.x) &&
        Number.isFinite(b.y) &&
        (b.width > 0 || b.height > 0)
      ) {
        localBox = {
          x: b.x,
          y: b.y,
          x2: b.x + b.width,
          y2: b.y + b.height,
        };
      }
    }
  } catch {
    localBox = null;
  }

  if (!localBox) {
    if (tag === "circle") {
      const cx = parseFloat(el.getAttribute("cx") || "0") || 0;
      const cy = parseFloat(el.getAttribute("cy") || "0") || 0;
      const r = Math.max(0, parseFloat(el.getAttribute("r") || "0") || 0);
      if (r > 0) {
        localBox = { x: cx - r, y: cy - r, x2: cx + r, y2: cy + r };
      }
    } else if (tag === "ellipse") {
      const cx = parseFloat(el.getAttribute("cx") || "0") || 0;
      const cy = parseFloat(el.getAttribute("cy") || "0") || 0;
      const rx = Math.max(0, parseFloat(el.getAttribute("rx") || "0") || 0);
      const ry = Math.max(0, parseFloat(el.getAttribute("ry") || "0") || 0);
      if (rx > 0 || ry > 0) {
        localBox = { x: cx - rx, y: cy - ry, x2: cx + rx, y2: cy + ry };
      }
    } else if (tag === "rect") {
      const rx = parseFloat(el.getAttribute("x") || "0") || 0;
      const ry = parseFloat(el.getAttribute("y") || "0") || 0;
      const rw = Math.max(0, parseFloat(el.getAttribute("width") || "0") || 0);
      const rh = Math.max(0, parseFloat(el.getAttribute("height") || "0") || 0);
      if (rw > 0 || rh > 0) {
        localBox = { x: rx, y: ry, x2: rx + rw, y2: ry + rh };
      }
    } else if (tag === "polygon" || tag === "polyline") {
      const pts = (el.getAttribute("points") || "")
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let k = 0; k + 1 < pts.length; k += 2) {
        if (Number.isFinite(pts[k]) && Number.isFinite(pts[k + 1])) {
          minX = Math.min(minX, pts[k]!);
          minY = Math.min(minY, pts[k + 1]!);
          maxX = Math.max(maxX, pts[k]!);
          maxY = Math.max(maxY, pts[k + 1]!);
        }
      }
      if (Number.isFinite(minX)) {
        localBox = { x: minX, y: minY, x2: maxX, y2: maxY };
      }
    } else if (tag === "path") {
      const d = el.getAttribute("d") || "";
      localBox = estimatePathDataBox(d);
    }
  }

  if (!localBox) return null;
  return applyMatrixToBox(localBox, getTransformToSvgRoot(el, root));
}

/**
 * Computes the combined bounding box of all drawing shapes, leader lines/dots,
 * and `<text>` label boxes inside `svg`, then builds:
 * - `safeBox`: padded `[x, y, w, h]` that must stay completely inside the frame
 * - `vb0`: full-frame `[x0, y0, w0, h0]` with drift headroom so neither initial
 *   hold nor gentle push (`1.22x`) ever clips a label.
 */
export function computeSceneCameraFrame(
  svg: SVGSVGElement,
  authoredVb: ViewBoxTuple | null
): {
  contentBox: BoundingBox;
  safeBox: ViewBoxTuple;
  vb0: ViewBoxTuple;
} {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const merge = (box: BoundingBox | null) => {
    if (!box) return;
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
    maxX = Math.max(maxX, box.x2);
    maxY = Math.max(maxY, box.y2);
  };

  for (const node of svg.querySelectorAll(SHAPE_SELECTOR)) {
    merge(measureShapeElementBox(node as SVGElement, svg));
  }
  for (const node of svg.querySelectorAll("text")) {
    merge(measureTextElementBox(node as SVGTextElement, svg));
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    const fallback: ViewBoxTuple = authoredVb ?? [0, 0, 640, 360];
    return {
      contentBox: {
        x: fallback[0],
        y: fallback[1],
        x2: fallback[0] + fallback[2],
        y2: fallback[1] + fallback[3],
      },
      safeBox: [...fallback],
      vb0: [...fallback],
    };
  }

  const contentBox: BoundingBox = { x: minX, y: minY, x2: maxX, y2: maxY };
  const cw = Math.max(1, maxX - minX);
  const ch = Math.max(1, maxY - minY);
  const span = Math.max(cw, ch, 160);
  const stageAspect = 16 / 9;

  const padX = Math.max(16, span * 0.035);
  const sw = cw + padX * 2;
  // Reserve top clearance for HUD pills (~9%) and bottom safe area (~15.5%)
  // so centered <=2-line subtitles never overlap bottom labels or legends.
  const visH = Math.max(ch / (1 - 0.09 - 0.155), sw / stageAspect, 160);
  const padTop = Math.max(24, visH * 0.09);
  const padBottom = Math.max(44, visH * 0.155);

  const safeBox: ViewBoxTuple = [
    minX - padX,
    minY - padTop,
    sw,
    ch + padTop + padBottom,
  ];

  const cx = safeBox[0] + safeBox[2] / 2;
  const cy = safeBox[1] + safeBox[3] / 2;
  const hw = safeBox[2] * DRIFT_HEADROOM;
  const hh = safeBox[3] * DRIFT_HEADROOM;
  let x0 = cx - hw / 2;
  let y0 = cy - hh / 2;
  let x1 = cx + hw / 2;
  let y1 = cy + hh / 2;

  if (authoredVb) {
    x0 = Math.min(x0, authoredVb[0]);
    y0 = Math.min(y0, authoredVb[1]);
    x1 = Math.max(x1, authoredVb[0] + authoredVb[2]);
    y1 = Math.max(y1, authoredVb[1] + authoredVb[3]);
  }

  return {
    contentBox,
    safeBox,
    vb0: [x0, y0, x1 - x0, y1 - y0],
  };
}

function formatViewBox(vb: ViewBoxTuple): string {
  return `${vb[0]} ${vb[1]} ${vb[2]} ${vb[3]}`;
}

/**
 * Extracts a clean slug from `camera.push_to` (e.g. `"part:left-ventricle"`)
 * or `scene.dive_into`.
 */
export function normalizePartSlug(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/^part:/i, "").trim();
  return cleaned || null;
}

/**
 * Parses and mounts a sanitized F13 SVG into `layer`, preparing every shape
 * and label for deterministic stroke-reveal animation.
 */
export function mountSceneSvg(
  rawSvg: string,
  svgUrl: string,
  layer: HTMLDivElement,
  options: {
    targetPartSlug?: string | null;
    hasDiveDoor?: boolean;
    alreadyDrawn?: boolean;
    ringClassName?: string;
  } = {}
): SceneSvgRuntime {
  const svg = parseSafeSvgElement(rawSvg, layer.ownerDocument);
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", "100%");
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
  layer.replaceChildren(svg);

  // F13 marks its solid white backdrop with data-role="background"
  svg.querySelectorAll('[data-role="background"]').forEach((n) => n.remove());

  const rawVbAttr = svg.getAttribute("viewBox");
  const vbParts = rawVbAttr ? rawVbAttr.trim().split(/[\s,]+/).map(Number) : [];
  const authoredVb: ViewBoxTuple | null =
    vbParts.length === 4 &&
    vbParts.every(Number.isFinite) &&
    vbParts[2] > 0 &&
    vbParts[3] > 0
      ? [vbParts[0], vbParts[1], vbParts[2], vbParts[3]]
      : null;

  const { contentBox, safeBox, vb0 } = computeSceneCameraFrame(svg, authoredVb);
  svg.setAttribute("viewBox", formatViewBox(vb0));
  const strokeWidth = Math.max(vb0[2], vb0[3]) / 430;

  const labels: LabelRuntime[] = Array.from(
    svg.querySelectorAll("g[data-label]")
  ).map((gNode) => {
    const g = gNode as SVGGElement;
    const dot = g.querySelector("circle") as SVGCircleElement | null;
    const texts = Array.from(g.querySelectorAll("text")) as SVGTextElement[];
    const slug = g.getAttribute("data-label") || "";
    const name =
      texts
        .map((t) => (t.textContent || "").trim())
        .filter(Boolean)
        .join(" ") || slug.replace(/-/g, " ");
    const cx = dot ? Number(dot.getAttribute("cx")) : NaN;
    const cy = dot ? Number(dot.getAttribute("cy")) : NaN;
    const lines: LabelLineRuntime[] = Array.from(
      g.querySelectorAll("line, polyline, path")
    ).map((el) => ({
      el: el as SVGElement,
      len: getElementLength(el),
    }));

    return {
      g,
      slug,
      name,
      dot,
      texts,
      lines,
      x: Number.isFinite(cx) ? cx : null,
      y: Number.isFinite(cy) ? cy : null,
      a: 0.55,
      b: 0.64,
      last: -1,
      ticked: false,
    };
  });

  const shapes: ShapeRuntime[] = Array.from(
    svg.querySelectorAll(SHAPE_SELECTOR)
  )
    .filter((el) => !el.closest("g[data-label]"))
    .map((el) => {
      const svgEl = el as SVGElement;
      const cs =
        typeof window !== "undefined" ? window.getComputedStyle(svgEl) : null;
      const strokeAttr = cs?.stroke || svgEl.getAttribute("stroke") || "none";
      const sw = parseFloat(
        cs?.strokeWidth || svgEl.getAttribute("stroke-width") || "0"
      );
      const fo = parseFloat(
        cs?.fillOpacity || svgEl.getAttribute("fill-opacity") || "1"
      );
      return {
        el: svgEl,
        len: getElementLength(svgEl),
        hasStroke: strokeAttr !== "none" && sw > 0,
        fo: Number.isFinite(fo) ? fo : 1,
        a: 0,
        b: 0.2,
        last: -1,
      };
    });

  const loose = Array.from(svg.querySelectorAll("text")).filter(
    (t) => !t.closest("g[data-label]")
  ) as SVGTextElement[];

  // Initial hidden state before draw-on
  for (const s of shapes) {
    if (!s.len) {
      s.el.style.opacity = "0";
      continue;
    }
    s.el.style.strokeDasharray = `${s.len}`;
    s.el.style.strokeDashoffset = `${s.len}`;
    s.el.style.fillOpacity = "0";
    if (!s.hasStroke) {
      s.el.style.stroke = INK;
      s.el.style.strokeWidth = `${strokeWidth}`;
    }
  }
  for (const l of labels) {
    l.texts.forEach((t) => {
      t.style.opacity = "0";
    });
    if (l.dot) l.dot.style.opacity = "0";
    l.lines.forEach((ln) => {
      if (ln.len) {
        ln.el.style.strokeDasharray = `${ln.len}`;
        ln.el.style.strokeDashoffset = `${ln.len}`;
      } else {
        ln.el.style.opacity = "0";
      }
    });
  }
  loose.forEach((t) => {
    t.style.opacity = "0";
  });

  shapes.forEach((s, k) => {
    s.a = (0.6 * k) / Math.max(1, shapes.length);
    s.b = Math.min(0.78, s.a + 0.2);
  });
  labels.forEach((l, j) => {
    l.a = 0.55 + (0.38 * j) / Math.max(1, labels.length);
    l.b = l.a + 0.09;
  });

  const targetSlug = normalizePartSlug(options.targetPartSlug);
  const matchedTarget = targetSlug
    ? labels.find((l) => l.slug === targetSlug && l.x !== null && l.y !== null) ??
      null
    : null;
  const door = options.hasDiveDoor ? matchedTarget : null;

  if (door && door.x !== null && door.y !== null) {
    const ring = layer.ownerDocument.createElementNS(
      SVG_NS,
      "circle"
    ) as SVGCircleElement;
    ring.setAttribute("class", options.ringClassName || "wd-ring");
    ring.setAttribute("cx", String(door.x));
    ring.setAttribute("cy", String(door.y));
    ring.setAttribute("r", "9");
    ring.style.opacity = "0";
    door.ring = ring;
    door.g.append(ring);
  }

  const anchor =
    matchedTarget && matchedTarget.x !== null && matchedTarget.y !== null
      ? { x: matchedTarget.x, y: matchedTarget.y }
      : { x: vb0[0] + vb0[2] / 2, y: vb0[1] + vb0[3] / 2 };

  const runtime: SceneSvgRuntime = {
    svgUrl,
    svg,
    layer,
    authoredVb,
    vb0,
    safeBox,
    contentBox,
    currentVb: [...vb0],
    labels,
    shapes,
    loose,
    door,
    anchor,
    drawStart: 0,
    arriveStart: null,
    bgFrom: [...PAPER_RGB],
    bgTo: [...PAPER_RGB],
    p: -1,
    z: 1,
    strokesLocked: false,
  };

  if (options.alreadyDrawn) {
    applyDrawProgress(runtime, 1, null);
  }

  return runtime;
}

/**
 * Updates the camera target anchor / dive door on an already-mounted SVG
 * (used when consecutive segments share the same scene SVG).
 */
export function updateSceneTarget(
  rt: SceneSvgRuntime,
  targetPartSlug: string | null | undefined,
  hasDiveDoor: boolean,
  ringClassName = "wd-ring"
): void {
  const slug = normalizePartSlug(targetPartSlug);
  const matched = slug
    ? rt.labels.find((l) => l.slug === slug && l.x !== null && l.y !== null) ??
      null
    : null;

  // Remove old door ring if switching doors
  if (rt.door?.ring && rt.door !== matched) {
    rt.door.ring.remove();
    rt.door.ring = undefined;
  }

  rt.door = hasDiveDoor ? matched : null;
  if (rt.door && !rt.door.ring && rt.door.x !== null && rt.door.y !== null) {
    const ring = rt.svg.ownerDocument.createElementNS(
      SVG_NS,
      "circle"
    ) as SVGCircleElement;
    ring.setAttribute("class", ringClassName);
    ring.setAttribute("cx", String(rt.door.x));
    ring.setAttribute("cy", String(rt.door.y));
    ring.setAttribute("r", "9");
    ring.style.opacity = rt.p >= 1 ? "1" : "0";
    rt.door.ring = ring;
    rt.door.g.append(ring);
  }

  rt.anchor =
    matched && matched.x !== null && matched.y !== null
      ? { x: matched.x, y: matched.y }
      : {
          x: rt.vb0[0] + rt.vb0[2] / 2,
          y: rt.vb0[1] + rt.vb0[3] / 2,
        };
}

/**
 * Sets deterministic draw-on progress `p` in `[0, 1]` for all shapes & labels.
 */
export function applyDrawProgress(
  rt: SceneSvgRuntime,
  rawP: number,
  onLabelTick: ((freq: number) => void) | null
): void {
  const p = clamp(rawP);
  if (p === rt.p) return;
  rt.p = p;

  for (const s of rt.shapes) {
    const u = clamp((p - s.a) / Math.max(0.001, s.b - s.a));
    if (u === s.last) continue;
    s.last = u;
    if (!s.len) {
      s.el.style.opacity = `${u}`;
      continue;
    }
    const fill = clamp((u - 0.4) / 0.6);
    s.el.style.strokeDashoffset = `${s.len * (1 - clamp(u / 0.6))}`;
    s.el.style.fillOpacity = `${fill * s.fo}`;
    if (!s.hasStroke) {
      s.el.style.strokeOpacity = `${1 - fill}`;
    }
  }

  rt.labels.forEach((l, j) => {
    const u = clamp((p - l.a) / Math.max(0.001, l.b - l.a));
    if (u === l.last) return;
    l.last = u;
    if (u > 0 && !l.ticked) {
      l.ticked = true;
      onLabelTick?.(740 + 70 * (j % 7));
    }
    for (const ln of l.lines) {
      if (ln.len) {
        ln.el.style.strokeDashoffset = `${ln.len * (1 - clamp(u / 0.6))}`;
      } else {
        ln.el.style.opacity = `${u}`;
      }
    }
    if (l.dot) l.dot.style.opacity = `${clamp((u - 0.4) / 0.3)}`;
    for (const t of l.texts) {
      t.style.opacity = `${clamp((u - 0.45) / 0.55)}`;
    }
    if (l.ring) {
      l.ring.style.opacity = u >= 1 ? "1" : "0";
    }
  });

  const looseOpacity = `${clamp((p - 0.82) / 0.18)}`;
  for (const t of rt.loose) {
    t.style.opacity = looseOpacity;
  }
}

/**
 * Fixed-point zoom on `rt.anchor`: the anchor stays pinned on screen while the
 * surrounding vector art scales seamlessly around it.
 */
export function applyCameraZoom(rt: SceneSvgRuntime, z: number): void {
  const safeZ = Math.max(0.5, z);
  const [x0, y0, w0, h0] = rt.vb0;
  const { x: ax, y: ay } = rt.anchor;
  const s = 1 / safeZ;
  const nextVb: ViewBoxTuple = [
    ax - (ax - x0) * s,
    ay - (ay - y0) * s,
    w0 * s,
    h0 * s,
  ];
  rt.svg.setAttribute("viewBox", formatViewBox(nextVb));
  rt.currentVb = nextVb;
  rt.z = safeZ;
}

/**
 * Gentle push / drift toward `rt.anchor` during narration that:
 * 1. Never leaves `rt.vb0` (`[x0, y0, w0, h0]`), AND
 * 2. Always keeps `rt.safeBox` (drawing + all label boxes + padding) inside
 *    the active camera viewBox so no label is ever cut off.
 */
export function applyCameraDrift(rt: SceneSvgRuntime, desiredZ: number): void {
  const [x0, y0, w0, h0] = rt.vb0;
  const [sx0, sy0, sw, sh] = rt.safeBox;
  const maxSafeZ = Math.max(1, Math.min(w0 / Math.max(1, sw), h0 / Math.max(1, sh)));
  const effectiveZ = clamp(desiredZ, 1, maxSafeZ);
  const vw = w0 / effectiveZ;
  const vh = h0 / effectiveZ;
  const { x: ax, y: ay } = rt.anchor;

  const rawVx = ax - (ax - x0) / effectiveZ;
  const rawVy = ay - (ay - y0) / effectiveZ;

  const minVx = Math.max(x0, sx0 + sw - vw);
  const maxVx = Math.min(x0 + w0 - vw, sx0);
  const minVy = Math.max(y0, sy0 + sh - vh);
  const maxVy = Math.min(y0 + h0 - vh, sy0);

  const vx = clamp(rawVx, Math.min(minVx, maxVx), Math.max(minVx, maxVx));
  const vy = clamp(rawVy, Math.min(minVy, maxVy), Math.max(minVy, maxVy));

  const nextVb: ViewBoxTuple = [vx, vy, vw, vh];
  rt.svg.setAttribute("viewBox", formatViewBox(nextVb));
  rt.currentVb = nextVb;
  rt.z = effectiveZ;
}

/**
 * Smooth lateral camera pan across available headroom inside `rt.vb0` while
 * keeping `rt.safeBox` completely inside the visible frame (`camera.transition === "pan"`).
 */
export function applyCameraPan(rt: SceneSvgRuntime, rawU: number): void {
  const u = clamp(rawU);
  const [x0, y0, w0, h0] = rt.vb0;
  const [sx0, _sy0, sw, sh] = rt.safeBox;
  const maxSafeZ = Math.max(
    1,
    Math.min(w0 / Math.max(1, sw), h0 / Math.max(1, sh))
  );
  const effectiveZ = clamp(1.1, 1, maxSafeZ);
  const vw = w0 / effectiveZ;
  const vh = h0 / effectiveZ;

  const minVx = Math.max(x0, sx0 + sw - vw);
  const maxVx = Math.min(x0 + w0 - vw, sx0);
  const loX = Math.min(minVx, maxVx);
  const hiX = Math.max(minVx, maxVx);

  const smooth = 0.5 - 0.5 * Math.cos(Math.PI * u);
  const vx = loX + (hiX - loX) * smooth;
  const vy = y0 + (h0 - vh) * 0.5;

  const nextVb: ViewBoxTuple = [vx, vy, vw, vh];
  rt.svg.setAttribute("viewBox", formatViewBox(nextVb));
  rt.currentVb = nextVb;
  rt.z = effectiveZ;
}

/**
 * Reveals and highlights labels / loose terms step-by-step in reading order
 * (`camera.transition === "step_reveal"`), keeping the camera calm at full frame.
 */
export function applyStepRevealProgress(
  rt: SceneSvgRuntime,
  rawU: number,
  cueClassName: string
): number {
  const u = clamp(rawU);
  if (rt.z !== 1) {
    rt.svg.setAttribute("viewBox", formatViewBox(rt.vb0));
    rt.currentVb = [...rt.vb0];
    rt.z = 1;
  }

  if (rt.labels.length > 0) {
    const ordered = [...rt.labels].sort((a, b) => {
      const ay = a.y ?? 0;
      const by = b.y ?? 0;
      if (Math.abs(ay - by) > 12) return ay - by;
      return (a.x ?? 0) - (b.x ?? 0);
    });
    const count = ordered.length;
    const activeIdx = Math.min(count - 1, Math.floor(u * count));

    ordered.forEach((lbl, idx) => {
      const isRevealed = idx <= activeIdx;
      const isCurrent = idx === activeIdx;
      const op = isRevealed ? "1" : "0.28";
      lbl.g.style.opacity = op;
      lbl.texts.forEach((t) => {
        t.style.opacity = op;
      });
      if (lbl.dot) lbl.dot.style.opacity = op;
      lbl.g.classList.toggle(cueClassName, isCurrent);
      if (isCurrent) {
        lbl.g.setAttribute("data-step-reveal-active", "true");
      } else {
        lbl.g.removeAttribute("data-step-reveal-active");
      }
    });
    return ordered.indexOf(ordered[activeIdx]!);
  }

  if (rt.loose.length > 0) {
    const count = rt.loose.length;
    const activeIdx = Math.min(count - 1, Math.floor(u * count));
    rt.loose.forEach((t, idx) => {
      const isRevealed = idx <= activeIdx;
      const isCurrent = idx === activeIdx;
      t.style.opacity = isRevealed ? "1" : "0.24";
      if (isCurrent) {
        t.setAttribute("data-step-reveal-active", "true");
      } else {
        t.removeAttribute("data-step-reveal-active");
      }
    });
    return activeIdx;
  }

  return -1;
}

export function clearStepRevealHighlights(
  rt: SceneSvgRuntime,
  cueClassName: string
): void {
  for (const l of rt.labels) {
    l.g.style.opacity = "1";
    l.g.classList.remove(cueClassName);
    l.g.removeAttribute("data-step-reveal-active");
  }
  for (const t of rt.loose) {
    t.style.opacity = "1";
    t.removeAttribute("data-step-reveal-active");
  }
}

/**
 * Prepares sanitized SVG markup for `/sandbox.html` so its `viewBox` matches
 * the stage camera frame (`vb0`) and every `[data-part]` group has an
 * addressable `id="component-N"` handle.
 */
export function prepareSvgMarkupForSandbox(
  rawSvg: string,
  syncedVb: ViewBoxTuple
): string {
  const doc = typeof document !== "undefined" ? document : undefined;
  const svg = parseSafeSvgElement(rawSvg, doc);
  svg.querySelectorAll('[data-role="background"]').forEach((n) => n.remove());
  svg.setAttribute("viewBox", formatViewBox(syncedVb));
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");

  let nextId = 1;
  for (const existing of Array.from(svg.querySelectorAll('g[id^="component-"]'))) {
    const num = Number.parseInt(existing.id.replace("component-", ""), 10);
    if (Number.isFinite(num) && num >= nextId) {
      nextId = num + 1;
    }
  }
  for (const partGroup of Array.from(svg.querySelectorAll("g[data-part]"))) {
    if (!partGroup.id || !partGroup.id.startsWith("component-")) {
      partGroup.setAttribute("id", `component-${nextId++}`);
    }
  }

  if (typeof XMLSerializer !== "undefined") {
    return new XMLSerializer().serializeToString(svg);
  }
  return svg.outerHTML;
}

/**
 * Applies deterministic dive zoom & fade at normalized dive progress `rawU` in `[0, 1]`.
 * When `options.paused` is true, clamps progress to `MAX_PAUSED_DIVE_U` and restores
 * full stroke & label visibility so pausing mid-dive always shows the target part
 * cleanly instead of an empty colour-filled frame.
 */
export function applyDiveFrame(
  rt: SceneSvgRuntime,
  fromVb: ViewBoxTuple,
  fromZ: number,
  rawU: number,
  options: { paused?: boolean } = {}
): { u: number; k: number; z: number } {
  const paused = Boolean(options.paused);
  const u = paused ? clamp(rawU, 0, MAX_PAUSED_DIVE_U) : clamp(rawU, 0, 1);
  const uz = clamp(u / 0.82);
  const k = 0.1 * uz + 0.9 * uz * uz * uz;
  const safeFromZ = Math.max(0.5, fromZ);
  const z = safeFromZ * Math.pow(DIVE_ZOOM_MAX / safeFromZ, k);
  const invR = safeFromZ / z;

  const [fx, fy, fw, fh] = fromVb;
  const { x: ax, y: ay } = rt.anchor;
  const nextVb: ViewBoxTuple = [
    ax - (ax - fx) * invR,
    ay - (ay - fy) * invR,
    fw * invR,
    fh * invR,
  ];
  rt.svg.setAttribute("viewBox", formatViewBox(nextVb));
  rt.currentVb = nextVb;
  rt.z = z;

  applyDrawProgress(rt, 1, null);

  if (paused) {
    rt.svg.style.strokeOpacity = "1";
    for (const l of rt.labels) {
      l.g.style.opacity = "1";
      if (l.dot) l.dot.style.opacity = "1";
      for (const t of l.texts) {
        t.style.opacity = "1";
      }
    }
    for (const t of rt.loose) {
      t.style.opacity = "1";
    }
  } else {
    const fade = clamp(1 - (z - safeFromZ) / 1.4);
    for (const l of rt.labels) {
      l.g.style.opacity = `${fade}`;
    }
    for (const t of rt.loose) {
      const cur = parseFloat(t.style.opacity) || 0;
      t.style.opacity = `${Math.min(cur, fade)}`;
    }
    rt.svg.style.strokeOpacity = `${clamp(1 - (uz - 0.5) / 0.4)}`;
  }

  return { u, k, z };
}

/**
 * Samples the RGB fill colour of the shape directly beneath screen coordinate
 * `(clientX, clientY)` so the end of a dive seamlessly fills the stage with
 * the part's colour.
 */
export function samplePartColor(
  rt: SceneSvgRuntime,
  clientX: number,
  clientY: number
): [number, number, number] {
  if (typeof document.elementsFromPoint !== "function") {
    return [...PAPER_RGB];
  }
  try {
    for (const el of document.elementsFromPoint(clientX, clientY)) {
      if (
        !rt.svg.contains(el) ||
        !el.matches(SHAPE_SELECTOR) ||
        el.closest("g[data-label]")
      ) {
        continue;
      }
      const cs = window.getComputedStyle(el);
      const match = cs.fill.match(/rgba?\(([^)]+)\)/);
      if (!match || parseFloat(cs.fillOpacity) === 0) continue;
      const parts = match[1].split(",").map((v) => Number(v.trim()));
      const [r, g, b, a = 1] = parts;
      if (a === 0 || !Number.isFinite(r)) continue;
      return [r, g, b];
    }
  } catch {
    // Fallback to ivory paper
  }
  return [...PAPER_RGB];
}

/**
 * Freezes stroke widths in screen pixels before diving so zoomed vector lines
 * stay razor-thin instead of fattening.
 */
export function lockNonScalingStrokes(rt: SceneSvgRuntime): void {
  if (rt.strokesLocked) return;
  rt.strokesLocked = true;
  let scaleK = 1;
  try {
    const ctm = rt.svg.getScreenCTM();
    if (ctm && Number.isFinite(ctm.a) && ctm.a > 0) {
      scaleK = ctm.a;
    }
  } catch {
    scaleK = 1;
  }

  for (const el of rt.svg.querySelectorAll(SHAPE_SELECTOR)) {
    const svgEl = el as SVGElement;
    svgEl.style.strokeDasharray = "none";
    svgEl.style.strokeDashoffset = "0";
    const w = parseFloat(window.getComputedStyle(svgEl).strokeWidth) || 0;
    if (w > 0) {
      svgEl.style.strokeWidth = `${w * scaleK}px`;
      svgEl.style.vectorEffect = "non-scaling-stroke";
    }
  }
}

/**
 * Converts a scene-space point `(x, y)` to client (viewport) coordinates.
 */
export function svgPointToClient(
  svg: SVGSVGElement,
  x: number,
  y: number
): { x: number; y: number } | null {
  try {
    if (
      typeof svg.createSVGPoint !== "function" ||
      typeof svg.getScreenCTM !== "function"
    ) {
      return null;
    }
    const ctm = svg.getScreenCTM();
    if (!ctm) return null;
    const pt = svg.createSVGPoint();
    pt.x = x;
    pt.y = y;
    const sp = pt.matrixTransform(ctm);
    return { x: sp.x, y: sp.y };
  } catch {
    return null;
  }
}

function getLabelTextBox(
  rt: SceneSvgRuntime,
  l: LabelRuntime
): { x: number; y: number; x2: number; y2: number } | null {
  if (l.box !== undefined) return l.box;
  try {
    const boxes = l.texts
      .map((t) => measureTextElementBox(t, rt.svg))
      .filter((b): b is BoundingBox => b !== null && b.x2 > b.x);
    if (boxes.length === 0) {
      l.box = null;
    } else {
      l.box = {
        x: Math.min(...boxes.map((r) => r.x)),
        y: Math.min(...boxes.map((r) => r.y)),
        x2: Math.max(...boxes.map((r) => r.x2)),
        y2: Math.max(...boxes.map((r) => r.y2)),
      };
    }
  } catch {
    l.box = null;
  }
  return l.box;
}

/**
 * Finds the nearest named part (`g[data-label]`) under the pointer event:
 * 1. Direct DOM ancestor check (`[data-label]` or `[data-part]`), which works
 *    in both browsers and jsdom tests.
 * 2. SVG coordinate proximity search against text bounding boxes & label dots.
 */
export function probeLabelAtPointer(
  rt: SceneSvgRuntime,
  target: EventTarget | null,
  clientX: number,
  clientY: number
): LabelRuntime | null {
  if (target instanceof Element) {
    const directLabel = target.closest("[data-label]");
    if (directLabel) {
      const slug = directLabel.getAttribute("data-label");
      const found = rt.labels.find((l) => l.slug === slug);
      if (found) return found;
    }
    const directPart = target.closest("[data-part]");
    if (directPart) {
      const slug = directPart.getAttribute("data-part");
      const found = rt.labels.find((l) => l.slug === slug);
      if (found) return found;
    }
  }

  try {
    if (
      typeof rt.svg.createSVGPoint !== "function" ||
      typeof rt.svg.getScreenCTM !== "function"
    ) {
      return null;
    }
    const ctm = rt.svg.getScreenCTM();
    if (!ctm) return null;
    const pt = rt.svg.createSVGPoint();
    pt.x = clientX;
    pt.y = clientY;
    const p = pt.matrixTransform(ctm.inverse());
    const vbParts = (rt.svg.getAttribute("viewBox") || "0 0 640 360")
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    const vbw = vbParts[2] || rt.vb0[2] || 640;

    let best: LabelRuntime | null = null;
    let bestDist = Infinity;
    for (const l of rt.labels) {
      const b = getLabelTextBox(rt, l);
      if (
        b &&
        p.x >= b.x - 4 &&
        p.x <= b.x2 + 4 &&
        p.y >= b.y - 4 &&
        p.y <= b.y2 + 4
      ) {
        return l;
      }
      if (l.x !== null && l.y !== null) {
        const d = Math.hypot(l.x - p.x, l.y - p.y);
        if (d < bestDist) {
          bestDist = d;
          best = l;
        }
      }
    }
    if (best && bestDist < vbw * 0.14) {
      return best;
    }
  } catch {
    // Ignore CTM errors when SVG is hidden
  }
  return null;
}

/**
 * Applies timed narration highlights (`segment.highlights`) to `g[data-label]`
 * elements during playback.
 */
export function applyTimedHighlights(
  rt: SceneSvgRuntime,
  highlights: PartHighlight[],
  elapsedMs: number,
  cueClassName: string
): void {
  const activeSlugs = new Set<string>();
  for (const h of highlights) {
    const dur = h.duration_ms ?? 1600;
    if (elapsedMs >= h.at && elapsedMs <= h.at + dur) {
      activeSlugs.add(h.part);
    }
  }
  for (const l of rt.labels) {
    l.g.classList.toggle(cueClassName, activeSlugs.has(l.slug));
  }
}

// ── Optional Procedural WebAudio SFX (muted-aware) ───────────────────────────

export class TheatreSfx {
  private ensure(): AudioContext | null {
    if (typeof window === "undefined") return null;
    return getSharedAudioContext({ createIfMissing: true });
  }

  syncState(active: boolean, muted: boolean): void {
    if (!active || muted) return;
    const c = getSharedAudioContext({ createIfMissing: false });
    if (!c) return;
    try {
      // Never call suspend() on the shared AudioContext: hands-free mic capture
      // uses the same AudioContext whenever the player pauses!
      if (c.state === "suspended") {
        void c.resume().catch(() => {});
      }
    } catch {
      // Ignore WebAudio state errors
    }
  }

  tick(freq: number, muted: boolean): void {
    if (muted) return;
    const c = this.ensure();
    if (!c) return;
    try {
      if (c.state === "suspended") void c.resume().catch(() => {});
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.028, c.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + 0.12);
      osc.connect(gain).connect(c.destination);
      osc.start();
      osc.stop(c.currentTime + 0.13);
    } catch {
      // Ignore autoplay errors
    }
  }

  whoosh(durationSec: number, muted: boolean): void {
    if (muted) return;
    const c = this.ensure();
    if (!c) return;
    try {
      if (c.state === "suspended") void c.resume().catch(() => {});
      const len = Math.max(1, Math.floor(c.sampleRate * durationSec));
      const buf = c.createBuffer(1, len, c.sampleRate);
      const data = buf.getChannelData(0);
      for (let k = 0; k < len; k++) data[k] = Math.random() * 2 - 1;
      const src = c.createBufferSource();
      src.buffer = buf;
      const bp = c.createBiquadFilter();
      bp.type = "bandpass";
      bp.Q.value = 1.1;
      bp.frequency.setValueAtTime(160, c.currentTime);
      bp.frequency.exponentialRampToValueAtTime(
        3200,
        c.currentTime + durationSec * 0.92
      );
      const gain = c.createGain();
      gain.gain.setValueAtTime(0.0001, c.currentTime);
      gain.gain.exponentialRampToValueAtTime(
        0.18,
        c.currentTime + durationSec * 0.7
      );
      gain.gain.exponentialRampToValueAtTime(
        0.0001,
        c.currentTime + durationSec
      );
      src.connect(bp).connect(gain).connect(c.destination);
      src.start();
    } catch {
      // Ignore autoplay errors
    }
  }

  dispose(): void {
    // Shared AudioContext remains open across scenes and voice turns
  }
}
