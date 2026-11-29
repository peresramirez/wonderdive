/**
 * Lesson language selection, browser locale detection, and `localStorage` persistence (#58).
 */

export const LANGUAGE_STORAGE_KEY = "wonderdive:language";

export const SUPPORTED_LANGUAGES = ["en", "de", "es", "fr", "pt"] as const;

export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export interface LanguageOption {
  value: SupportedLanguage;
  label: string;
  shortCode: string;
  hint: string;
}

export const LANGUAGE_OPTIONS: ReadonlyArray<LanguageOption> = [
  {
    value: "en",
    label: "English",
    shortCode: "EN",
    hint: "Narration, labels, subtitles, quiz & voice Q&A in English",
  },
  {
    value: "de",
    label: "Deutsch",
    shortCode: "DE",
    hint: "Narration, labels, subtitles, quiz & voice Q&A in German",
  },
  {
    value: "es",
    label: "Español",
    shortCode: "ES",
    hint: "Narration, labels, subtitles, quiz & voice Q&A in Spanish",
  },
  {
    value: "fr",
    label: "Français",
    shortCode: "FR",
    hint: "Narration, labels, subtitles, quiz & voice Q&A in French",
  },
  {
    value: "pt",
    label: "Português",
    shortCode: "PT",
    hint: "Narration, labels, subtitles, quiz & voice Q&A in Portuguese",
  },
];

export interface NavigatorLocaleLike {
  language?: string;
  languages?: readonly string[];
}

export function isSupportedLanguage(value: unknown): value is SupportedLanguage {
  return (
    typeof value === "string" &&
    (SUPPORTED_LANGUAGES as readonly string[]).includes(value)
  );
}

export function normalizeLanguageTag(
  raw: string | null | undefined
): SupportedLanguage | null {
  if (!raw || typeof raw !== "string") return null;
  const primary = raw.trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return isSupportedLanguage(primary) ? primary : null;
}

export function detectBrowserLanguage(
  nav?: NavigatorLocaleLike | null
): SupportedLanguage {
  const target =
    nav === undefined
      ? typeof navigator !== "undefined"
        ? navigator
        : null
      : nav;
  if (!target) return "en";

  if (Array.isArray(target.languages)) {
    for (const candidate of target.languages) {
      const matched = normalizeLanguageTag(candidate);
      if (matched) return matched;
    }
  }

  const single = normalizeLanguageTag(target.language);
  return single ?? "en";
}

export function readInitialLanguage(options?: {
  storage?: Pick<Storage, "getItem"> | null;
  nav?: NavigatorLocaleLike | null;
}): SupportedLanguage {
  const storage =
    options?.storage !== undefined
      ? options.storage
      : typeof window !== "undefined"
        ? window.localStorage
        : null;

  if (storage) {
    try {
      const stored = normalizeLanguageTag(storage.getItem(LANGUAGE_STORAGE_KEY));
      if (stored) return stored;
    } catch {
      // Ignore storage access errors (private browsing / sandboxed iframes)
    }
  }

  return detectBrowserLanguage(options?.nav);
}

export function persistSelectedLanguage(
  language: SupportedLanguage,
  storage?: Pick<Storage, "setItem"> | null
): void {
  const target =
    storage !== undefined
      ? storage
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  if (!target) return;

  try {
    target.setItem(LANGUAGE_STORAGE_KEY, language);
  } catch {
    // Ignore storage quota / security errors
  }
}
