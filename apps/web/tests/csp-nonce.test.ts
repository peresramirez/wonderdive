import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildAppContentSecurityPolicy,
  buildPitchContentSecurityPolicy,
  generateCspNonce,
  getNextBuiltinErrorStyleHashes,
  getPitchScriptHashes,
  getPitchStyleHashes,
  HSTS_VALUE,
  middleware,
  NONCE_HEADER,
  SANDBOX_CSP,
  VIMEO_PLAYER_ORIGIN,
} from "@/middleware";

interface NextConfigModule {
  default: { env?: Record<string, string | undefined> };
  extractInlineTagBodies: (
    html: string,
    tagName: "script" | "style"
  ) => string[];
  computeCspHashesFromHtml: (html: string) => {
    scriptHashes: string[];
    styleHashes: string[];
  };
  computeNextBuiltinErrorStyleHashes: (webRootDir?: string) => string[];
}

const {
  default: nextConfig,
  computeCspHashesFromHtml,
  computeNextBuiltinErrorStyleHashes,
  extractInlineTagBodies,
} = (await import(
  pathToFileURL(path.resolve(__dirname, "../next.config.mjs")).href
)) as NextConfigModule;

function parseCspDirectives(csp: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const raw of csp.split(";")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const name = parts[0]!;
    map.set(name, parts.slice(1));
  }
  return map;
}

function extractNonceToken(tokens: string[] | undefined): string | null {
  if (!tokens) return null;
  for (const tok of tokens) {
    const match = tok.match(/^'nonce-([A-Za-z0-9+/]+=*)'$/);
    if (match?.[1]) return match[1];
  }
  return null;
}

function sha256Token(body: string): string {
  return `'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`;
}

