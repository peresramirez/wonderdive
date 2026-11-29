import type { SourceRef } from "@/lib/types";

export interface SafeSourceRef extends SourceRef {
  safeUrl: string;
  displayDomain: string;
}

/**
 * Validate untrusted source URLs (`SECURITY.md` & `docs/api.md`):
 * only `http://` and `https://` URLs are ever rendered in browser anchors.
 */
export function sanitizeHttpUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Filter and normalize `SourceRef[]` into safe external links.
 */
export function sanitizeSources(
  sources: SourceRef[] | null | undefined
): SafeSourceRef[] {
  if (!Array.isArray(sources) || sources.length === 0) return [];
  const seen = new Set<string>();
  const result: SafeSourceRef[] = [];

  for (const src of sources) {
    if (!src || typeof src.url !== "string") continue;
    const safeUrl = sanitizeHttpUrl(src.url);
    if (!safeUrl || seen.has(safeUrl)) continue;
    seen.add(safeUrl);

    let displayDomain = (src.domain || "").trim();
    if (!displayDomain) {
      try {
        displayDomain = new URL(safeUrl).hostname.replace(/^www\./i, "");
      } catch {
        displayDomain = "source";
      }
    }

    result.push({
      ...src,
      title: (src.title || displayDomain || "Source").trim(),
      safeUrl,
      displayDomain,
    });
  }

  return result;
}

/**
 * Humanize a `part_key` slug (e.g. `"left-ventricle"` -> `"Left ventricle"`)
 * when scene metadata has not finished loading yet.
 */
export function formatPartLabel(partKey: string | null | undefined): string {
  if (!partKey) return "";
  const cleaned = partKey.trim().replace(/[-_]+/g, " ");
  if (!cleaned) return "";
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}
