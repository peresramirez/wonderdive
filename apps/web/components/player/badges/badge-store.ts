"use client";

import { useSyncExternalStore } from "react";

export interface ActiveDiveBadge {
  /** Stable per-scene badge code in reading order: "D1", "D2", "D3"… */
  label: string;
  /** 1-based reading-order index. */
  index: number;
  /** Part slug (`data-label` / `ScenePart.part_key`). */
  partKey: string;
  /** Human-readable part name. */
  name: string;
  /** True when a prepared dive or bonus explainer is ready for this part. */
  hasDive: boolean;
  /** True when this part is the scene's primary `dive_into` door. */
  isSceneDiveDoor: boolean;
}

export interface ActiveDiveBadgeSnapshot {
  sceneIndex: number;
  badges: ActiveDiveBadge[];
  /** True when the active stage plate is a bonus / dive-in block rather than a main lesson scene. */
  isBonus?: boolean;
  /** Browser-loadable SVG URL of the plate whose `g[data-label]` parts produced `badges`. */
  svgUrl?: string | null;
}

export interface SyncActiveDiveBadgesOptions {
  isBonus?: boolean;
  svgUrl?: string | null;
}

const EMPTY_SNAPSHOT: ActiveDiveBadgeSnapshot = {
  sceneIndex: 0,
  badges: [],
  isBonus: false,
  svgUrl: null,
};

let snapshot: ActiveDiveBadgeSnapshot = EMPTY_SNAPSHOT;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

export function syncActiveDiveBadges(
  sceneIndex: number,
  badges: ActiveDiveBadge[],
  options?: SyncActiveDiveBadgesOptions
): void {
  const isBonus = Boolean(options?.isBonus);
  const svgUrl = options?.svgUrl ?? null;
  if (
    snapshot.sceneIndex === sceneIndex &&
    Boolean(snapshot.isBonus) === isBonus &&
    (snapshot.svgUrl ?? null) === svgUrl &&
    snapshot.badges.length === badges.length &&
    snapshot.badges.every(
      (prev, i) =>
        prev.label === badges[i].label &&
        prev.partKey === badges[i].partKey &&
        prev.name === badges[i].name &&
        prev.hasDive === badges[i].hasDive &&
        prev.isSceneDiveDoor === badges[i].isSceneDiveDoor
    )
  ) {
    return;
  }
  snapshot = { sceneIndex, badges: [...badges], isBonus, svgUrl };
  emit();
}

export function resetActiveDiveBadges(): void {
  snapshot = EMPTY_SNAPSHOT;
  emit();
}

export function getActiveDiveBadges(): ActiveDiveBadgeSnapshot {
  return snapshot;
}

export function subscribeActiveDiveBadges(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useActiveDiveBadges(): ActiveDiveBadgeSnapshot {
  return useSyncExternalStore(
    subscribeActiveDiveBadges,
    getActiveDiveBadges,
    () => EMPTY_SNAPSHOT
  );
}

const SPOKEN_NUMBER_MAP: Record<string, number> = {
  one: 1,
  won: 1,
  first: 1,
  "1st": 1,
  two: 2,
  to: 2,
  too: 2,
  second: 2,
  "2nd": 2,
  three: 3,
  third: 3,
  "3rd": 3,
  four: 4,
  for: 4,
  fourth: 4,
  "4th": 4,
  five: 5,
  fifth: 5,
  "5th": 5,
  six: 6,
  sixth: 6,
  "6th": 6,
  seven: 7,
  seventh: 7,
  "7th": 7,
  eight: 8,
  eighth: 8,
  "8th": 8,
  nine: 9,
  ninth: 9,
  "9th": 9,
  ten: 10,
  tenth: 10,
  "10th": 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
};

function parseBadgeIndex(rawToken: string): number | null {
  const cleaned = rawToken.trim().toLowerCase();
  if (!cleaned) return null;
  if (/^\d+$/.test(cleaned)) {
    const n = Number(cleaned);
    return n >= 1 && n <= 64 ? n : null;
  }
  return SPOKEN_NUMBER_MAP[cleaned] ?? null;
}

/**
 * Extracts a normalized D-badge label (e.g. `"D2"`) from spoken/typed phrases like
 * `"D2"`, `"D two"`, `"dee three"`, `"the second one"`, `"number 4"`.
 */
export function extractBadgeLabel(text: string): string | null {
  if (!text) return null;
  const direct = text.match(
    /\b(?:d|dee)[\s-]*(\d{1,2}|one|won|two|to|too|three|four|for|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen)\b/i
  );
  if (direct?.[1]) {
    const num = parseBadgeIndex(direct[1]);
    if (num !== null) return `D${num}`;
  }
  const ordinal = text.match(
    /\b(?:the\s+)?(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th|sixth|6th|seventh|7th|eighth|8th|ninth|9th|tenth|10th)\s+(?:one|part|badge|item|label)\b/i
  );
  if (ordinal?.[1]) {
    const num = parseBadgeIndex(ordinal[1]);
    if (num !== null) return `D${num}`;
  }
  const numbered = text.match(
    /\b(?:number|badge|part)\s+(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\b/i
  );
  if (numbered?.[1]) {
    const num = parseBadgeIndex(numbered[1]);
    if (num !== null) return `D${num}`;
  }
  return null;
}

function normalizeToken(raw: string): string {
  return raw.toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Resolves the `ActiveDiveBadge` for a `partKey` slug against the active block's badge list.
 */
export function resolveBadgeForPart(
  partKey: string | null | undefined,
  badges: readonly ActiveDiveBadge[] = snapshot.badges
): ActiveDiveBadge | null {
  if (!partKey || badges.length === 0) return null;
  const trimmed = partKey.trim();
  if (!trimmed) return null;

  const exact = badges.find((b) => b.partKey === trimmed);
  if (exact) return exact;

  const norm = normalizeToken(trimmed);
  return badges.find((b) => normalizeToken(b.partKey) === norm) ?? null;
}

/**
 * Resolves a badge label (`"D2"`), spoken ordinal (`"the second one"`), or part name/slug
 * against the active scene's `ActiveDiveBadge[]`.
 */
export function resolveBadgeTarget(
  query: string | null | undefined,
  badges: readonly ActiveDiveBadge[] = snapshot.badges
): ActiveDiveBadge | null {
  if (!query || badges.length === 0) return null;
  const trimmed = query.trim();
  if (!trimmed) return null;

  const badgeLabel = extractBadgeLabel(trimmed);
  if (badgeLabel) {
    const byLabel = badges.find(
      (b) => b.label.toUpperCase() === badgeLabel.toUpperCase()
    );
    if (byLabel) return byLabel;
  }

  const norm = normalizeToken(trimmed);
  for (const b of badges) {
    if (
      normalizeToken(b.partKey) === norm ||
      normalizeToken(b.name) === norm
    ) {
      return b;
    }
  }

  // Substring match (prefer longest part name/slug contained in query)
  const padded = ` ${norm} `;
  const candidates = badges
    .filter((b) => {
      const nameTok = normalizeToken(b.name);
      const keyTok = normalizeToken(b.partKey);
      return (
        (nameTok.length >= 3 && padded.includes(` ${nameTok} `)) ||
        (keyTok.length >= 3 && padded.includes(` ${keyTok} `))
      );
    })
    .sort((a, b) => b.name.length - a.name.length);

  return candidates[0] ?? null;
}
