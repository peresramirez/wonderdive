import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const WEB_ROOT = import.meta.dirname;
process.env.BROWSERSLIST_ROOT_PATH ||= WEB_ROOT;

const HSTS_VALUE = "max-age=63072000; includeSubDomains; preload";

const SANDBOX_CSP = [
  "sandbox allow-scripts",
  "frame-ancestors 'self'",
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "media-src 'none'",
  "font-src 'none'",
  "connect-src 'none'",
  "worker-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
].join("; ");

function toSha256CspToken(content) {
  return `'sha256-${createHash("sha256").update(content, "utf8").digest("base64")}'`;
}

function dedupePreservingOrder(items) {
  return Array.from(new Set(items));
}

/**
 * Extract every inline `<script>` (excluding external `<script src=...>`) or `<style>` body
 * from an HTML document using linear regex scanning (safe on multi-hundred-KB single-line files).
 *
 * @param {string} html
 * @param {"script" | "style"} tagName
 * @returns {string[]}
 */
export function extractInlineTagBodies(html, tagName) {
  const bodies = [];
  const openRe = new RegExp(`<${tagName}(?=[\\s>/])([^>]*)>`, "gi");
  const closeRe = new RegExp(`</${tagName}\\s*>`, "gi");

  let openMatch;
  while ((openMatch = openRe.exec(html)) !== null) {
    const attrs = openMatch[1] ?? "";
    const bodyStart = openMatch.index + openMatch[0].length;
    closeRe.lastIndex = bodyStart;
    const closeMatch = closeRe.exec(html);
    if (!closeMatch) break;

    openRe.lastIndex = closeMatch.index + closeMatch[0].length;

    if (tagName === "script" && /\bsrc\s*=/i.test(attrs)) {
      continue;
    }

    const body = html.slice(bodyStart, closeMatch.index);
    if (body.length > 0) {
      bodies.push(body);
    }
  }

  return bodies;
}

/**
 * Compute `'sha256-<base64>'` CSP source tokens for all inline `<script>` and `<style>` blocks
 * in a standalone HTML string.
 *
 * @param {string} html
 * @returns {{ scriptHashes: string[]; styleHashes: string[] }}
 */
export function computeCspHashesFromHtml(html) {
  const scriptHashes = dedupePreservingOrder(
    extractInlineTagBodies(html, "script").map(toSha256CspToken)
  );
  const styleHashes = dedupePreservingOrder(
    extractInlineTagBodies(html, "style").map(toSha256CspToken)
  );
  return { scriptHashes, styleHashes };
}

/**
 * Compute `'sha256-<base64>'` CSP hashes from `public/pitch-deck.html` at build/startup time
 * so edits to `/pitch` slides never drift from the middleware CSP.
 *
 * @param {string} [pitchHtmlPath]
 * @returns {{ scriptHashes: string[]; styleHashes: string[] }}
 */
export function computePitchDeckCspHashes(
  pitchHtmlPath = path.join(WEB_ROOT, "public/pitch-deck.html")
) {
  if (!fs.existsSync(pitchHtmlPath)) {
    return { scriptHashes: [], styleHashes: [] };
  }
  const html = fs.readFileSync(pitchHtmlPath, "utf8");
  return computeCspHashesFromHtml(html);
}

function unescapeJsStringLiteral(raw) {
  return raw.replace(/\\([nrt"'`\\])/g, (_match, ch) => {
    if (ch === "n") return "\n";
    if (ch === "r") return "\r";
    if (ch === "t") return "\t";
    return ch;
  });
}

/**
 * Compute `'sha256-<base64>'` CSP style hashes for Next.js's built-in 404 fallback component
 * (`HTTPAccessErrorFallback`), which renders an un-nonced inline `<style>` tag on unmatched routes.
 *
 * @param {string} [webRootDir]
 * @returns {string[]}
 */
export function computeNextBuiltinErrorStyleHashes(webRootDir = WEB_ROOT) {
  const candidateFiles = [
    path.join(
      webRootDir,
      "node_modules/next/dist/client/components/http-access-fallback/error-fallback.js"
    ),
    path.join(
      ROOT_FALLBACK_MODULES(webRootDir),
      "next/dist/client/components/http-access-fallback/error-fallback.js"
    ),
  ];

  const hashes = [];
  const styleHtmlRe =
    /"style"\s*,\s*\{\s*dangerouslySetInnerHTML\s*:\s*\{[\s\S]*?__html\s*:\s*([`"'])((?:\\.|(?!\1)[\s\S])*)\1/g;

  for (const filePath of candidateFiles) {
    if (!fs.existsSync(filePath)) continue;
    const source = fs.readFileSync(filePath, "utf8");
    let match;
    while ((match = styleHtmlRe.exec(source)) !== null) {
      const css = unescapeJsStringLiteral(match[2] ?? "");
      if (css.length > 0) {
        hashes.push(toSha256CspToken(css));
      }
    }
    if (hashes.length > 0) break;
  }

  return dedupePreservingOrder(hashes);
}

function ROOT_FALLBACK_MODULES(webRootDir) {
  return path.resolve(webRootDir, "../../node_modules");
}

const pitchCspHashes = computePitchDeckCspHashes();
const nextErrorStyleHashes = computeNextBuiltinErrorStyleHashes();

const buildTimeCspEnv = {
  WONDERDIVE_PITCH_SCRIPT_HASHES: pitchCspHashes.scriptHashes.join(" "),
  WONDERDIVE_PITCH_STYLE_HASHES: pitchCspHashes.styleHashes.join(" "),
  WONDERDIVE_NEXT_ERROR_STYLE_HASHES: nextErrorStyleHashes.join(" "),
};

// Also populate process.env when imported directly in Node/Vitest unit tests
process.env.WONDERDIVE_PITCH_SCRIPT_HASHES ||=
  buildTimeCspEnv.WONDERDIVE_PITCH_SCRIPT_HASHES;
process.env.WONDERDIVE_PITCH_STYLE_HASHES ||=
  buildTimeCspEnv.WONDERDIVE_PITCH_STYLE_HASHES;
process.env.WONDERDIVE_NEXT_ERROR_STYLE_HASHES ||=
  buildTimeCspEnv.WONDERDIVE_NEXT_ERROR_STYLE_HASHES;

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  env: buildTimeCspEnv,
  turbopack: {
    root: WEB_ROOT,
  },
  async rewrites() {
    return [{ source: "/pitch", destination: "/pitch-deck.html" }];
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "Strict-Transport-Security", value: HSTS_VALUE },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
      {
        source: "/sandbox.html",
        headers: [
          { key: "Strict-Transport-Security", value: HSTS_VALUE },
          { key: "Content-Security-Policy", value: SANDBOX_CSP },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Cache-Control", value: "no-store" },
        ],
      },
    ];
  },
};

export default nextConfig;
