import type { SegmentManifest } from "@/lib/types";

export const MAX_SUBTITLE_CHARS = 88;
export const MAX_SUBTITLE_WORDS = 15;

const DANGLING_BREAK_WORDS = new Set([
  "a",
  "an",
  "the",
  "of",
  "in",
  "on",
  "at",
  "to",
  "for",
  "with",
  "by",
  "into",
  "onto",
  "from",
  "and",
  "or",
  "but",
  "its",
  "your",
  "their",
  "our",
  "my",
  "this",
  "that",
  "these",
  "those",
  "is",
  "are",
]);

export interface SubtitleWord {
  w: string;
  t: number;
  d: number;
  index: number;
}

export interface SubtitleCue {
  cueIndex: number;
  words: SubtitleWord[];
  startMs: number;
  endMs: number;
  text: string;
}

function measureWordsChars(words: SubtitleWord[]): number {
  if (words.length === 0) return 0;
  let total = words.length - 1;
  for (const tok of words) {
    total += tok.w.length;
  }
  return total;
}

function splitSentenceWordsIntoCues(words: SubtitleWord[]): SubtitleWord[][] {
  if (words.length === 0) return [];
  if (
    words.length <= MAX_SUBTITLE_WORDS &&
    measureWordsChars(words) <= MAX_SUBTITLE_CHARS
  ) {
    return [words];
  }

  const mid = words.length / 2;
  const minSplit = Math.max(2, Math.floor(words.length * 0.3));
  const maxSplit = Math.min(words.length - 2, Math.ceil(words.length * 0.7));

  let bestIdx = Math.ceil(mid);
  let bestScore = Infinity;

  for (let k = minSplit; k <= maxSplit; k++) {
    const prevWord = words[k - 1].w;
    const cleanPrev = prevWord.replace(/["')\]»]+$/g, "").toLowerCase();
    let score = Math.abs(k - mid);
    if (/[,;:—–]["')\]»]*$/.test(prevWord)) {
      score -= 8;
    }
    if (DANGLING_BREAK_WORDS.has(cleanPrev)) {
      score += 4.5;
    }
    if (score < bestScore) {
      bestScore = score;
      bestIdx = k;
    }
  }

  return [
    ...splitSentenceWordsIntoCues(words.slice(0, bestIdx)),
    ...splitSentenceWordsIntoCues(words.slice(bestIdx)),
  ];
}

/**
 * Splits a segment's timed captions (or plain narration fallback) into natural,
 * readable <=2-line subtitle cues broken at sentence/clause boundaries.
 */
export function buildSubtitleCues(
  manifest: Pick<SegmentManifest, "narration" | "captions" | "duration_ms"> | null
): SubtitleCue[] {
  if (!manifest) return [];

  const durMs = Math.max(1000, manifest.duration_ms || 8000);
  let words: SubtitleWord[] = [];

  if (manifest.captions && manifest.captions.length > 0) {
    words = manifest.captions
      .filter((c) => Boolean(c.w && c.w.trim()))
      .map((c, index) => ({
        w: c.w.trim(),
        t: c.t,
        d: c.d ?? 250,
        index,
      }));
  } else if (manifest.narration && manifest.narration.trim()) {
    const raw = manifest.narration.trim().split(/\s+/).filter(Boolean);
    words = raw.map((w, index) => ({
      w,
      t: Math.round((index / Math.max(1, raw.length)) * durMs),
      d: Math.round(durMs / Math.max(1, raw.length)),
      index,
    }));
  }

  if (words.length === 0) return [];

  // 1. Group into sentences at terminal punctuation
  const sentences: SubtitleWord[][] = [];
  let currentSentence: SubtitleWord[] = [];
  for (const tok of words) {
    currentSentence.push(tok);
    if (/[.?!]["')\]»]*$/.test(tok.w) && currentSentence.length >= 3) {
      sentences.push(currentSentence);
      currentSentence = [];
    }
  }
  if (currentSentence.length > 0) {
    sentences.push(currentSentence);
  }

  // 2. Ensure every sentence fits comfortably within ~2 lines
  const rawChunks: SubtitleWord[][] = [];
  for (const sentence of sentences) {
    rawChunks.push(...splitSentenceWordsIntoCues(sentence));
  }

  return rawChunks.map((chunk, cueIndex) => {
    const first = chunk[0];
    const last = chunk[chunk.length - 1];
    return {
      cueIndex,
      words: chunk,
      startMs: first.t,
      endMs: Math.max(first.t + 1, last.t + Math.max(120, last.d || 250)),
      text: chunk.map((w) => w.w).join(" "),
    };
  });
}

/**
 * Resolves the active subtitle cue index and currently spoken global word index
 * at `elapsedMs` (ms from segment start).
 */
export function getActiveSubtitleState(
  cues: SubtitleCue[],
  elapsedMs: number
): { activeCueIndex: number; activeWordIndex: number } {
  if (cues.length === 0) {
    return { activeCueIndex: -1, activeWordIndex: -1 };
  }

  let activeWordIndex = 0;
  for (const cue of cues) {
    for (const tok of cue.words) {
      if (elapsedMs >= tok.t) {
        activeWordIndex = tok.index;
      }
    }
  }

  let activeCueIndex = 0;
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    const firstIdx = cue.words[0]?.index ?? 0;
    const lastIdx = cue.words[cue.words.length - 1]?.index ?? 0;
    if (activeWordIndex >= firstIdx && activeWordIndex <= lastIdx) {
      activeCueIndex = i;
      break;
    }
  }

  return { activeCueIndex, activeWordIndex };
}
