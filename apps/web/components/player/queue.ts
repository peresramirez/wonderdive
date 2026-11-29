/**
 * Progressive playback queue, buffer readiness calculation, bonus-level
 * slotting (`explainer.ready`), segment-boundary animation hot-swap (#107),
 * and scale altimeter helpers.
 *
 * Pure functions — zero DOM or React coupling so every edge case is unit-tested.
 */

import {
  computeBuildEta,
  DEFAULT_BLOCK_PLAYBACK_MS,
  type BlockTimingInput,
  type ServerLessonBuildTiming,
} from "@/lib/build-eta";
import type {
  Checkpoint,
  ExplainerReadyEvent,
  ExplainerSource,
  LessonResponse,
  RealtimeEvent,
  Scene,
  SegmentManifest,
  SegmentStatus,
  SourceRef,
} from "@/lib/types";

/** Start playback once at least 15 s of contiguous segments are ready. */
export const READY_BUFFER_THRESHOLD_MS = 15_000;

export interface BonusBlockMeta {
  jobId: string;
  title: string;
  source: ExplainerSource;
  partKey?: string | null;
  segmentPos: number;
  segmentTotal: number;
  reason: string;
  sources?: SourceRef[];
}

export interface QueueBlock {
  /** Unique stable block identifier across main & bonus segments. */
  key: string;
  /** Segment manifest id (e.g. "seg-3" or "bonus-rbc-0"). */
  id: string;
  /** 0-based index in the original main story, or null for bonus blocks. */
  mainIdx: number | null;
  /** 0-based scene index (within main lesson or within the bonus explainer). */
  scene: number;
  status: SegmentStatus;
  manifest: SegmentManifest | null;
  isBonus: boolean;
  bonusMeta?: BonusBlockMeta;
  /** Optional timestamp (ms) when this block started building (#136). */
  startedAtMs?: number | null;
  /** Optional timestamp (ms) when this block became ready (#136). */
  readyAtMs?: number | null;
}

export interface BonusToastItem {
  jobId: string;
  title: string;
  reason: string;
  partKey?: string | null;
  placedAtEnd: boolean;
  afterSegmentId: string | null;
  firstBlockKey: string;
  sources?: SourceRef[];
}

export interface ProgressiveQueueState {
  blocks: QueueBlock[];
  scenesByIdx: Record<number, Scene>;
  checkpoints: Checkpoint[];
  totalExpectedSegments: number;
  lessonReady: boolean;
  noActiveJob: boolean;
  buildFailed: boolean;
  buildStartedAtMs: number | null;
  blocksStartedAtMs: number | null;
  clockMode: "relative" | "epoch" | null;
  lastObservedTimeMs: number | null;
  buildPct: number;
  buildMessage: string;
  /** Set of bonus job IDs already inserted into `blocks`. */
  insertedBonusJobIds: string[];
  /** Latest bonus ready notification for the toast banner. */
  pendingToast: BonusToastItem | null;
  /**
   * Verified animation / manifest hot-swaps that arrived while the target
   * block was actively mid-segment (#107 Goal 3: never swap mid-sentence;
   * flush strictly at the next segment boundary).
   */
  deferredHotSwaps: Record<string, SegmentManifest>;
}

export interface ApplyRealtimeEventOptions {
  /**
   * True when `currentQueueIndex` has already started narrating on stage so a
   * late hot-swap for that exact block must wait until the next segment boundary.
   */
  isPlayingActiveBlock?: boolean;
  /** Optional reference clock timestamp (ms) when applying live events. */
  nowMs?: number;
}

const EPOCH_THRESHOLD_MS = 1_000_000_000_000;

