"use client";

import { useCallback, useEffect } from "react";
import { create } from "zustand";
import { getLesson } from "@/lib/api";
import { usePlayerStore } from "@/lib/player-store";
import type { LessonResponse, Scene } from "@/lib/types";
import type { ProgressiveQueueState } from "./queue";

export interface PlayerChapter {
  /** 0-based position in the chapters list. */
  index: number;
  /** Scene index (`scene.idx`) in the lesson manifest. */
  sceneIdx: number;
  /** Human-readable level/chapter title (e.g. "Layers of the heart wall"). */
  title: string;
  /** Scale label for the level (e.g. "2 cm", "100 µm"). */
  scale: string;
  /** Start timestamp (ms) of the scene's first segment on the timeline. */
  startMs: number;
  /** 0-based main segment index of the scene's first segment. */
  segmentIndex: number;
  /** Whether the scene's opening segment is buffered and ready to play immediately. */
  ready: boolean;
}

export interface UsePlayerChaptersResult {
  /** Ordered list of lesson levels/chapters with `title`, `scale`, and `startMs`. */
  chapters: PlayerChapter[];
  /** Alias for `chapters` for callers expecting `levels`. */
  levels: PlayerChapter[];
  /** 0-based index of the currently active chapter in `chapters`. */
  currentIndex: number;
  /** Raw `sceneIndex` from `usePlayerStore`. */
  sceneIndex: number;
  /** Seeks the player to the start of chapter `index`. */
  jumpToChapter: (index: number) => void;
}

interface ChaptersStoreState {
  lessonId: string | null;
  chapters: PlayerChapter[];
}

const useChaptersStore = create<ChaptersStoreState>(() => ({
  lessonId: null,
  chapters: [],
}));

/**
 * Pure builder deriving ordered `PlayerChapter[]` from `lesson` and optional
 * live `queueState` (accounting for progressive segment readiness and any
 * inserted bonus blocks).
 */
export function buildPlayerChapters(
  lesson: LessonResponse | null,
  queueState?: ProgressiveQueueState | null
): PlayerChapter[] {
  const sceneMap = new Map<number, Scene>();
  if (lesson?.scenes) {
    for (const sc of lesson.scenes) {
      sceneMap.set(sc.idx, sc);
    }
  }
  if (queueState?.scenesByIdx) {
    for (const sc of Object.values(queueState.scenesByIdx)) {
      if (sc) {
        sceneMap.set(sc.idx, sc);
      }
    }
  }

  const orderedScenes = Array.from(sceneMap.values()).sort(
    (a, b) => a.idx - b.idx
  );
  if (orderedScenes.length === 0) {
    return [];
  }

  const blocks = queueState?.blocks ?? [];
  const blockStartMs: number[] = [];
  let cursorMs = 0;
  for (let i = 0; i < blocks.length; i++) {
    blockStartMs.push(cursorMs);
    const blk = blocks[i];
    const fallbackSegDur =
      blk.mainIdx !== null ? lesson?.segments[blk.mainIdx]?.duration_ms : undefined;
    const durMs = blk.manifest?.duration_ms ?? fallbackSegDur ?? 8000;
    cursorMs += Math.max(0, durMs);
  }

  const segmentStartMsByIdx = new Map<number, number>();
  if (lesson?.segments) {
    let segCursorMs = 0;
    for (const seg of lesson.segments) {
      const explicitStart =
        typeof seg.start_ms === "number" && Number.isFinite(seg.start_ms)
          ? seg.start_ms
          : segCursorMs;
      segmentStartMsByIdx.set(seg.idx, explicitStart);
      segCursorMs = explicitStart + Math.max(0, seg.duration_ms || 8000);
    }
  }

  return orderedScenes.map((scene, index) => {
    const blockIdx = blocks.findIndex(
      (b) => !b.isBonus && b.scene === scene.idx
    );
    const firstBlock = blockIdx !== -1 ? blocks[blockIdx] : null;
    const firstLessonSeg =
      lesson?.segments.find((s) => s.scene === scene.idx) ?? null;

    const segmentIndex =
      firstBlock?.mainIdx ?? firstLessonSeg?.idx ?? scene.idx;

    let startMs = 0;
    if (blockIdx !== -1) {
      startMs = Math.round(blockStartMs[blockIdx] ?? 0);
    } else if (segmentStartMsByIdx.has(segmentIndex)) {
      startMs = Math.round(segmentStartMsByIdx.get(segmentIndex) ?? 0);
    }

    const ready = firstBlock
      ? firstBlock.status === "ready"
      : firstLessonSeg?.status === "ready";

    return {
      index,
      sceneIdx: scene.idx,
      title: scene.title,
      scale: scene.scale ?? "",
      startMs,
      segmentIndex,
      ready: Boolean(ready),
    };
  });
}

/**
 * Internal sync entry point called by `<Player />` whenever lesson metadata or
 * progressive queue blocks update.
 */
export function syncPlayerChapters(
  lessonId: string | null,
  lesson: LessonResponse | null,
  queueState?: ProgressiveQueueState | null
): void {
  const nextChapters = buildPlayerChapters(lesson, queueState);
  useChaptersStore.setState({
    lessonId,
    chapters: nextChapters,
  });
}

/** Resets chapter store state (useful in isolated tests). */
export function resetPlayerChapters(): void {
  useChaptersStore.setState({ lessonId: null, chapters: [] });
}

/**
 * Subscribes to the active lesson's chapters (`title`, `scale`, `startMs`),
 * current chapter index, and `jumpToChapter(i)` action for chapters panels and
 * top transport bars without modifying `lib/player-store.ts`.
 */
export function usePlayerChapters(lessonId?: string): UsePlayerChaptersResult {
  const storeLessonId = useChaptersStore((s) => s.lessonId);
  const chapters = useChaptersStore((s) => s.chapters);
  const activeStoreLessonId = usePlayerStore((s) => s.lessonId);
  const sceneIndex = usePlayerStore((s) => s.sceneIndex);

  const resolvedLessonId = lessonId ?? activeStoreLessonId;

  useEffect(() => {
    if (!resolvedLessonId) return;
    const current = useChaptersStore.getState();
    if (current.lessonId === resolvedLessonId && current.chapters.length > 0) {
      return;
    }
    let cancelled = false;
    void getLesson(resolvedLessonId).then((loaded) => {
      if (cancelled) return;
      const latest = useChaptersStore.getState();
      if (latest.lessonId === resolvedLessonId && latest.chapters.length > 0) {
        return;
      }
      useChaptersStore.setState({
        lessonId: resolvedLessonId,
        chapters: buildPlayerChapters(loaded, null),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [resolvedLessonId, storeLessonId, chapters.length]);

  const matchedIdx = chapters.findIndex((c) => c.sceneIdx === sceneIndex);
  const currentIndex =
    matchedIdx !== -1
      ? matchedIdx
      : chapters.length > 0
        ? Math.max(0, Math.min(sceneIndex, chapters.length - 1))
        : 0;

  const jumpToChapter = useCallback((chapterIndex: number) => {
    const list = useChaptersStore.getState().chapters;
    const idx = Math.trunc(chapterIndex);
    if (!Number.isFinite(idx) || idx < 0 || idx >= list.length) return;
    const target = list[idx];
    const store = usePlayerStore.getState();
    store.setProgress({
      sceneIndex: target.sceneIdx,
      ...(target.scale ? { scaleLabel: target.scale } : {}),
    });
    store.seek(target.startMs / 1000, target.segmentIndex);
  }, []);

  return {
    chapters,
    levels: chapters,
    currentIndex,
    sceneIndex,
    jumpToChapter,
  };
}