describe("Nonce-based Content Security Policy & build-time hash derivation (Issue #134)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("generates unique 128-bit base64 nonces on every call", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 100; i += 1) {
      const nonce = generateCspNonce();
      expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(Buffer.from(nonce, "base64").byteLength).toBe(16);
      seen.add(nonce);
    }
    expect(seen.size).toBe(100);
  });

  it("omits 'unsafe-inline' and 'strict-dynamic' from script-src and derives Next 404 <style> hash dynamically at build time", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.example");
    vi.stubEnv(
      "NEXT_PUBLIC_SUPABASE_URL",
      "https://lhtkjtujrwcnpgjrfrre.supabase.co"
    );

    const expectedNextErrorHashes = computeNextBuiltinErrorStyleHashes();
    expect(expectedNextErrorHashes.length).toBeGreaterThanOrEqual(1);
    expect(nextConfig.env?.WONDERDIVE_NEXT_ERROR_STYLE_HASHES).toBe(
      expectedNextErrorHashes.join(" ")
    );
    expect(getNextBuiltinErrorStyleHashes()).toEqual(expectedNextErrorHashes);

    const nonce = generateCspNonce();
    const req = new NextRequest("https://wonderdive.vercel.app/?slug=ZAP");
    const csp = buildAppContentSecurityPolicy(req, nonce);
    const directives = parseCspDirectives(csp);

    const scriptSrc = directives.get("script-src");
    expect(scriptSrc).toEqual(["'self'", `'nonce-${nonce}'`]);
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).not.toContain("'unsafe-eval'");
    expect(scriptSrc).not.toContain("'strict-dynamic'");

    const styleSrc = directives.get("style-src");
    expect(styleSrc).toEqual([
      "'self'",
      `'nonce-${nonce}'`,
      ...expectedNextErrorHashes,
    ]);
    expect(styleSrc).not.toContain("'unsafe-inline'");

    expect(directives.get("style-src-attr")).toEqual(["'unsafe-inline'"]);
    expect(directives.get("default-src")).toEqual(["'self'"]);
    expect(directives.get("worker-src")).toEqual(["'self'", "blob:"]);
    expect(directives.get("frame-src")).toEqual([
      "https://wonderdive.vercel.app/sandbox.html",
      VIMEO_PLAYER_ORIGIN,
    ]);
    expect(directives.get("frame-src")).not.toContain("*");
    expect(directives.get("frame-ancestors")).toEqual(["'none'"]);
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("base-uri")).toEqual(["'self'"]);
    expect(directives.get("form-action")).toEqual(["'self'"]);
    expect(directives.get("connect-src")).toEqual(
      expect.arrayContaining([
        "'self'",
        "https://api.wonderdive.example",
        "https://lhtkjtujrwcnpgjrfrre.supabase.co",
        "wss://lhtkjtujrwcnpgjrfrre.supabase.co",
        "wss://api.gradium.ai",
        "wss://*.gradium.ai",
      ])
    );
    expect(directives.has("upgrade-insecure-requests")).toBe(true);
  });

  it("never allows 'unsafe-inline' in script-src even in development mode", () => {
    vi.stubEnv("NODE_ENV", "development");
    const nonce = generateCspNonce();
    const req = new NextRequest("http://localhost:3000/lesson/heart");
    const csp = buildAppContentSecurityPolicy(req, nonce);
    const directives = parseCspDirectives(csp);

    const scriptSrc = directives.get("script-src");
    expect(scriptSrc).toEqual(["'self'", `'nonce-${nonce}'`, "'unsafe-eval'"]);
    expect(scriptSrc).not.toContain("'unsafe-inline'");
  });

  it("mints a fresh nonce per request in middleware, forwards x-nonce to Next.js, and sets HSTS on every route", () => {
    vi.stubEnv("NODE_ENV", "production");

    const routes = [
      "https://wonderdive.vercel.app/",
      "https://wonderdive.vercel.app/?slug=ZAP",
      "https://wonderdive.vercel.app/create",
      "https://wonderdive.vercel.app/dashboard",
      "https://wonderdive.vercel.app/lesson/heart",
      "https://wonderdive.vercel.app/play/heart-demo",
    ];

    const nonces = new Set<string>();

    for (const url of routes) {
      const res = middleware(new NextRequest(url));
      expect(res.headers.get("strict-transport-security")).toBe(HSTS_VALUE);
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");

      const csp = res.headers.get("content-security-policy") ?? "";
      const directives = parseCspDirectives(csp);
      const scriptNonce = extractNonceToken(directives.get("script-src"));
      const styleNonce = extractNonceToken(directives.get("style-src"));

      expect(scriptNonce).toBeTruthy();
      expect(styleNonce).toBe(scriptNonce);
      expect(directives.get("script-src")).not.toContain("'unsafe-inline'");
      expect(directives.get("style-src")).not.toContain("'unsafe-inline'");

      expect(res.headers.get(`x-middleware-request-${NONCE_HEADER}`)).toBe(
        scriptNonce
      );
      expect(
        res.headers.get("x-middleware-request-content-security-policy")
      ).toBe(csp);

      nonces.add(scriptNonce!);
    }

    const resAgain = middleware(new NextRequest("https://wonderdive.vercel.app/"));
    const secondHomeNonce = extractNonceToken(
      parseCspDirectives(
        resAgain.headers.get("content-security-policy") ?? ""
      ).get("script-src")
    );
    expect(secondHomeNonce).toBeTruthy();
    expect(nonces.has(secondHomeNonce!)).toBe(false);
    expect(nonces.size).toBe(routes.length);
  });

  it("computes /pitch and /pitch-deck.html SHA-256 hashes from public/pitch-deck.html at build/test time and adapts automatically when the deck changes", () => {
    const pitchHtml = readFileSync(
      path.resolve(__dirname, "../public/pitch-deck.html"),
      "utf8"
    );
    const expectedScriptHashes = Array.from(
      new Set(extractInlineTagBodies(pitchHtml, "script").map(sha256Token))
    );
    const expectedStyleHashes = Array.from(
      new Set(extractInlineTagBodies(pitchHtml, "style").map(sha256Token))
    );

    expect(expectedScriptHashes.length).toBeGreaterThanOrEqual(1);
    expect(expectedStyleHashes.length).toBeGreaterThanOrEqual(1);
    expect(nextConfig.env?.WONDERDIVE_PITCH_SCRIPT_HASHES).toBe(
      expectedScriptHashes.join(" ")
    );
    expect(nextConfig.env?.WONDERDIVE_PITCH_STYLE_HASHES).toBe(
      expectedStyleHashes.join(" ")
    );
    expect(getPitchScriptHashes()).toEqual(expectedScriptHashes);
    expect(getPitchStyleHashes()).toEqual(expectedStyleHashes);

    for (const pitchUrl of [
      "https://wonderdive.vercel.app/pitch",
      "https://wonderdive.vercel.app/pitch-deck.html",
    ]) {
      const res = middleware(new NextRequest(pitchUrl));
      expect(res.headers.get("strict-transport-security")).toBe(HSTS_VALUE);
      expect(res.headers.get("x-frame-options")).toBe("DENY");

      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toBe(
        buildPitchContentSecurityPolicy(new NextRequest(pitchUrl))
      );
      const directives = parseCspDirectives(csp);
      expect(directives.get("script-src")).toEqual(expectedScriptHashes);
      expect(directives.get("script-src")).not.toContain("'unsafe-inline'");
      expect(directives.get("style-src")).toEqual(expectedStyleHashes);
      expect(directives.get("style-src")).not.toContain("'unsafe-inline'");
      expect(directives.get("style-src-attr")).toEqual(["'unsafe-inline'"]);
      expect(directives.get("img-src")).toEqual(["'self'", "data:"]);
      expect(directives.get("media-src")).toEqual(["'self'", "blob:"]);
      expect(directives.get("frame-src")).toEqual([VIMEO_PLAYER_ORIGIN]);
      expect(directives.get("frame-src")).not.toContain("*");
      expect(directives.get("frame-ancestors")).toEqual(["'none'"]);
      expect(directives.get("object-src")).toEqual(["'none'"]);
      expect(directives.get("base-uri")).toEqual(["'none'"]);
    }

    // Simulate editing public/pitch-deck.html (e.g. new slides / scripts) and verify
    // computeCspHashesFromHtml + buildPitchContentSecurityPolicy track the new file automatically
    const editedDeckHtml = [
      "<!doctype html><html><head>",
      "<style>body { background: #19281f; }</style>",
      "<style>.new-slide { color: #f7f1df; }</style>",
      '<script src="/ignored-external.js"></script>',
      "</head><body>",
      "<script>const slides = [1, 2, 3, 14];</script>",
      '<script type="module">console.info(slides.length);</script>',
      "</body></html>",
    ].join("\n");

    const recomputed = computeCspHashesFromHtml(editedDeckHtml);
    expect(recomputed.scriptHashes).toHaveLength(2);
    expect(recomputed.styleHashes).toHaveLength(2);

    vi.stubEnv(
      "WONDERDIVE_PITCH_SCRIPT_HASHES",
      recomputed.scriptHashes.join(" ")
    );
    vi.stubEnv(
      "WONDERDIVE_PITCH_STYLE_HASHES",
      recomputed.styleHashes.join(" ")
    );

    const updatedDirectives = parseCspDirectives(
      buildPitchContentSecurityPolicy(
        new NextRequest("https://wonderdive.vercel.app/pitch")
      )
    );
    expect(updatedDirectives.get("script-src")).toEqual(
      recomputed.scriptHashes
    );
    expect(updatedDirectives.get("style-src")).toEqual(recomputed.styleHashes);

    const sandboxRes = middleware(
      new NextRequest("https://wonderdive.vercel.app/sandbox.html")
    );
    expect(sandboxRes.headers.get("strict-transport-security")).toBe(HSTS_VALUE);
    expect(sandboxRes.headers.get("content-security-policy")).toBe(SANDBOX_CSP);
    expect(sandboxRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(sandboxRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(sandboxRes.headers.get("cache-control")).toBe("no-store");
  });
});