export function createInitialQueueState(
  lesson: LessonResponse | null,
  options: {
    simulateProgressive?: boolean;
    plannedTotalSegments?: number | null;
  } = {}
): ProgressiveQueueState {
  const simulate = options.simulateProgressive ?? false;
  const scenesByIdx: Record<number, Scene> = {};
  if (lesson) {
    for (const sc of lesson.scenes) {
      scenesByIdx[sc.idx] = sc;
    }
  }

  const lessonAlreadyReady = !simulate && lesson?.status === "ready";
  const lessonFailed = !simulate && lesson?.status === "failed";
  const planned =
    typeof options.plannedTotalSegments === "number" &&
    options.plannedTotalSegments > 0
      ? Math.round(options.plannedTotalSegments)
      : null;

  let totalCount: number;
  if (!lesson) {
    totalCount = Math.max(1, planned ?? 6);
  } else if (simulate || lessonAlreadyReady || lessonFailed) {
    totalCount = Math.max(1, planned ?? 0, lesson.segments.length || 6);
  } else if (planned !== null) {
    // Building with known planned total -> never shrink to partial segments.length
    totalCount = Math.max(1, planned, lesson.segments.length);
  } else {
    // Building before planned total is known -> reserve placeholders ahead of ready segments
    totalCount = Math.max(lesson.scenes.length, lesson.segments.length + 1, 6);
  }

  const blocks: QueueBlock[] = Array.from({ length: totalCount }, (_, idx) => {
    const manifest = lesson?.segments[idx] ?? null;
    const isReady = lessonAlreadyReady && manifest?.status === "ready";
    const status: SegmentStatus = simulate
      ? "queued"
      : manifest?.status ?? "queued";

    return {
      key: manifest?.id ?? `seg-${idx}`,
      id: manifest?.id ?? `seg-${idx}`,
      mainIdx: idx,
      scene: manifest?.scene ?? idx,
      status: isReady ? "ready" : status,
      manifest: simulate ? null : manifest,
      isBonus: false,
      startedAtMs: null,
      readyAtMs: null,
    };
  });

  const readyCount = blocks.filter((b) => b.status === "ready").length;
  const buildPct = lessonAlreadyReady
    ? 100
    : Math.round((readyCount / Math.max(1, blocks.length)) * 100);

  return {
    blocks,
    scenesByIdx,
    checkpoints: lesson?.checkpoints ?? [],
    totalExpectedSegments: totalCount,
    lessonReady: lessonAlreadyReady,
    noActiveJob: lessonAlreadyReady || lessonFailed,
    buildFailed: lessonFailed,
    buildStartedAtMs: null,
    blocksStartedAtMs: null,
    clockMode: null,
    lastObservedTimeMs: null,
    buildPct,
    buildMessage: lessonAlreadyReady
      ? "Lesson ready."
      : lessonFailed
        ? "Build encountered an error."
        : "Preparing your interactive lesson…",
    insertedBonusJobIds: [],
    pendingToast: null,
    deferredHotSwaps: {},
  };
}

/**
 * Flushes any deferred mid-lesson segment hot-swaps strictly at a segment
 * boundary (#107 Goal 3: never swap mid-sentence).
 */
export function flushDeferredHotSwaps(state: ProgressiveQueueState): {
  state: ProgressiveQueueState;
  swappedKeys: string[];
} {
  const pendingEntries = Object.entries(state.deferredHotSwaps);
  if (pendingEntries.length === 0) {
    return { state, swappedKeys: [] };
  }

  const swappedKeys: string[] = [];
  const nextBlocks = state.blocks.map((blk) => {
    const replacement = state.deferredHotSwaps[blk.key];
    if (!replacement) return blk;
    swappedKeys.push(blk.key);
    return {
      ...blk,
      key: replacement.id ?? blk.key,
      id: replacement.id ?? blk.id,
      scene: replacement.scene,
      status: "ready" as const,
      manifest: replacement,
    };
  });

  return {
    state: {
      ...state,
      blocks: nextBlocks,
      deferredHotSwaps: {},
    },
    swappedKeys,
  };
}

/**
 * Calculates total contiguous ready milliseconds from `fromQueueIndex` forward.
 */
export function getContiguousReadyMs(
  blocks: QueueBlock[],
  fromQueueIndex = 0
): number {
  let total = 0;
  for (let i = Math.max(0, fromQueueIndex); i < blocks.length; i++) {
    const blk = blocks[i];
    if (!blk || blk.status !== "ready" || !blk.manifest) {
      break;
    }
    total += Math.max(0, blk.manifest.duration_ms || 0);
  }
  return total;
}

/**
 * Returns true once playback should automatically start:
 * - At least `READY_BUFFER_THRESHOLD_MS` (15 s) contiguous from block 0 are ready, OR
 * - The entire lesson is marked ready and at least 1 block is ready.
 */
