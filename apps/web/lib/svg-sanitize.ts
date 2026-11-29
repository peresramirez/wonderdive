/**
 * SVG sanitization for untrusted F13 vector artwork.
 *
 * Security rule (SECURITY.md): F13 SVGs are untrusted external input.
 * Every SVG passes through DOMPurify with a strict SVG profile before being
 * parsed or mounted into the player stage.
 */

import DOMPurify from "dompurify";

const SVG_NS = "http://www.w3.org/2000/svg";

const FORBIDDEN_SVG_TAGS = [
  "script",
  "foreignobject",
  "foreignObject",
  "iframe",
  "object",
  "embed",
  "a",
  "audio",
  "video",
  "form",
  "input",
  "textarea",
  "button",
  "link",
  "meta",
  "base",
  "style",
  "animate",
  "animatemotion",
  "animatetransform",
  "animatecolor",
  "set",
  "script",
];

const EXTRA_ALLOWED_ATTR = [
  "viewBox",
  "preserveAspectRatio",
  "role",
  "aria-label",
  "aria-labelledby",
  "aria-describedby",
  "aria-hidden",
  "data-label",
  "data-labels",
  "data-part",
  "data-role",
  "vector-effect",
  "dominant-baseline",
  "text-anchor",
  "font-family",
  "font-size",
  "font-weight",
  "letter-spacing",
];

const FORBIDDEN_ATTR_PATTERNS = [/^on/i, /^xmlns:xlink$/i];

function isDangerousUri(value: string): boolean {
  const normalized = value.replace(/[\s\p{Cc}]+/gu, "").toLowerCase();
  return (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("vbscript:") ||
    normalized.startsWith("data:")
  );
}

/**
 * Validates that an SVG asset URL is safe to fetch (relative path or http/https).
 */
export function isSafeSvgUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Strips any remaining dangerous elements/attributes from a parsed SVG element.
 * Acts as defense-in-depth alongside DOMPurify's SVG profile.
 */
function hardenSvgTree(svg: SVGSVGElement): void {
  const forbiddenSelector =
    "script, foreignObject, iframe, object, embed, a, style, animate, animateMotion, animateTransform, set";
  svg.querySelectorAll(forbiddenSelector).forEach((node) => node.remove());

  const allNodes: Element[] = [svg, ...Array.from(svg.querySelectorAll("*"))];
  for (const el of allNodes) {
    for (const attr of Array.from(el.attributes)) {
      const nameLower = attr.name.toLowerCase();
      const val = attr.value.trim();

      if (FORBIDDEN_ATTR_PATTERNS.some((re) => re.test(nameLower))) {
        el.removeAttribute(attr.name);
        continue;
      }

      if (isDangerousUri(val)) {
        el.removeAttribute(attr.name);
        continue;
      }

      // Allow only same-document fragment references (#id) on href / xlink:href
      if (
        (nameLower === "href" || nameLower === "xlink:href") &&
        !val.startsWith("#")
      ) {
        el.removeAttribute(attr.name);
        continue;
      }

      // Prevent external url(...) references inside style/fill/stroke/filter/clip-path
      if (
        /url\s*\(/i.test(val) &&
        !/^url\(\s*['"]?#[a-zA-Z0-9_-]+['"]?\s*\)$/i.test(val)
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }
}

/**
 * Sanitizes raw SVG markup using DOMPurify's SVG profile.
 * Returns a clean `<svg>...</svg>` string, or `""` if input is empty or not an SVG.
 */
export function sanitizeSvgMarkup(rawSvg: string): string {
  if (typeof rawSvg !== "string") return "";
  const trimmed = rawSvg.trim();
  if (!trimmed || !/<svg[\s>]/i.test(trimmed)) return "";

  if (typeof window === "undefined") {
    return "";
  }

  const clean = DOMPurify.sanitize(trimmed, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: FORBIDDEN_SVG_TAGS,
    ADD_ATTR: EXTRA_ALLOWED_ATTR,
    ALLOW_DATA_ATTR: true,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    RETURN_DOM: false,
  });

  if (typeof clean !== "string" || !/<svg[\s>]/i.test(clean)) {
    return "";
  }

  // Defense-in-depth DOM pass to strip external hrefs and unsafe url() refs
  const parser = new DOMParser();
  const doc = parser.parseFromString(clean, "image/svg+xml");
  const root = doc.documentElement;
  if (
    !root ||
    root.nodeName.toLowerCase() !== "svg" ||
    doc.querySelector("parsererror")
  ) {
    return "";
  }

  hardenSvgTree(root as unknown as SVGSVGElement);
  return new XMLSerializer().serializeToString(root);
}

/**
 * Sanitizes raw F13 SVG text via DOMPurify and returns a ready-to-mount
 * `SVGSVGElement` owned by `targetDocument` (defaults to `document`).
 */
export function parseSafeSvgElement(
  rawSvg: string,
  targetDocument?: Document
): SVGSVGElement {
  const sanitized = sanitizeSvgMarkup(rawSvg);
  if (!sanitized) {
    throw new Error("Invalid or unsafe SVG content");
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(sanitized, "image/svg+xml");
  const root = doc.documentElement;
  if (
    !root ||
    root.nodeName.toLowerCase() !== "svg" ||
    doc.querySelector("parsererror")
  ) {
    throw new Error("Failed to parse sanitized SVG");
  }

  hardenSvgTree(root as unknown as SVGSVGElement);

  const ownerDoc =
    targetDocument ?? (typeof document !== "undefined" ? document : doc);
  const imported = ownerDoc.importNode(root, true) as unknown as SVGSVGElement;

  if (!imported.getAttribute("xmlns")) {
    imported.setAttribute("xmlns", SVG_NS);
  }
  return imported;
}
