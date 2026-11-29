import { useEffect } from "react";
import { create } from "zustand";
import type { CheckpointKind } from "./types";

export const TIME_UP_ANSWER = "time up";

const STORAGE_PREFIX = "wonderdive:mistakes:v1:";
const MAX_MISTAKES_PER_LESSON = 50;

export interface MistakeReplayCoords {
  scene_idx: number;
  segment_idx?: number | null;
  t: number;
}

export interface LessonMistake {
  quizId: string;
  question: string;
  /** Learner's submitted answer, or `"time up"` when the 10 s timer expired. */
  chosenAnswer: string;
  rightAnswer: string;
  why: string;
  chapterTitle: string;
  replay: MistakeReplayCoords | null;
  kind?: CheckpointKind;
  options?: string[];
  points?: number;
  recordedAt: number;
}

export interface LessonMistakesSnapshot {
  mistakes: LessonMistake[];
  strikes: number;
  answeredQuizIds: string[];
}

export interface RecordMistakeInput {
  quizId: string;
  question: string;
  chosenAnswer: string;
  rightAnswer: string;
  why: string;
  chapterTitle: string;
  replay?: MistakeReplayCoords | null;
  kind?: CheckpointKind;
  options?: string[];
  points?: number;
  recordedAt?: number;
}

const EMPTY_MISTAKES: LessonMistake[] = [];
const EMPTY_IDS: string[] = [];

const EMPTY_SNAPSHOT: LessonMistakesSnapshot = {
  mistakes: EMPTY_MISTAKES,
  strikes: 0,
  answeredQuizIds: EMPTY_IDS,
};

function normalizeLessonKey(lessonId: string | null | undefined): string {
  const trimmed = (lessonId ?? "").trim();
  return trimmed || "heart";
}