export function shouldAutoStartPlayback(
  state: ProgressiveQueueState,
  thresholdMs = READY_BUFFER_THRESHOLD_MS
): boolean {
  const readyMs = getContiguousReadyMs(state.blocks, 0);
  if (readyMs >= thresholdMs) return true;
  if (state.lessonReady && readyMs > 0) return true;
  const allReady =
    state.blocks.length > 0 &&
    state.blocks.every((b) => b.status === "ready" && b.manifest !== null);
  return allReady && readyMs > 0;
}

/**
 * Advances `idx` forward to the end of its scene so we NEVER insert a bonus
 * level inside a multi-segment scene.
 */
export function advanceToSceneBoundary(
  blocks: QueueBlock[],
  candidateIdx: number
): number {
  if (blocks.length === 0) return 0;
  let idx = Math.max(0, Math.min(candidateIdx, blocks.length - 1));
  const scene = blocks[idx].scene;
  while (
    idx + 1 < blocks.length &&
    !blocks[idx + 1].isBonus &&
    blocks[idx + 1].scene === scene
  ) {
    idx += 1;
  }
  return idx;
}

/**
 * Inserts a bonus explainer's segments into the play queue at a valid scene
 * boundary (or at the end when `placement.at_end` is true or `after_segment_id`
 * is null). Never splits a scene and leaves the surrounding story order intact.
 */
export function insertBonusExplainer(
  state: ProgressiveQueueState,
  event: ExplainerReadyEvent,
  currentQueueIndex: number
): ProgressiveQueueState {
  if (state.insertedBonusJobIds.includes(event.job_id)) {
    return state;
  }
  if (!event.segments || event.segments.length === 0) {
    return state;
  }

  const bonusBlocks: QueueBlock[] = event.segments.map((seg, pos) => ({
    key: `bonus:${event.job_id}:${seg.id ?? pos}`,
    id: seg.id ?? `bonus-${event.job_id}-${pos}`,
    mainIdx: null,
    scene: seg.scene,
    status: "ready",
    manifest: { ...seg, status: "ready" },
    isBonus: true,
    bonusMeta: {
      jobId: event.job_id,
      title: event.title,
      source: event.source,
      partKey: event.part_key ?? null,
      segmentPos: pos,
      segmentTotal: event.segments.length,
      reason: event.placement.reason,
      sources: event.sources,
    },
  }));

  const blocks = [...state.blocks];
  let insertAt = blocks.length;
  let placedAtEnd = true;
  let resolvedAfterSegmentId: string | null = null;

  if (!event.placement.at_end && event.placement.after_segment_id) {
    const requestedId = event.placement.after_segment_id;
    const rawIdx = blocks.findIndex(
      (b) => !b.isBonus && (b.id === requestedId || b.key === requestedId)
    );

    if (rawIdx !== -1) {
      let boundaryIdx = advanceToSceneBoundary(blocks, rawIdx);
      // If the playhead has already moved past this boundary, push to the next
      // upcoming scene boundary >= currentQueueIndex (or the end if none left).
      if (boundaryIdx < currentQueueIndex) {
        if (currentQueueIndex < blocks.length) {
          boundaryIdx = advanceToSceneBoundary(blocks, currentQueueIndex);
        } else {
          boundaryIdx = blocks.length - 1;
        }
      }

      // Skip past any already-inserted bonus blocks sitting at this exact boundary
      let slot = boundaryIdx + 1;
      while (slot < blocks.length && blocks[slot].isBonus) {
        slot += 1;
      }

      insertAt = slot;
      placedAtEnd = insertAt >= blocks.length;
      resolvedAfterSegmentId = blocks[boundaryIdx]?.id ?? requestedId;
    }
  }

  blocks.splice(insertAt, 0, ...bonusBlocks);

  return {
    ...state,
    blocks,
    insertedBonusJobIds: [...state.insertedBonusJobIds, event.job_id],
    pendingToast: {
      jobId: event.job_id,
      title: event.title,
      reason: event.placement.reason,
      partKey: event.part_key ?? null,
      placedAtEnd,
      afterSegmentId: resolvedAfterSegmentId,
      firstBlockKey: bonusBlocks[0].key,
      sources: event.sources,
    },
  };
}

/**
 * Pure reducer applying a Realtime event (from Supabase Realtime or fixture
 * `events-heart.json`) to the progressive queue state.
 *
 * When `options.isPlayingActiveBlock` is true and a `segment.ready` hot-swap
 * arrives for the currently playing block (`currentQueueIndex`), defers the
 * manifest replacement into `deferredHotSwaps` so it applies at the next
 * segment boundary rather than mid-sentence.
 */
