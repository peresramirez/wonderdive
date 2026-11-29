import { NextResponse, type NextRequest } from "next/server";

export const NONCE_HEADER = "x-nonce";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);
const HOST_HEADER_PATTERN = /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/;
const SHA256_CSP_TOKEN_PATTERN = /^'sha256-[A-Za-z0-9+/]+=*'$/;

export const HSTS_VALUE = "max-age=63072000; includeSubDomains; preload";
export const VIMEO_PLAYER_ORIGIN = "https://player.vimeo.com";

export const SANDBOX_CSP = [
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

const SANDBOX_PERMISSIONS_POLICY =
  "accelerometer=(), autoplay=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), usb=()";

const PITCH_PATHS = new Set(["/pitch", "/pitch-deck.html"]);

const PITCH_PERMISSIONS_POLICY =
  "accelerometer=(), autoplay=(), camera=(), display-capture=(), fullscreen=(self), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), usb=()";

const APP_PERMISSIONS_POLICY =
  "accelerometer=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(self), midi=(), payment=(), usb=()";

function parseCspHashTokens(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => SHA256_CSP_TOKEN_PATTERN.test(token));
}

/**
 * Build-time SHA-256 hashes of `public/pitch-deck.html` inline `<script>` blocks,
 * computed in `next.config.mjs` and injected via `nextConfig.env`.
 */
export function getPitchScriptHashes(): string[] {
  return parseCspHashTokens(process.env.WONDERDIVE_PITCH_SCRIPT_HASHES);
}

/**
 * Build-time SHA-256 hashes of `public/pitch-deck.html` inline `<style>` blocks,
 * computed in `next.config.mjs` and injected via `nextConfig.env`.
 */
export function getPitchStyleHashes(): string[] {
  return parseCspHashTokens(process.env.WONDERDIVE_PITCH_STYLE_HASHES);
}

/**
 * Build-time SHA-256 hashes of Next.js's built-in 404 fallback `<style>` block,
 * computed from the installed `next` package in `next.config.mjs`.
 */
export function getNextBuiltinErrorStyleHashes(): string[] {
  return parseCspHashTokens(process.env.WONDERDIVE_NEXT_ERROR_STYLE_HASHES);
}

/**
 * Generate a fresh 128-bit cryptographically random base64 CSP nonce per request.
 */
export function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function parseHttpOrigin(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function toWebsocketOrigin(httpOrigin: string): string | null {
  try {
    const parsed = new URL(httpOrigin);
    if (parsed.protocol === "https:") {
      return `wss://${parsed.host}`;
    }
    if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)) {
      return `ws://${parsed.host}`;
    }
    return null;
  } catch {
    return null;
  }
}

function isHttpsRequest(request: NextRequest): boolean {
  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (forwardedProto === "https") return true;
  if (forwardedProto === "http") return false;
  return request.nextUrl.protocol === "https:";
}

function resolveSandboxFrameSources(request: NextRequest): string[] {
  const sources = new Set<string>();
  const primaryOrigin = parseHttpOrigin(request.nextUrl.origin);
  if (primaryOrigin) {
    sources.add(`${primaryOrigin}/sandbox.html`);
  }

  if (LOOPBACK_HOSTS.has(request.nextUrl.hostname)) {
    const rawHost = request.headers.get("host")?.trim().toLowerCase();
    if (rawHost && HOST_HEADER_PATTERN.test(rawHost)) {
      const proto = isHttpsRequest(request) ? "https:" : request.nextUrl.protocol;
      const altOrigin = parseHttpOrigin(`${proto}//${rawHost}`);
      if (altOrigin) {
        sources.add(`${altOrigin}/sandbox.html`);
      }
    }
  }

  return sources.size > 0 ? Array.from(sources) : ["'none'"];
}

