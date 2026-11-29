export const MAX_DISPLAY_NAME_LENGTH = 24;

const CONTROL_AND_BIDI_RE =
  /[\p{Cc}\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;

const BLOCKED_NAME_PATTERNS: readonly RegExp[] = [
  /\b(fuck|shit|bitch|asshole|cunt|dick|pussy|bastard|slut|whore)\b/i,
  /\b(nigger|nigga|faggot|fag|retard|kike|spic|chink)\b/i,
];

const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
};

/**
 * Explicitly escapes HTML special characters so untrusted text is safe even
 * outside React JSX text nodes (defense-in-depth; components also render names
 * strictly via React text nodes and never `dangerouslySetInnerHTML`).
 */
export function escapeHtml(raw: string): string {
  return String(raw).replace(/[&<>"'`]/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

function capLength(value: string, maxChars: number): string {
  const byCodePoints = Array.from(value).slice(0, maxChars).join("");
  return byCodePoints.length <= maxChars
    ? byCodePoints
    : byCodePoints.slice(0, maxChars);
}

/**
 * Cleans user-typed join nicknames (`1..24` chars, strips control/bidi chars
 * and angle brackets, collapses whitespace).
 */
export function cleanJoinInput(raw: string): string {
  const cleaned = String(raw)
    .replace(CONTROL_AND_BIDI_RE, "")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return capLength(cleaned, MAX_DISPLAY_NAME_LENGTH);
}

export type NameValidationResult =
  | { ok: true; value: string }
  | { ok: false; error: string };

export function validateJoinDisplayName(raw: string): NameValidationResult {
  if (!raw || !raw.trim()) {
    return {
      ok: false,
      error: "Enter your name (up to 24 characters) to join the match.",
    };
  }

  const cleaned = cleanJoinInput(raw);
  if (!cleaned) {
    return {
      ok: false,
      error: "Enter a valid name using letters or numbers (max 24 characters).",
    };
  }

  if (BLOCKED_NAME_PATTERNS.some((pattern) => pattern.test(cleaned))) {
    return {
      ok: false,
      error: "Please pick a classroom-friendly name.",
    };
  }

  return { ok: true, value: cleaned };
}

/**
 * Sanitizes untrusted leaderboard names arriving from HTTP or Realtime events.
 * Strips control and bidirectional override characters and enforces the 24-char
 * cap while preserving printable characters as plain text data (escaped by React).
 */
export function sanitizeLeaderboardName(raw: string): string {
  const cleaned = String(raw ?? "")
    .replace(CONTROL_AND_BIDI_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  const capped = capLength(cleaned, MAX_DISPLAY_NAME_LENGTH);
  return capped || "Explorer";
}

/**
 * Sanitizes a route share slug before displaying it in text or constructing paths.
 */
export function sanitizeSlugText(raw: string): string {
  const cleaned = String(raw ?? "")
    .replace(CONTROL_AND_BIDI_RE, "")
    .trim();
  const capped = capLength(cleaned, 64);
  return capped || "lesson";
}