export function applyRealtimeEvent(
  state: ProgressiveQueueState,
  event: RealtimeEvent,
  currentQueueIndex: number,
  options: ApplyRealtimeEventOptions = {}
): ProgressiveQueueState {
  const rawEventTime =
    typeof event.at_ms === "number" && Number.isFinite(event.at_ms)
      ? event.at_ms
      : typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
        ? options.nowMs
        : null;

  const eventClockMode: "relative" | "epoch" | null =
    rawEventTime !== null
      ? rawEventTime >= EPOCH_THRESHOLD_MS
        ? "epoch"
        : "relative"
      : state.clockMode;

  const nextClockMode = state.clockMode ?? eventClockMode;
  const eventTimeMs =
    rawEventTime !== null &&
    (state.clockMode === null || state.clockMode === eventClockMode)
      ? rawEventTime
      : null;
  const nextLastObserved =
    eventTimeMs !== null
      ? Math.max(state.lastObservedTimeMs ?? 0, eventTimeMs)
      : state.lastObservedTimeMs;

  switch (event.type) {
    case "job.progress": {
      return {
        ...state,
        clockMode: nextClockMode,
        lastObservedTimeMs: nextLastObserved,
        buildStartedAtMs: state.buildStartedAtMs ?? eventTimeMs,
        buildPct: Math.max(state.buildPct, Math.min(100, Math.round(event.pct))),
        buildMessage: event.message || state.buildMessage,
      };
    }

    case "story.ready": {
      const targetCount = Math.max(1, event.segments);
      let nextBlocks = [...state.blocks];
      // Expand main blocks if story reports more segments than initial placeholder
      const existingMainCount = nextBlocks.filter((b) => !b.isBonus).length;
      for (let idx = existingMainCount; idx < targetCount; idx++) {
        nextBlocks.push({
          key: `seg-${idx}`,
          id: `seg-${idx}`,
          mainIdx: idx,
          scene: idx,
          status: "queued",
          manifest: null,
          isBonus: false,
          startedAtMs: null,
          readyAtMs: null,
        });
      }
      // Trim trailing unbuilt placeholder slots if planned count is smaller than default 6
      if (!state.lessonReady && existingMainCount > targetCount) {
        nextBlocks = nextBlocks.filter(
          (b) =>
            b.isBonus ||
            b.mainIdx === null ||
            b.mainIdx < targetCount ||
            b.status !== "queued" ||
            b.manifest !== null
        );
      }
      return {
        ...state,
        clockMode: nextClockMode,
        lastObservedTimeMs: nextLastObserved,
        blocks: nextBlocks,
        totalExpectedSegments: targetCount,
      };
    }

    case "segment.building": {
      const nextBlocks = state.blocks.map((blk) => {
        if (!blk.isBonus && blk.mainIdx === event.idx && blk.status !== "ready") {
          return {
            ...blk,
            scene: event.scene ?? blk.scene,
            status: "building" as const,
            startedAtMs: blk.startedAtMs ?? eventTimeMs,
          };
        }
        return blk;
      });
      return {
        ...state,
        clockMode: nextClockMode,
        lastObservedTimeMs: nextLastObserved,
        blocksStartedAtMs: state.blocksStartedAtMs ?? eventTimeMs,
        blocks: nextBlocks,
      };
    }

    case "segment.ready": {
      const manifest: SegmentManifest = {
        ...event.manifest,
        status: "ready",
      };

      const existingQueueIdx = state.blocks.findIndex(
        (blk) => !blk.isBonus && blk.mainIdx === event.idx
      );
      const existingBlk =
        existingQueueIdx !== -1 ? state.blocks[existingQueueIdx] : null;

      // Hot-swap arriving for the block currently narrating on stage -> defer until next segment boundary!
      if (
        options.isPlayingActiveBlock &&
        existingBlk &&
        existingQueueIdx === currentQueueIndex &&
        existingBlk.status === "ready" &&
        existingBlk.manifest !== null
      ) {
        return {
          ...state,
          clockMode: nextClockMode,
          lastObservedTimeMs: nextLastObserved,
          deferredHotSwaps: {
            ...state.deferredHotSwaps,
            [existingBlk.key]: manifest,
          },
        };
      }

      let found = false;
      const nextDeferred = { ...state.deferredHotSwaps };
      const nextBlocks = state.blocks.map((blk) => {
        if (!blk.isBonus && blk.mainIdx === event.idx) {
          found = true;
          delete nextDeferred[blk.key];
          return {
            ...blk,
            key: manifest.id ?? blk.key,
            id: manifest.id ?? blk.id,
            scene: manifest.scene,
            status: "ready" as const,
            manifest,
            readyAtMs: blk.readyAtMs ?? eventTimeMs,
          };
        }
        return blk;
      });

      if (!found) {
        nextBlocks.push({
          key: manifest.id ?? `seg-${event.idx}`,
          id: manifest.id ?? `seg-${event.idx}`,
          mainIdx: event.idx,
          scene: manifest.scene,
          status: "ready",
          manifest,
          isBonus: false,
          startedAtMs: null,
          readyAtMs: eventTimeMs,
        });
      }

      const mainBlocks = nextBlocks.filter((b) => !b.isBonus);
      const readyMain = mainBlocks.filter((b) => b.status === "ready").length;
      const computedPct = Math.round(
        (readyMain / Math.max(1, mainBlocks.length)) * 100
      );

      return {
        ...state,
        clockMode: nextClockMode,
        lastObservedTimeMs: nextLastObserved,
        blocks: nextBlocks,
        deferredHotSwaps: nextDeferred,
        buildPct: Math.max(state.buildPct, computedPct),
      };
    }

    case "scene.ready": {
      if (!event.scene) return state;
      return {
        ...state,
        clockMode: nextClockMode,
        lastObservedTimeMs: nextLastObserved,
        scenesByIdx: {
          ...state.scenesByIdx,
          [event.idx]: event.scene,
        },
      };
    }

    case "lesson.ready": {
      const readyMainCount = state.blocks.filter(
        (b) => !b.isBonus && b.status === "ready" && b.manifest !== null
      ).length;
      const cleanedBlocks =
        readyMainCount > 0
          ? state.blocks.filter(
              (b) => b.isBonus || b.status === "ready" || b.manifest !== null
            )
          : state.blocks;
      return {
        ...state,
        clockMode: nextClockMode,
        lastObservedTimeMs: nextLastObserved,
        blocks: cleanedBlocks,
        totalExpectedSegments:
          readyMainCount > 0
            ? cleanedBlocks.filter((b) => !b.isBonus).length
            : state.totalExpectedSegments,
        lessonReady: true,
        noActiveJob: true,
        buildPct: 100,
        buildMessage: "Lesson ready.",
      };
    }

    case "explainer.ready": {
      return insertBonusExplainer(state, event, currentQueueIndex);
    }

    case "job.failed": {
      return {
        ...state,
        clockMode: nextClockMode,
        lastObservedTimeMs: nextLastObserved,
        buildFailed: true,
        noActiveJob: true,
        buildMessage: event.message || "Build encountered an error.",
      };
    }

    default:
      return state;
  }
}

