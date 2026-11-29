"use client";

import { create } from "zustand";
import type { Scene, SegmentManifest } from "@/lib/types";

export const VERIFIED_PROOF_CHIP_TEXT =
  "Animated by Gemini · checked in Google DeepMind sandbox ✓";
export const PENDING_PROOF_CHIP_TEXT = "animating…";

export type AnimationProofStatus =
  | "verified"
  | "pending"
  | "fallback"
  | "none";

export interface SegmentAnimationProvenance {
  status: AnimationProofStatus;
  model: string | null;
  sandboxMs: number | null;
  checksPassed: number | string[] | boolean | null;
  reason: string | null;
  code: string | null;
  summary: string | null;
}

export interface ActivePlateProofSnapshot {
  lessonId: string | null;
  segmentId: string | null;
  segmentIdx: number;
  sceneIdx: number;
  plateNumberLabel: string;
  plateTitle: string;
  scaleLabel: string | null;
  f13Request: string | null;
  svgUrl: string | null;
  partsCount: number;
  audioUrl: string | null;
  durationMs: number;
  captionWordCount: number;
  narrationExcerpt: string | null;
  provenance: SegmentAnimationProvenance;
  codePreviewLines: string[];
  totalCodeLines: number;
}

export interface PlateProofStoreState {
  snapshot: ActivePlateProofSnapshot | null;
  open: boolean;
}

export const usePlateProofStore = create<PlateProofStoreState>(() => ({
  snapshot: null,
  open: false,
}));