function storageKeyForLesson(lessonKey: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(lessonKey)}`;
}

function cleanText(raw: unknown, maxLen: number, fallback = ""): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, maxLen) : fallback;
}

function sanitizeReplayCoords(raw: unknown): MistakeReplayCoords | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const sceneIdx =
    typeof rec.scene_idx === "number" && Number.isFinite(rec.scene_idx)
      ? Math.max(0, Math.floor(rec.scene_idx))
      : null;
  const t =
    typeof rec.t === "number" && Number.isFinite(rec.t)
      ? Math.max(0, rec.t)
      : null;
  if (sceneIdx === null || t === null) return null;
  const segmentIdx =
    typeof rec.segment_idx === "number" && Number.isFinite(rec.segment_idx)
      ? Math.max(0, Math.floor(rec.segment_idx))
      : null;
  return {
    scene_idx: sceneIdx,
    ...(segmentIdx !== null ? { segment_idx: segmentIdx } : {}),
    t,
  };
}

function sanitizeMistakeEntry(raw: unknown): LessonMistake | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const quizId = cleanText(rec.quizId, 128);
  const question = cleanText(rec.question, 400);
  if (!quizId || !question) return null;

  const chosenAnswer = cleanText(rec.chosenAnswer, 120, TIME_UP_ANSWER);
  const rightAnswer = cleanText(rec.rightAnswer, 200, "See explanation");
  const why = cleanText(rec.why, 320, "Review this chapter to reinforce the concept.");
  const chapterTitle = cleanText(rec.chapterTitle, 160, "Chapter");
  const replay = sanitizeReplayCoords(rec.replay);
  const kind: CheckpointKind | undefined =
    rec.kind === "multiple_choice" || rec.kind === "short_answer"
      ? rec.kind
      : undefined;
  const options = Array.isArray(rec.options)
    ? rec.options
        .map((opt) => cleanText(opt, 160))
        .filter(Boolean)
        .slice(0, 6)
    : undefined;
  const points =
    typeof rec.points === "number" && Number.isFinite(rec.points)
      ? Math.max(0, Math.min(1000, Math.round(rec.points)))
      : undefined;
  const recordedAt =
    typeof rec.recordedAt === "number" && Number.isFinite(rec.recordedAt)
      ? rec.recordedAt
      : Date.now();

  return {
    quizId,
    question,
    chosenAnswer,
    rightAnswer,
    why,
    chapterTitle,
    replay,
    ...(kind ? { kind } : {}),
    ...(options && options.length > 0 ? { options } : {}),
    ...(points !== undefined ? { points } : {}),
    recordedAt,
  };
}

function readSessionSnapshot(lessonKey: string): LessonMistakesSnapshot | null {
  if (typeof window === "undefined") return null;
  try {
    const storage = window.sessionStorage;
    if (!storage) return null;
    const raw = storage.getItem(storageKeyForLesson(lessonKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;

    const rawMistakes = Array.isArray(parsed.mistakes) ? parsed.mistakes : [];
    const mistakes = rawMistakes
      .map(sanitizeMistakeEntry)
      .filter((item): item is LessonMistake => item !== null)
      .slice(0, MAX_MISTAKES_PER_LESSON);

    const rawAnswered = Array.isArray(parsed.answeredQuizIds)
      ? parsed.answeredQuizIds
      : [];
    const answeredSet = new Set<string>();
    for (const id of rawAnswered) {
      const cleanedId = cleanText(id, 128);
      if (cleanedId) answeredSet.add(cleanedId);
    }
    for (const m of mistakes) {
      answeredSet.add(m.quizId);
    }

    const parsedStrikes =
      typeof parsed.strikes === "number" && Number.isFinite(parsed.strikes)
        ? Math.max(mistakes.length, Math.floor(parsed.strikes))
        : mistakes.length;

    return {
      mistakes,
      strikes: parsedStrikes,
      answeredQuizIds: Array.from(answeredSet),
    };
  } catch {
    return null;
  }
}

function writeSessionSnapshot(
  lessonKey: string,
  snapshot: LessonMistakesSnapshot
): void {
  if (typeof window === "undefined") return;
  try {
    const storage = window.sessionStorage;
    if (!storage) return;
    storage.setItem(storageKeyForLesson(lessonKey), JSON.stringify(snapshot));
  } catch {
    // Works cleanly without sessionStorage (private mode / opaque iframe / quota)
  }
}

function removeSessionSnapshot(lessonKey: string): void {
  if (typeof window === "undefined") return;
  try {
    const storage = window.sessionStorage;
    if (!storage) return;
    storage.removeItem(storageKeyForLesson(lessonKey));
  } catch {
    // Ignore storage errors
  }
}

function clearAllSessionSnapshots(): void {
  if (typeof window === "undefined") return;
  try {
    const storage = window.sessionStorage;
    if (!storage) return;
    const keysToRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k && k.startsWith(STORAGE_PREFIX)) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      storage.removeItem(k);
    }
  } catch {
    // Ignore storage errors
  }
}

interface MistakesStoreState {
  byLesson: Record<string, LessonMistakesSnapshot>;
  hydratedLessons: Record<string, boolean>;
  hydrateLesson: (lessonId: string) => void;
  recordMistake: (lessonId: string, input: RecordMistakeInput) => LessonMistake;
  markAnswered: (lessonId: string, quizId: string) => void;
  clearLesson: (lessonId: string) => void;
  resetAll: () => void;
}

function resolveCurrentSnapshot(
  state: Pick<MistakesStoreState, "byLesson" | "hydratedLessons">,
  lessonKey: string
): LessonMistakesSnapshot {
  const existing = state.byLesson[lessonKey];
  if (existing) return existing;
  if (!state.hydratedLessons[lessonKey]) {
    const fromStorage = readSessionSnapshot(lessonKey);
    if (fromStorage) return fromStorage;
  }
  return EMPTY_SNAPSHOT;
}

export const useMistakesStore = create<MistakesStoreState>((set, get) => ({
  byLesson: {},
  hydratedLessons: {},

  hydrateLesson: (lessonId) => {
    const key = normalizeLessonKey(lessonId);
    const cur = get();
    if (cur.hydratedLessons[key] || cur.byLesson[key]) return;
    const stored = readSessionSnapshot(key);
    set((state) => ({
      hydratedLessons: { ...state.hydratedLessons, [key]: true },
      ...(stored
        ? { byLesson: { ...state.byLesson, [key]: stored } }
        : {}),
    }));
  },

  recordMistake: (lessonId, input) => {
    const key = normalizeLessonKey(lessonId);
    const sanitized =
      sanitizeMistakeEntry({
        ...input,
        replay: input.replay ?? null,
        recordedAt: input.recordedAt ?? Date.now(),
      }) ?? {
        quizId: cleanText(input.quizId, 128, "quiz-unknown"),
        question: cleanText(input.question, 400, "Checkpoint question"),
        chosenAnswer: cleanText(input.chosenAnswer, 120, TIME_UP_ANSWER),
        rightAnswer: cleanText(input.rightAnswer, 200, "See explanation"),
        why: cleanText(
          input.why,
          320,
          "Review this chapter to reinforce the concept."
        ),
        chapterTitle: cleanText(input.chapterTitle, 160, "Chapter"),
        replay: sanitizeReplayCoords(input.replay ?? null),
        recordedAt: input.recordedAt ?? Date.now(),
      };

    const prev = resolveCurrentSnapshot(get(), key);
    const existingIdx = prev.mistakes.findIndex(
      (m) => m.quizId === sanitized.quizId
    );
    const nextMistakes =
      existingIdx === -1
        ? [...prev.mistakes, sanitized].slice(-MAX_MISTAKES_PER_LESSON)
        : prev.mistakes.map((m, i) => (i === existingIdx ? sanitized : m));

    const nextAnswered = prev.answeredQuizIds.includes(sanitized.quizId)
      ? prev.answeredQuizIds
      : [...prev.answeredQuizIds, sanitized.quizId];

    const nextSnapshot: LessonMistakesSnapshot = {
      mistakes: nextMistakes,
      strikes: prev.strikes + 1,
      answeredQuizIds: nextAnswered,
    };

    set((state) => ({
      hydratedLessons: { ...state.hydratedLessons, [key]: true },
      byLesson: { ...state.byLesson, [key]: nextSnapshot },
    }));
    writeSessionSnapshot(key, nextSnapshot);
    return sanitized;
  },

  markAnswered: (lessonId, quizId) => {
    const key = normalizeLessonKey(lessonId);
    const cleanedQuizId = cleanText(quizId, 128);
    if (!cleanedQuizId) return;

    const prev = resolveCurrentSnapshot(get(), key);
    if (prev.answeredQuizIds.includes(cleanedQuizId) && get().byLesson[key]) {
      return;
    }

    const nextSnapshot: LessonMistakesSnapshot = {
      mistakes: prev.mistakes,
      strikes: prev.strikes,
      answeredQuizIds: prev.answeredQuizIds.includes(cleanedQuizId)
        ? prev.answeredQuizIds
        : [...prev.answeredQuizIds, cleanedQuizId],
    };

    set((state) => ({
      hydratedLessons: { ...state.hydratedLessons, [key]: true },
      byLesson: { ...state.byLesson, [key]: nextSnapshot },
    }));
    writeSessionSnapshot(key, nextSnapshot);
  },

  clearLesson: (lessonId) => {
    const key = normalizeLessonKey(lessonId);
    set((state) => {
      const nextByLesson = { ...state.byLesson };
      delete nextByLesson[key];
      return {
        hydratedLessons: { ...state.hydratedLessons, [key]: true },
        byLesson: nextByLesson,
      };
    });
    removeSessionSnapshot(key);
  },

  resetAll: () => {
    set({ byLesson: {}, hydratedLessons: {} });
    clearAllSessionSnapshots();
  },
}));

export function recordLessonMistake(
  lessonId: string,
  input: RecordMistakeInput
): LessonMistake {
  return useMistakesStore.getState().recordMistake(lessonId, input);
}

export function markCheckpointAnswered(lessonId: string, quizId: string): void {
  useMistakesStore.getState().markAnswered(lessonId, quizId);
}

export function isCheckpointAnswered(
  lessonId: string,
  quizId: string
): boolean {
  const key = normalizeLessonKey(lessonId);
  const snap = resolveCurrentSnapshot(useMistakesStore.getState(), key);
  return snap.answeredQuizIds.includes(quizId);
}

export function getLessonMistakesSnapshot(
  lessonId: string
): LessonMistakesSnapshot {
  const key = normalizeLessonKey(lessonId);
  return resolveCurrentSnapshot(useMistakesStore.getState(), key);
}

export function clearLessonMistakes(lessonId: string): void {
  useMistakesStore.getState().clearLesson(lessonId);
}

export function resetAllMistakes(): void {
  useMistakesStore.getState().resetAll();
}

export function useLessonMistakes(lessonId: string): LessonMistakesSnapshot {
  const key = normalizeLessonKey(lessonId);
  const hydrateLesson = useMistakesStore((s) => s.hydrateLesson);
  const snapshot = useMistakesStore((s) => s.byLesson[key] ?? EMPTY_SNAPSHOT);

  useEffect(() => {
    hydrateLesson(key);
  }, [hydrateLesson, key]);

  return snapshot;
}