/**
 * Returns true ONLY when the playhead has exhausted all blocks (`nextPlayableIdx === -1`)
 * AND the lesson build is finished (`lessonReady`, `noActiveJob`, or `buildFailed`).
 * Prevents `"★ All Chapters Complete"` from ever firing while blocks are still building.
 */
export function canFinishLessonQueue(
  state: ProgressiveQueueState,
  nextPlayableIdx: number
): boolean {
  if (nextPlayableIdx !== -1) return false;
  return Boolean(state.lessonReady || state.noActiveJob || state.buildFailed);
}

/**
 * Hydrates authoritative server build timings (`GET /v1/lessons/{id}/build`)
 * into `ProgressiveQueueState` so `Player` knows `planned_total`, `job_active`,
 * and per-block `started_at` / `ready_at` timestamps.
 */
export function syncServerBuildTimingToQueue(
  state: ProgressiveQueueState,
  timing: ServerLessonBuildTiming
): ProgressiveQueueState {
  const byIdx = new Map<number, NonNullable<ServerLessonBuildTiming["blocks"]>[number]>();
  for (const sb of timing.blocks ?? []) {
    if (typeof sb.idx === "number" && sb.idx >= 0) {
      byIdx.set(sb.idx, sb);
    }
  }

  let nextBlocks = state.blocks.map((blk) => {
    if (blk.isBonus || blk.mainIdx === null) return blk;
    const sb = byIdx.get(blk.mainIdx);
    if (!sb) return blk;
    return {
      ...blk,
      scene: sb.scene ?? blk.scene,
      status: blk.status === "ready" ? "ready" : sb.status,
      startedAtMs: sb.started_at ?? blk.startedAtMs ?? null,
      readyAtMs: sb.ready_at ?? blk.readyAtMs ?? null,
    };
  });

  const plannedTotal =
    typeof timing.planned_total === "number" && timing.planned_total > 0
      ? Math.round(timing.planned_total)
      : null;

  if (plannedTotal !== null) {
    const existingMainCount = nextBlocks.filter((b) => !b.isBonus).length;
    for (let idx = existingMainCount; idx < plannedTotal; idx++) {
      const sb = byIdx.get(idx);
      nextBlocks.push({
        key: `seg-${idx}`,
        id: `seg-${idx}`,
        mainIdx: idx,
        scene: sb?.scene ?? idx,
        status: sb?.status === "building" ? "building" : "queued",
        manifest: null,
        isBonus: false,
        startedAtMs: sb?.started_at ?? null,
        readyAtMs: sb?.ready_at ?? null,
      });
    }
    if (timing.status !== "ready" && existingMainCount > plannedTotal) {
      nextBlocks = nextBlocks.filter(
        (b) =>
          b.isBonus ||
          b.mainIdx === null ||
          b.mainIdx < plannedTotal ||
          b.status !== "queued" ||
          b.manifest !== null
      );
    }
  }

  const readyMainCount = nextBlocks.filter(
    (b) => !b.isBonus && b.status === "ready" && b.manifest !== null
  ).length;
  const isReady = state.lessonReady || timing.status === "ready";
  const isFailed = state.buildFailed || timing.status === "failed";
  const isInactiveBuilding =
    timing.status === "building" &&
    timing.job_active === false &&
    readyMainCount > 0;

  if (isReady && readyMainCount > 0) {
    nextBlocks = nextBlocks.filter(
      (b) => b.isBonus || b.status === "ready" || b.manifest !== null
    );
  }

  return {
    ...state,
    blocks: nextBlocks,
    totalExpectedSegments:
      plannedTotal ??
      Math.max(
        state.totalExpectedSegments,
        nextBlocks.filter((b) => !b.isBonus).length
      ),
    lessonReady: isReady,
    buildFailed: isFailed,
    noActiveJob: state.noActiveJob || isReady || isFailed || isInactiveBuilding,
    buildStartedAtMs: timing.started_at ?? state.buildStartedAtMs,
    blocksStartedAtMs: timing.blocks_started_at ?? state.blocksStartedAtMs,
    clockMode:
      typeof timing.started_at === "number" &&
      timing.started_at >= EPOCH_THRESHOLD_MS
        ? "epoch"
        : state.clockMode,
  };
}