function stripControlChars(raw: string, allowNewlines = false): string {
  if (allowNewlines) {
    return raw.replace(/\p{Cc}/gu, (ch) =>
      ch === "\n" || ch === "\t" ? ch : ""
    );
  }
  return raw.replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Safely extracts animation provenance from a segment manifest (#106 / #107).
 * Tolerates `animation` being absent, `null`, a legacy string URL, or the new
 * `{ status: "verified" | "fallback" | "pending", model, sandbox_ms, checks_passed, reason? }`
 * object (as well as optional `animation_provenance` / `provenance` aliases).
 */
export function parseSegmentAnimationProvenance(
  segment: SegmentManifest | Record<string, unknown> | null | undefined,
  scene?: Scene | null
): SegmentAnimationProvenance {
  const empty: SegmentAnimationProvenance = {
    status: "none",
    model: null,
    sandboxMs: null,
    checksPassed: null,
    reason: null,
    code: null,
    summary: null,
  };

  if (!segment || !isPlainRecord(segment)) {
    return empty;
  }

  const inlineCode =
    typeof segment.animation_code === "string" && segment.animation_code.trim()
      ? stripControlChars(segment.animation_code, true).trim()
      : typeof scene?.animation_code === "string" && scene.animation_code.trim()
        ? stripControlChars(scene.animation_code, true).trim()
        : null;

  const rawAnimCandidate = isPlainRecord(segment.animation)
    ? segment.animation
    : isPlainRecord(segment.animation_provenance)
      ? segment.animation_provenance
      : isPlainRecord(segment.provenance)
        ? segment.provenance
        : null;

  if (!rawAnimCandidate) {
    return {
      ...empty,
      code: inlineCode,
    };
  }

  const rawStatus =
    typeof rawAnimCandidate.status === "string"
      ? rawAnimCandidate.status.trim().toLowerCase()
      : "";

  let status: AnimationProofStatus = "none";
  if (rawStatus === "verified") {
    status = "verified";
  } else if (
    rawStatus === "pending" ||
    rawStatus === "animating" ||
    rawStatus === "verifying" ||
    rawStatus === "running" ||
    rawStatus === "queued" ||
    rawStatus === "building"
  ) {
    status = "pending";
  } else if (
    rawStatus === "fallback" ||
    rawStatus === "failed" ||
    rawStatus === "skipped" ||
    rawStatus === "none"
  ) {
    status = "fallback";
  }

  const model =
    typeof rawAnimCandidate.model === "string" && rawAnimCandidate.model.trim()
      ? stripControlChars(rawAnimCandidate.model).slice(0, 80)
      : null;

  const rawMs =
    typeof rawAnimCandidate.sandbox_ms === "number"
      ? rawAnimCandidate.sandbox_ms
      : typeof rawAnimCandidate.sandboxMs === "number"
        ? rawAnimCandidate.sandboxMs
        : null;
  const sandboxMs =
    rawMs !== null && Number.isFinite(rawMs) && rawMs >= 0
      ? Math.round(rawMs)
      : null;

  const rawChecks =
    rawAnimCandidate.checks_passed ?? rawAnimCandidate.checksPassed ?? null;
  let checksPassed: number | string[] | boolean | null = null;
  if (typeof rawChecks === "number" && Number.isFinite(rawChecks) && rawChecks >= 0) {
    checksPassed = Math.round(rawChecks);
  } else if (Array.isArray(rawChecks)) {
    const cleaned = rawChecks
      .filter((item): item is string => typeof item === "string")
      .map((item) => stripControlChars(item).slice(0, 48))
      .filter(Boolean);
    checksPassed = cleaned.length > 0 ? cleaned : null;
  } else if (typeof rawChecks === "boolean") {
    checksPassed = rawChecks;
  }

  const reason =
    typeof rawAnimCandidate.reason === "string" && rawAnimCandidate.reason.trim()
      ? stripControlChars(rawAnimCandidate.reason).slice(0, 180)
      : null;

  const summary =
    typeof rawAnimCandidate.summary === "string" && rawAnimCandidate.summary.trim()
      ? stripControlChars(rawAnimCandidate.summary).slice(0, 180)
      : null;

  const objCode =
    typeof rawAnimCandidate.code === "string" && rawAnimCandidate.code.trim()
      ? stripControlChars(rawAnimCandidate.code, true).trim()
      : null;

  return {
    status,
    model,
    sandboxMs,
    checksPassed,
    reason,
    code: inlineCode ?? objCode,
    summary,
  };
}

/**
 * Returns runnable animation JS ONLY when segment provenance is explicitly
 * `status === "verified"` (fail-closed: never runs unverified, fallback,
 * pending, or legacy URL-only code).
 */
export function hasRunnableSegmentAnimation(
  segment: SegmentManifest | null | undefined,
  scene?: Scene | null
): { code: string; verified: boolean } | null {
  if (!segment) return null;
  const prov = parseSegmentAnimationProvenance(segment, scene);
  if (prov.status !== "verified") {
    return null;
  }
  const code = prov.code;
  if (!code) return null;
  return {
    code,
    verified: true,
  };
}

/**
 * Formats untrusted model-written animation JS into clean, read-only first lines
 * (plain strings — NEVER HTML — so React escapes every character as text).
 */
export function formatCodePreviewLines(
  code: string | null | undefined,
  maxLines = 7
): { lines: string[]; totalLines: number } {
  if (!code || !code.trim()) {
    return { lines: [], totalLines: 0 };
  }

  const sanitized = stripControlChars(code, true).trim();
  let rawLines = sanitized
    .split(/\r?\n/)
    .map((line) => line.replace(/\t/g, "  ").trimEnd())
    .filter((line) => line.trim().length > 0);

  // If Gemini returned minified / single-line statements separated by `; `, break cleanly for readability
  if (rawLines.length <= 2 && sanitized.includes(";")) {
    const expanded: string[] = [];
    let depth = 0;
    let buf = "";
    for (let i = 0; i < sanitized.length; i++) {
      const ch = sanitized[i]!;
      buf += ch;
      if (ch === "{") {
        expanded.push(`${"  ".repeat(depth)}${buf.trim()}`);
        buf = "";
        depth = Math.min(4, depth + 1);
      } else if (ch === "}") {
        const beforeBrace = buf.slice(0, -1).trim();
        if (beforeBrace) {
          expanded.push(`${"  ".repeat(depth)}${beforeBrace}`);
        }
        depth = Math.max(0, depth - 1);
        const nextChar = sanitized[i + 1];
        if (nextChar === ")" || nextChar === ";") {
          buf = "}";
        } else {
          expanded.push(`${"  ".repeat(depth)}}`);
          buf = "";
        }
      } else if (ch === ";" && depth <= 2) {
        const nextTwo = sanitized.slice(i + 1, i + 3);
        // Keep `for (let i = 0; i < n; i++)` intact on one line
        const openParens = (buf.match(/\(/g) ?? []).length;
        const closeParens = (buf.match(/\)/g) ?? []).length;
        if (openParens <= closeParens && nextTwo !== "") {
          expanded.push(`${"  ".repeat(depth)}${buf.trim()}`);
          buf = "";
        }
      }
    }
    if (buf.trim()) {
      expanded.push(`${"  ".repeat(depth)}${buf.trim()}`);
    }
    if (expanded.length > rawLines.length) {
      rawLines = expanded;
    }
  }

  const totalLines = rawLines.length;
  const lines = rawLines.slice(0, Math.max(1, maxLines)).map((line) =>
    line.length > 76 ? `${line.slice(0, 75)}…` : line
  );

  return { lines, totalLines };
}

/**
 * Formats the Google DeepMind sandbox verdict summary (checks passed + ms).
 */
export function formatSandboxVerdict(
  provenance: SegmentAnimationProvenance
): { checksLabel: string; timingLabel: string | null } {
  let checksLabel = "Checks passed";
  const cp = provenance.checksPassed;

  if (typeof cp === "number") {
    checksLabel = `${cp} ${cp === 1 ? "check" : "checks"} passed`;
  } else if (Array.isArray(cp) && cp.length > 0) {
    const joined = cp.slice(0, 3).join(", ");
    checksLabel = `${cp.length} ${cp.length === 1 ? "check" : "checks"} passed (${joined})`;
  } else if (cp === false) {
    checksLabel = "Fallback to draw-on";
  }

  const timingLabel =
    provenance.sandboxMs !== null ? `${provenance.sandboxMs} ms` : null;

  return { checksLabel, timingLabel };
}

export function buildActivePlateProofSnapshot(options: {
  lessonId?: string | null;
  lessonTitle?: string | null;
  segment: SegmentManifest | null | undefined;
  scene?: Scene | null;
  fallbackSceneIdx?: number;
}): ActivePlateProofSnapshot {
  const {
    lessonId = null,
    lessonTitle = null,
    segment,
    scene = null,
    fallbackSceneIdx = 0,
  } = options;

  const sceneIdx = scene?.idx ?? segment?.scene ?? fallbackSceneIdx;
  const plateNumberLabel = `Plate ${String(Math.max(1, sceneIdx + 1)).padStart(2, "0")}`;
  const plateTitle =
    scene?.title || lessonTitle || "Interactive Lesson";
  const provenance = parseSegmentAnimationProvenance(segment, scene);
  const { lines, totalLines } = formatCodePreviewLines(provenance.code, 7);
  const narrationRaw = segment?.narration ? stripControlChars(segment.narration) : "";
  const narrationExcerpt = narrationRaw
    ? narrationRaw.length > 96
      ? `${narrationRaw.slice(0, 95)}…`
      : narrationRaw
    : null;

  return {
    lessonId,
    segmentId: segment?.id ?? (segment ? `seg-${segment.idx}` : null),
    segmentIdx: segment?.idx ?? 0,
    sceneIdx,
    plateNumberLabel,
    plateTitle,
    scaleLabel: scene?.scale ?? null,
    f13Request: scene?.f13_request ? stripControlChars(scene.f13_request) : null,
    svgUrl: segment?.svg ?? scene?.svg_url ?? null,
    partsCount: scene?.parts?.length ?? 0,
    audioUrl: segment?.audio ?? scene?.audio_url ?? null,
    durationMs: segment?.duration_ms ?? 0,
    captionWordCount: segment?.captions?.length ?? 0,
    narrationExcerpt,
    provenance,
    codePreviewLines: lines,
    totalCodeLines: totalLines,
  };
}

function isSamePlateProofSnapshot(
  a: ActivePlateProofSnapshot | null,
  b: ActivePlateProofSnapshot | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.lessonId === b.lessonId &&
    a.segmentId === b.segmentId &&
    a.segmentIdx === b.segmentIdx &&
    a.sceneIdx === b.sceneIdx &&
    a.plateNumberLabel === b.plateNumberLabel &&
    a.plateTitle === b.plateTitle &&
    a.scaleLabel === b.scaleLabel &&
    a.svgUrl === b.svgUrl &&
    a.audioUrl === b.audioUrl &&
    a.provenance.status === b.provenance.status &&
    a.provenance.code === b.provenance.code &&
    a.provenance.sandboxMs === b.provenance.sandboxMs &&
    a.provenance.model === b.provenance.model &&
    a.totalCodeLines === b.totalCodeLines
  );
}

export function syncActivePlateProof(
  snapshot: ActivePlateProofSnapshot | null
): void {
  usePlateProofStore.setState((prev) => {
    const keepOpen =
      prev.open && snapshot?.provenance.status === "verified";
    if (prev.open === keepOpen && isSamePlateProofSnapshot(prev.snapshot, snapshot)) {
      return prev;
    }
    return {
      snapshot,
      open: keepOpen,
    };
  });
}

export function openHowItWasMade(): void {
  usePlateProofStore.setState({ open: true });
}

export function closeHowItWasMade(): void {
  usePlateProofStore.setState({ open: false });
}

export function toggleHowItWasMade(): void {
  usePlateProofStore.setState((prev) => ({ open: !prev.open }));
}

export function resetPlateProofStore(): void {
  usePlateProofStore.setState({ snapshot: null, open: false });
}