export function buildAppContentSecurityPolicy(
  request: NextRequest,
  nonce: string = generateCspNonce()
): string {
  const isDev = process.env.NODE_ENV === "development";
  const isHttps = isHttpsRequest(request);

  const apiOrigin = parseHttpOrigin(process.env.NEXT_PUBLIC_API_BASE_URL);
  const supabaseOrigin = parseHttpOrigin(process.env.NEXT_PUBLIC_SUPABASE_URL);
  const supabaseWsOrigin = supabaseOrigin
    ? toWebsocketOrigin(supabaseOrigin)
    : null;

  const assetOrigins = Array.from(
    new Set([apiOrigin, supabaseOrigin].filter((v): v is string => Boolean(v)))
  );

  const connectSources = new Set<string>(["'self'"]);
  if (apiOrigin) connectSources.add(apiOrigin);
  if (supabaseOrigin) connectSources.add(supabaseOrigin);
  if (supabaseWsOrigin) connectSources.add(supabaseWsOrigin);
  connectSources.add("wss://api.gradium.ai");
  connectSources.add("wss://*.gradium.ai");
  if (isDev) {
    connectSources.add("ws://localhost:3000");
    connectSources.add("ws://127.0.0.1:3000");
  }

  const sandboxFrameSources = resolveSandboxFrameSources(request);
  const nextErrorStyleHashes = getNextBuiltinErrorStyleHashes();
  const scriptSrc = isDev
    ? `script-src 'self' 'nonce-${nonce}' 'unsafe-eval'`
    : `script-src 'self' 'nonce-${nonce}'`;
  const styleSrc = isDev
    ? `style-src 'self' 'nonce-${nonce}' 'unsafe-inline'`
    : ["style-src 'self'", `'nonce-${nonce}'`, ...nextErrorStyleHashes].join(
        " "
      );
  const imgSrc = ["img-src 'self' blob: data:", ...assetOrigins].join(" ");
  const mediaSrc = ["media-src 'self' blob:", ...assetOrigins].join(" ");
  const connectSrc = ["connect-src", ...Array.from(connectSources)].join(" ");
  const appFrameSources = [
    ...sandboxFrameSources.filter((src) => src !== "'none'"),
    VIMEO_PLAYER_ORIGIN,
  ];
  const frameSrc = `frame-src ${appFrameSources.join(" ")}`;

  const directives = [
    "default-src 'self'",
    scriptSrc,
    styleSrc,
    "style-src-attr 'unsafe-inline'",
    imgSrc,
    "font-src 'self' data:",
    mediaSrc,
    connectSrc,
    "worker-src 'self' blob:",
    frameSrc,
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "manifest-src 'self'",
  ];

  if (isHttps) {
    directives.push("upgrade-insecure-requests");
  }

  return directives.join("; ");
}

export function buildPitchContentSecurityPolicy(request: NextRequest): string {
  const scriptHashes = getPitchScriptHashes();
  const styleHashes = getPitchStyleHashes();

  const directives = [
    "default-src 'none'",
    scriptHashes.length > 0
      ? `script-src ${scriptHashes.join(" ")}`
      : "script-src 'none'",
    styleHashes.length > 0
      ? `style-src ${styleHashes.join(" ")}`
      : "style-src 'none'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:",
    "media-src 'self' blob:",
    "font-src 'none'",
    "connect-src 'none'",
    "worker-src 'none'",
    `frame-src ${VIMEO_PLAYER_ORIGIN}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
  ];
  if (isHttpsRequest(request)) {
    directives.push("upgrade-insecure-requests");
  }
  return directives.join("; ");
}

function applyCommonSecurityHeaders(response: NextResponse): void {
  response.headers.set("Strict-Transport-Security", HSTS_VALUE);
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("Cross-Origin-Resource-Policy", "same-origin");
  response.headers.set("X-DNS-Prefetch-Control", "off");
  response.headers.set("X-Permitted-Cross-Domain-Policies", "none");
}

export function middleware(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;

  if (pathname === "/sandbox.html") {
    const response = NextResponse.next();
    applyCommonSecurityHeaders(response);
    response.headers.set("Content-Security-Policy", SANDBOX_CSP);
    response.headers.set("X-Frame-Options", "SAMEORIGIN");
    response.headers.set("Referrer-Policy", "no-referrer");
    response.headers.set("Permissions-Policy", SANDBOX_PERMISSIONS_POLICY);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }

  if (PITCH_PATHS.has(pathname)) {
    const response = NextResponse.next();
    applyCommonSecurityHeaders(response);
    response.headers.set(
      "Content-Security-Policy",
      buildPitchContentSecurityPolicy(request)
    );
    response.headers.set("X-Frame-Options", "DENY");
    response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
    response.headers.set("Permissions-Policy", PITCH_PERMISSIONS_POLICY);
    response.headers.set("Cross-Origin-Opener-Policy", "same-origin");
    return response;
  }

  const nonce = generateCspNonce();
  const appCsp = buildAppContentSecurityPolicy(request, nonce);

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(NONCE_HEADER, nonce);
  requestHeaders.set("Content-Security-Policy", appCsp);

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });
  applyCommonSecurityHeaders(response);
  response.headers.set("Content-Security-Policy", appCsp);
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  response.headers.set("Permissions-Policy", APP_PERMISSIONS_POLICY);
  response.headers.set("Cross-Origin-Opener-Policy", "same-origin");

  return response;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml).*)",
  ],
};