/**
 * Computes the remaining whole seconds (`~Ns`) until the next unbuilt chapter/block
 * is ready while `Player` is waiting in `"Building the next chapter… ~Ns"`.
 */
export function computeWaitingNextEtaSeconds(
  state: ProgressiveQueueState,
  fromQueueIndex: number,
  nowMs: number,
  playbackSpeed = 1
): number {
  const mainBlocks = state.blocks.filter((b) => !b.isBonus && b.mainIdx !== null);
  const blockInputs: BlockTimingInput[] = mainBlocks.map((b) => ({
    idx: b.mainIdx ?? 0,
    status: b.status,
    durationMs: b.manifest?.duration_ms ?? DEFAULT_BLOCK_PLAYBACK_MS,
    startedAtMs: b.startedAtMs ?? null,
    readyAtMs: b.readyAtMs ?? null,
  }));

  const currentBlk = state.blocks[fromQueueIndex];
  const fromMainIdx =
    currentBlk && !currentBlk.isBonus && currentBlk.mainIdx !== null
      ? currentBlk.mainIdx
      : 0;

  const effectiveNowMs =
    state.clockMode === "relative"
      ? state.lastObservedTimeMs ?? 0
      : nowMs;

  const eta = computeBuildEta({
    blocks: blockInputs,
    totalBlocks: Math.max(state.totalExpectedSegments, blockInputs.length, 1),
    buildStartedAtMs: state.buildStartedAtMs,
    blocksStartedAtMs: state.blocksStartedAtMs,
    nowMs: effectiveNowMs,
    lessonReady: state.lessonReady,
    noActiveJob: state.noActiveJob,
    failed: state.buildFailed,
    fromBlockIndex: fromMainIdx,
    playbackSpeed,
  });

  return Math.max(1, eta.etaNextBlockSeconds || 1);
}

/**
 * Resolves a store `seek(timeSeconds, segmentIndex)` request to a queue index
 * and local offset (in seconds) within that block.
 */
export function resolveSeekTarget(
  blocks: QueueBlock[],
  timeSeconds: number,
  segmentIndex?: number
): { queueIndex: number; localTimeSec: number } {
  if (blocks.length === 0) {
    return { queueIndex: 0, localTimeSec: 0 };
  }

  // Prefer matching by mainIdx when an explicit segmentIndex is given
  if (segmentIndex !== undefined) {
    const byMain = blocks.findIndex(
      (b) => !b.isBonus && b.mainIdx === segmentIndex
    );
    if (byMain !== -1) {
      return { queueIndex: byMain, localTimeSec: 0 };
    }
    if (segmentIndex >= 0 && segmentIndex < blocks.length) {
      return { queueIndex: segmentIndex, localTimeSec: 0 };
    }
  }

  // Otherwise locate the block covering `timeSeconds`
  const targetMs = Math.max(0, timeSeconds * 1000);
  let cursorMs = 0;
  for (let i = 0; i < blocks.length; i++) {
    const durMs = blocks[i].manifest?.duration_ms ?? 8000;
    if (targetMs < cursorMs + durMs || i === blocks.length - 1) {
      const localSec = Math.max(0, (targetMs - cursorMs) / 1000);
      return { queueIndex: i, localTimeSec: Math.min(localSec, durMs / 1000) };
    }
    cursorMs += durMs;
  }

  return { queueIndex: 0, localTimeSec: 0 };
}

/**
 * Computes the cumulative start time (in seconds) of `queueIndex` across the
 * current queue.
 */
export function getBlockStartTimeSec(
  blocks: QueueBlock[],
  queueIndex: number
): number {
  let totalMs = 0;
  const clamped = Math.max(0, Math.min(queueIndex, blocks.length));
  for (let i = 0; i < clamped; i++) {
    totalMs += blocks[i].manifest?.duration_ms ?? 8000;
  }
  return totalMs / 1000;
}

// ── Scale Altimeter Math (ported from labs/zoom-theatre/index.html) ──────────

const SCALE_UNITS: Record<string, number> = {
  nm: 1e-9,
  "µm": 1e-6,
  "μm": 1e-6,
  um: 1e-6,
  mm: 1e-3,
  cm: 1e-2,
  m: 1,
};

export function scaleToMeters(scale?: string | null): number | null {
  if (!scale) return null;
  const m = String(scale)
    .replace(",", ".")
    .match(/([\d.]+)\s*(nm|µm|μm|um|mm|cm|m)\b/);
  if (!m) return null;
  const unit = SCALE_UNITS[m[2]];
  if (!unit) return null;
  return parseFloat(m[1]) * unit;
}

export function formatScaleMeters(meters: number): string {
  const fmt = (v: number) => (v < 10 ? v.toFixed(1) : Math.round(v).toString());
  if (meters >= 1) return `${fmt(meters)} m`;
  if (meters >= 0.01) return `${fmt(meters * 100)} cm`;
  if (meters >= 1e-3) return `${fmt(meters * 1e3)} mm`;
  if (meters >= 1e-6) return `${fmt(meters * 1e6)} µm`;
  return `${fmt(meters * 1e9)} nm`;
}

export function interpolateScaleLabel(
  fromScale: string | null | undefined,
  toScale: string | null | undefined,
  t: number
): string | null {
  const a = scaleToMeters(fromScale);
  const b = scaleToMeters(toScale);
  if (a && b && a > 0 && b > 0) {
    const k = Math.max(0, Math.min(1, t));
    const logVal = Math.log10(a) + (Math.log10(b) - Math.log10(a)) * k;
    return formatScaleMeters(Math.pow(10, logVal));
  }
  return fromScale ?? toScale ?? null;
}
