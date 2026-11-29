/**
 * Honest build ETA & playback-buffer unlock model (`lib/build-eta.ts`, Issue #136).
 *
 * Measures per-block build time from real `ready_at` timestamps (first two blocks,
 * then an adaptive moving average), compares predicted completion times against
 * each block's playback duration, and computes the earliest start time so every
 * later block finishes before playback reaches it (plus a safety margin).
 */

import { getAccessToken } from "./auth";
import { getApiBaseUrl, isFixtureMode } from "./env";
import type { SegmentStatus } from "./types";

/** Playback never unlocks automatically before at least 2 units are ready. */
export const MIN_UNITS_FLOOR = 2;

/** Target unit fraction (~30% of units, capped at the first 2–3 units unless ETA needs more). */
export const MIN_UNIT_FRACTION = 0.3;

/** Default playback duration fallback (ms) for blocks not yet synthesized. */
export const DEFAULT_BLOCK_PLAYBACK_MS = 8_000;

/** Default initial per-block build estimate (ms) before any block finishes. */
export const INITIAL_BLOCK_BUILD_ESTIMATE_MS = 8_500;

/**
 * Upfront prior (ms) to the first playable blocks based on recent real builds (~60 s).
 * Shown from the first second of the build view ("Ready to play in about 1 minute")
 * until real block timings arrive and replace it with the live ETA.
 */
export const INITIAL_PLAYABLE_PRIOR_MS = 60_000;

/** Default safety cushion (ms) between a block finishing and the playhead reaching it. */
export const DEFAULT_SAFETY_MARGIN_MS = 3_000;

/** Moving-average smoothing factor applied after the first measured block(s). */
const MOVING_AVERAGE_ALPHA = 0.45;

/** Blocks completing within this window (ms) are treated as one parallel wave. */
const PARALLEL_WAVE_WINDOW_MS = 1_500;

export type BlockBuildMode = "fast" | "full";

export interface BlockTimingInput {
  idx: number;
  status: SegmentStatus;
  /** Build mode (`fast` quick path vs `full` animated+verified path); optional for legacy/fixture data. */
  mode?: BlockBuildMode | null;
  /** Authoritative per-block build duration in ms reported by server when available. */
  buildMs?: number | null;
  /** Actual segment playback duration in ms once ready; optional while queued/building. */
  durationMs?: number | null;
  /** Timestamp (ms, epoch or monotonic stream offset) when this block started building. */
  startedAtMs?: number | null;
  /** Timestamp (ms, epoch or monotonic stream offset) when this block became ready. */
  readyAtMs?: number | null;
}

export interface BuildEtaInput {
  blocks: readonly BlockTimingInput[];
  /** Authoritative or current expected total units for the lesson. */
  totalBlocks: number;
  /** Timestamp (ms) when the lesson build started. */
  buildStartedAtMs?: number | null;
  /** Optional timestamp (ms) when block generation (`segment.building`) started. */
  blocksStartedAtMs?: number | null;
  /** Current reference timestamp (ms) on the same clock as `readyAtMs`. */
  nowMs: number;
  /** True once `lesson.ready` / `lesson.status === "ready"`. */
  lessonReady?: boolean;
  /** True when polling/server confirmed no build job is actively running. */
  noActiveJob?: boolean;
  /** True when the build failed terminally. */
  failed?: boolean;
  /** Current 0-based block index where playback will start or is waiting (default 0). */
  fromBlockIndex?: number;
  /** Active playback speed multiplier (0.75–1.5, default 1). */
  playbackSpeed?: number;
  /** Safety margin in ms required ahead of playback (default 2500 ms). */
  safetyMarginMs?: number;
  /** Fallback playback duration in ms for unbuilt blocks (default 8000 ms). */
  defaultPlaybackDurationMs?: number;
}

export interface MeasuredBlockPace {
  /** Measured ms per block from real `readyAtMs` samples (full-mode only when modes are tagged), or `null` before calibration. */
  avgBlockBuildMs: number | null;
  /** Effective ms per block used for forward ETA projection (never null). */
  effectiveBlockBuildMs: number;
  /** Count of ready blocks with valid `readyAtMs` timestamps used in measurement. */
  sampleCount: number;
  /** Count of ready `full`-mode blocks measured (0 when mode tags are absent or no full block is ready yet). */
  fullSampleCount: number;
  /** True when blocks carry explicit `fast` / `full` build mode tags. */
  hasModeTags: boolean;
}

export interface BuildEtaEstimate {
  readyBlocks: number;
  totalBlocks: number;
  remainingBlocks: number;
  /** Minimum ready units required before unlocking (`>= 2`, and `3` when `totalBlocks >= 7`). */
  minUnitsRequired: number;
  /** Measured ms per block from real `ready_at` timestamps (`null` before block 1 finishes). */
  avgBlockBuildMs: number | null;
  /** Measured seconds per block rounded to 1 decimal, or `null` before block 1 finishes. */
  avgBlockBuildSeconds: number | null;
  /** Effective ms per block used for remaining projections. */
  effectiveBlockBuildMs: number;
  /** Earliest timestamp (ms) when playback can start without catching up to the build. */
  earliestPlayAtMs: number;
  /** Remaining ms until `▶ Play` unlocks (`0` once `canPlay` is true). */
  etaToPlayMs: number;
  /** Remaining whole seconds (`~Ns`) until `▶ Play` unlocks (`0` once `canPlay` is true). */
  etaToPlaySeconds: number;
  /** Remaining ms until the very next unbuilt block finishes (`0` when all ready). */
  etaNextBlockMs: number;
  /** Remaining whole seconds (`~Ns`) until the next unbuilt block finishes (`0` when all ready). */
  etaNextBlockSeconds: number;
  /** Remaining ms until all planned blocks finish (`0` when all ready). */
  etaAllReadyMs: number;
  /** Remaining whole seconds until all planned blocks finish (`0` when all ready). */
  etaAllReadySeconds: number;
  /** True when `readyBlocks` satisfies the 30% / first 2–3 units gate (never before 2). */
  meetsUnitThreshold: boolean;
  /** True when predicted remaining block completions stay ahead of playback + safety margin. */
  willPlayWithoutInterruption: boolean;
  /** True when `▶ Play` should unlock ("You're ready to go"). */
  canPlay: boolean;
  /** True when `"Play now anyway"` secondary action can start immediately (`>= 1` ready block). */
  canPlayNowAnyway: boolean;
  /** True when the displayed ETA is using the upfront ~60 s prior before real block timings arrive. */
  usingInitialPrior: boolean;
}

export interface ServerLessonBuildBlock {
  idx: number;
  scene: number;
  status: SegmentStatus;
  mode?: BlockBuildMode | null;
  duration_ms?: number | null;
  build_ms?: number | null;
  started_at?: number | null;
  ready_at?: number | null;
  started_at_ms?: number | null;
  ready_at_ms?: number | null;
}

export interface ServerLessonBuildTiming {
  lesson_id: string;
  status: "queued" | "building" | "ready" | "failed";
  job_active: boolean;
  stage?: string | null;
  pct?: number | null;
  message?: string | null;
  has_uploads?: boolean;
  started_at?: number | null;
  blocks_started_at?: number | null;
  planned_total?: number | null;
  planned_chapters?: string[];
  sources?: string[];
  blocks?: ServerLessonBuildBlock[];
}

const SAFE_LESSON_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function isFiniteTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Computes the minimum ready units gate:
 * - Never before 2 (`MIN_UNITS_FLOOR`) while actively building.
 * - At least 30% of units OR the first 2–3 units (`2` for `<= 6` units, `3` for `>= 7` units).
 * - Single-unit lessons (`totalBlocks === 1`) require `1` once `lessonReady` is true.
 */
export function computeMinUnitsToUnlock(
  totalBlocks: number,
  lessonReady = false
): number {
  const safeTotal = Math.max(1, Math.round(totalBlocks || 1));
  if (lessonReady && safeTotal < MIN_UNITS_FLOOR) {
    return safeTotal;
  }
  if (safeTotal < MIN_UNITS_FLOOR) {
    return MIN_UNITS_FLOOR;
  }
  const thirtyPctUnits = Math.ceil(safeTotal * MIN_UNIT_FRACTION);
  return Math.max(MIN_UNITS_FLOOR, Math.min(3, thirtyPctUnits));
}

/**
 * Measures per-block build time from real `readyAtMs` timestamps:
 * - When blocks carry `mode` (`fast` | `full`, Issue #167): calibrates strictly from `full`-mode
 *   blocks (block 2 first, then the moving average of subsequent full blocks), NEVER from the
 *   fast lane alone.
 * - When `mode` tags are absent (legacy / fixture snapshots): uses all ready blocks (first two
 *   blocks, then completion-wave moving average).
 */
export function measureAvgBlockBuildMs(
  blocks: readonly BlockTimingInput[],
  options: {
    buildStartedAtMs?: number | null;
    blocksStartedAtMs?: number | null;
    nowMs?: number | null;
    lessonReady?: boolean;
    noActiveJob?: boolean;
  } = {}
): MeasuredBlockPace {
  const hasModeTags = blocks.some(
    (b) => b.mode === "fast" || b.mode === "full"
  );

  if (hasModeTags) {
    const readyFullSamples = blocks
      .filter(
        (b): b is BlockTimingInput & { readyAtMs: number } =>
          b.status === "ready" &&
          b.mode === "full" &&
          isFiniteTime(b.readyAtMs)
      )
      .sort((a, b) => a.readyAtMs - b.readyAtMs || a.idx - b.idx);

    const fullSampleCount = readyFullSamples.length;
    const buildingFullStarts = blocks
      .filter(
        (b) =>
          b.status === "building" &&
          b.mode === "full" &&
          isFiniteTime(b.startedAtMs)
      )
      .map((b) => b.startedAtMs as number);

    if (fullSampleCount === 0) {
      const startRef =
        buildingFullStarts.length > 0
          ? Math.min(...buildingFullStarts)
          : isFiniteTime(options.blocksStartedAtMs)
            ? options.blocksStartedAtMs
            : isFiniteTime(options.buildStartedAtMs)
              ? options.buildStartedAtMs
              : null;
      const elapsedSoFar =
        startRef !== null && isFiniteTime(options.nowMs)
          ? Math.max(0, options.nowMs - startRef)
          : 0;
      const effective = Math.max(
        INITIAL_BLOCK_BUILD_ESTIMATE_MS,
        elapsedSoFar * 0.85
      );
      return {
        avgBlockBuildMs: null,
        effectiveBlockBuildMs: Math.round(effective),
        sampleCount: 0,
        fullSampleCount: 0,
        hasModeTags: true,
      };
    }

    const firstFull = readyFullSamples[0]!;
    const rawAnchor = isFiniteTime(firstFull.startedAtMs)
      ? firstFull.startedAtMs
      : isFiniteTime(options.blocksStartedAtMs)
        ? options.blocksStartedAtMs
        : isFiniteTime(options.buildStartedAtMs)
          ? options.buildStartedAtMs
          : null;
    const anchorMs =
      rawAnchor !== null ? Math.min(rawAnchor, firstFull.readyAtMs) : null;

    const measureSingleFullDuration = (
      blk: BlockTimingInput & { readyAtMs: number }
    ): number | null => {
      if (isFiniteTime(blk.buildMs) && blk.buildMs > 0) {
        return blk.buildMs;
      }
      if (isFiniteTime(blk.startedAtMs) && blk.readyAtMs > blk.startedAtMs) {
        return blk.readyAtMs - blk.startedAtMs;
      }
      return null;
    };

    const firstMeasured = measureSingleFullDuration(firstFull);
    let avgMs: number;
    if (firstMeasured !== null) {
      avgMs = firstMeasured;
    } else if (anchorMs !== null && firstFull.readyAtMs > anchorMs) {
      avgMs = firstFull.readyAtMs - anchorMs;
    } else {
      avgMs = INITIAL_BLOCK_BUILD_ESTIMATE_MS;
    }

    let prevWaveEnd = firstFull.readyAtMs;
    let idx = 1;
    while (idx < fullSampleCount) {
      let waveEnd = readyFullSamples[idx]!.readyAtMs;
      let waveCount = 1;
      while (
        idx + waveCount < fullSampleCount &&
        readyFullSamples[idx + waveCount]!.readyAtMs - waveEnd <=
          PARALLEL_WAVE_WINDOW_MS
      ) {
        waveEnd = readyFullSamples[idx + waveCount]!.readyAtMs;
        waveCount += 1;
      }

      let perBlockWaveMs: number;
      const singleBlk = readyFullSamples[idx]!;
      const singleOwn =
        waveCount === 1 ? measureSingleFullDuration(singleBlk) : null;
      if (
        waveCount === 1 &&
        singleOwn !== null &&
        isFiniteTime(singleBlk.startedAtMs) &&
        singleBlk.startedAtMs >= prevWaveEnd
      ) {
        // Block started after the prior full block finished (not queued behind it): use its own duration
        // so any idle wait for the plan never inflates the full-block pace.
        perBlockWaveMs = Math.max(200, singleOwn);
      } else {
        const deltaMs = Math.max(200, waveEnd - prevWaveEnd);
        perBlockWaveMs = deltaMs / waveCount;
      }

      for (let w = 0; w < waveCount; w++) {
        avgMs =
          (1 - MOVING_AVERAGE_ALPHA) * avgMs +
          MOVING_AVERAGE_ALPHA * perBlockWaveMs;
      }
      prevWaveEnd = waveEnd;
      idx += waveCount;
    }

    avgMs = Math.max(250, avgMs);
    let effectiveMs = avgMs;

    const lastFullReadyMs = readyFullSamples[fullSampleCount - 1]!.readyAtMs;
    const hasPendingFull = blocks.some(
      (b) => b.status !== "ready" && b.mode === "full"
    );
    if (
      hasPendingFull &&
      !options.lessonReady &&
      !options.noActiveJob &&
      isFiniteTime(options.nowMs) &&
      options.nowMs > lastFullReadyMs
    ) {
      const stallMs = options.nowMs - lastFullReadyMs;
      if (stallMs > effectiveMs) {
        effectiveMs =
          (effectiveMs * fullSampleCount + stallMs) / (fullSampleCount + 1);
        effectiveMs = Math.max(effectiveMs, stallMs * 0.85);
      }
    }

    return {
      avgBlockBuildMs: Math.round(avgMs),
      effectiveBlockBuildMs: Math.round(effectiveMs),
      sampleCount: fullSampleCount,
      fullSampleCount,
      hasModeTags: true,
    };
  }

  const readySamples = blocks
    .filter(
      (b): b is BlockTimingInput & { readyAtMs: number } =>
        b.status === "ready" && isFiniteTime(b.readyAtMs)
    )
    .sort((a, b) => a.readyAtMs - b.readyAtMs || a.idx - b.idx);

  const sampleCount = readySamples.length;
  if (sampleCount === 0) {
    const anyReadyWithoutTimestamp = blocks.some((b) => b.status === "ready");
    const startRef = isFiniteTime(options.blocksStartedAtMs)
      ? options.blocksStartedAtMs
      : isFiniteTime(options.buildStartedAtMs)
        ? options.buildStartedAtMs
        : null;
    const elapsedSoFar =
      !anyReadyWithoutTimestamp &&
      startRef !== null &&
      isFiniteTime(options.nowMs)
        ? Math.max(0, options.nowMs - startRef)
        : 0;
    const effective = Math.max(INITIAL_BLOCK_BUILD_ESTIMATE_MS, elapsedSoFar * 0.75);
    return {
      avgBlockBuildMs: null,
      effectiveBlockBuildMs: Math.round(effective),
      sampleCount: 0,
      fullSampleCount: 0,
      hasModeTags: false,
    };
  }

  const firstReady = readySamples[0]!;
  const rawAnchor = isFiniteTime(options.blocksStartedAtMs)
    ? options.blocksStartedAtMs
    : isFiniteTime(firstReady.startedAtMs)
      ? firstReady.startedAtMs
      : isFiniteTime(options.buildStartedAtMs)
        ? options.buildStartedAtMs
        : null;
  const anchorMs =
    rawAnchor !== null ? Math.min(rawAnchor, firstReady.readyAtMs) : null;

  let avgMs: number;

  if (sampleCount === 1) {
    if (
      isFiniteTime(firstReady.startedAtMs) &&
      firstReady.readyAtMs > firstReady.startedAtMs
    ) {
      avgMs = firstReady.readyAtMs - firstReady.startedAtMs;
    } else if (anchorMs !== null && firstReady.readyAtMs > anchorMs) {
      avgMs = firstReady.readyAtMs - anchorMs;
    } else {
      avgMs = INITIAL_BLOCK_BUILD_ESTIMATE_MS;
    }
  } else {
    const secondReady = readySamples[1]!;
    if (anchorMs !== null && secondReady.readyAtMs > anchorMs) {
      avgMs = (secondReady.readyAtMs - anchorMs) / 2;
    } else {
      avgMs = Math.max(250, secondReady.readyAtMs - firstReady.readyAtMs);
    }

    // Group blocks 2..k-1 into completion waves so simultaneous batch arrivals share wave time
    let prevWaveEnd = secondReady.readyAtMs;
    let idx = 2;
    while (idx < sampleCount) {
      let waveEnd = readySamples[idx]!.readyAtMs;
      let waveCount = 1;
      while (
        idx + waveCount < sampleCount &&
        readySamples[idx + waveCount]!.readyAtMs - waveEnd <=
          PARALLEL_WAVE_WINDOW_MS
      ) {
        waveEnd = readySamples[idx + waveCount]!.readyAtMs;
        waveCount += 1;
      }
      const deltaMs = Math.max(200, waveEnd - prevWaveEnd);
      const perBlockWaveMs = deltaMs / waveCount;
      for (let w = 0; w < waveCount; w++) {
        avgMs =
          (1 - MOVING_AVERAGE_ALPHA) * avgMs +
          MOVING_AVERAGE_ALPHA * perBlockWaveMs;
      }
      prevWaveEnd = waveEnd;
      idx += waveCount;
    }
  }

  avgMs = Math.max(250, avgMs);
  let effectiveMs = avgMs;

  // If a build is still active and the time since the last ready block already exceeds
  // the historical average, adapt upward so the ETA never stalls at ~1s on a slow drawing.
  const lastReadyMs = readySamples[sampleCount - 1]!.readyAtMs;
  if (
    !options.lessonReady &&
    !options.noActiveJob &&
    isFiniteTime(options.nowMs) &&
    options.nowMs > lastReadyMs
  ) {
    const stallMs = options.nowMs - lastReadyMs;
    if (stallMs > effectiveMs) {
      effectiveMs = (effectiveMs * sampleCount + stallMs) / (sampleCount + 1);
      effectiveMs = Math.max(effectiveMs, stallMs * 0.85);
    }
  }

  return {
    avgBlockBuildMs: Math.round(avgMs),
    effectiveBlockBuildMs: Math.round(effectiveMs),
    sampleCount,
    fullSampleCount: 0,
    hasModeTags: false,
  };
}

/**
 * Computes full playback-buffer readiness, measured pace, and remaining ETAs.
 */
export function computeBuildEta(input: BuildEtaInput): BuildEtaEstimate {
  const nowMs = isFiniteTime(input.nowMs) ? input.nowMs : 0;
  const lessonReady = Boolean(input.lessonReady);
  const noActiveJob = Boolean(input.noActiveJob);
  const failed = Boolean(input.failed);
  const playbackSpeed =
    typeof input.playbackSpeed === "number" && input.playbackSpeed > 0
      ? input.playbackSpeed
      : 1;
  const safetyMarginMs =
    typeof input.safetyMarginMs === "number" && input.safetyMarginMs >= 0
      ? input.safetyMarginMs
      : DEFAULT_SAFETY_MARGIN_MS;
  const defaultDurationMs =
    typeof input.defaultPlaybackDurationMs === "number" &&
    input.defaultPlaybackDurationMs > 0
      ? input.defaultPlaybackDurationMs
      : DEFAULT_BLOCK_PLAYBACK_MS;

  const byIdx = new Map<number, BlockTimingInput>();
  let maxIdxSeen = -1;
  for (const blk of input.blocks) {
    if (typeof blk.idx === "number" && blk.idx >= 0) {
      byIdx.set(blk.idx, blk);
      if (blk.idx > maxIdxSeen) maxIdxSeen = blk.idx;
    }
  }

  const readyCountFromBlocks = Array.from(byIdx.values()).filter(
    (b) => b.status === "ready"
  ).length;
  const totalBlocks = Math.max(
    1,
    Math.round(input.totalBlocks || 0),
    maxIdxSeen + 1,
    readyCountFromBlocks
  );

  const normalizedBlocks: BlockTimingInput[] = Array.from(
    { length: totalBlocks },
    (_, idx) => {
      const existing = byIdx.get(idx);
      if (existing) return existing;
      return {
        idx,
        status: lessonReady ? "ready" : "queued",
        durationMs: defaultDurationMs,
      };
    }
  );

  const readyBlocks = normalizedBlocks.filter((b) => b.status === "ready").length;
  const remainingBlocks = Math.max(0, totalBlocks - readyBlocks);

  const pace = measureAvgBlockBuildMs(normalizedBlocks, {
    buildStartedAtMs: input.buildStartedAtMs,
    blocksStartedAtMs: input.blocksStartedAtMs,
    nowMs,
    lessonReady,
    noActiveJob,
  });

  // When full/fast build modes are tagged (#167), Play can unlock once at least 2 playable blocks
  // are ready AND a real full-mode block has calibrated the ETA so every remaining block finishes
  // ahead of playback with the 3s safety margin. Without mode tags (fixtures/legacy), keep the
  // 30% / 2-3 units threshold.
  const minUnitsRequired = pace.hasModeTags
    ? lessonReady && totalBlocks < MIN_UNITS_FLOOR
      ? totalBlocks
      : MIN_UNITS_FLOOR
    : computeMinUnitsToUnlock(totalBlocks, lessonReady);

  const avgBlockBuildSeconds =
    pace.avgBlockBuildMs !== null
      ? Math.max(0.1, Math.round(pace.avgBlockBuildMs / 100) / 10)
      : null;

  if (failed) {
    return {
      readyBlocks,
      totalBlocks,
      remainingBlocks,
      minUnitsRequired,
      avgBlockBuildMs: pace.avgBlockBuildMs,
      avgBlockBuildSeconds,
      effectiveBlockBuildMs: pace.effectiveBlockBuildMs,
      earliestPlayAtMs: nowMs,
      etaToPlayMs: 0,
      etaToPlaySeconds: 0,
      etaNextBlockMs: 0,
      etaNextBlockSeconds: 0,
      etaAllReadyMs: 0,
      etaAllReadySeconds: 0,
      meetsUnitThreshold: false,
      willPlayWithoutInterruption: false,
      canPlay: false,
      canPlayNowAnyway: false,
      usingInitialPrior: false,
    };
  }

  if (lessonReady || remainingBlocks === 0 || (noActiveJob && readyBlocks > 0)) {
    const playable = readyBlocks > 0;
    return {
      readyBlocks,
      totalBlocks,
      remainingBlocks: lessonReady ? 0 : remainingBlocks,
      minUnitsRequired,
      avgBlockBuildMs: pace.avgBlockBuildMs,
      avgBlockBuildSeconds,
      effectiveBlockBuildMs: pace.effectiveBlockBuildMs,
      earliestPlayAtMs: nowMs,
      etaToPlayMs: 0,
      etaToPlaySeconds: 0,
      etaNextBlockMs: 0,
      etaNextBlockSeconds: 0,
      etaAllReadyMs: 0,
      etaAllReadySeconds: 0,
      meetsUnitThreshold: playable,
      willPlayWithoutInterruption: playable,
      canPlay: playable,
      canPlayNowAnyway: false,
      usingInitialPrior: false,
    };
  }

  // Determine how much work has already elapsed on the next in-flight block
  const readyTimestamps = normalizedBlocks
    .filter(
      (b): b is BlockTimingInput & { readyAtMs: number } =>
        b.status === "ready" &&
        isFiniteTime(b.readyAtMs) &&
        (!pace.hasModeTags || b.mode === "full")
    )
    .map((b) => b.readyAtMs);
  const lastReadyMs =
    readyTimestamps.length > 0 ? Math.max(...readyTimestamps) : null;
  const buildingFullStarts = pace.hasModeTags
    ? normalizedBlocks
        .filter(
          (b) =>
            b.status === "building" &&
            b.mode === "full" &&
            isFiniteTime(b.startedAtMs)
        )
        .map((b) => b.startedAtMs as number)
    : [];
  const buildRefMs =
    lastReadyMs ??
    (buildingFullStarts.length > 0
      ? Math.min(...buildingFullStarts)
      : isFiniteTime(input.blocksStartedAtMs)
        ? input.blocksStartedAtMs
        : isFiniteTime(input.buildStartedAtMs)
          ? input.buildStartedAtMs
          : null);

  const inProgressCreditMs =
    buildRefMs !== null && nowMs > buildRefMs
      ? Math.min(pace.effectiveBlockBuildMs * 0.85, nowMs - buildRefMs)
      : 0;

  const predictUnreadyFinishOffsetMs = (unreadyOrderOneBased: number): number => {
    const raw =
      unreadyOrderOneBased * pace.effectiveBlockBuildMs - inProgressCreditMs;
    const minFloor = unreadyOrderOneBased === 1 ? 1000 : 1000 + (unreadyOrderOneBased - 1) * 250;
    return Math.max(minFloor, Math.round(raw));
  };

  const etaNextBlockMs = predictUnreadyFinishOffsetMs(1);
  const etaAllReadyMs = predictUnreadyFinishOffsetMs(remainingBlocks);

  const fromIdx = Math.max(
    0,
    Math.min(totalBlocks - 1, Math.round(input.fromBlockIndex ?? 0))
  );

  // Count contiguous playable blocks from `fromIdx` (prevents unlocking on blocks [0, 2] while block 1 is still building).
  let contiguousPlayable = 0;
  for (let idx = fromIdx; idx < totalBlocks; idx++) {
    if (normalizedBlocks[idx]!.status === "ready") {
      contiguousPlayable += 1;
    } else {
      break;
    }
  }

  // Compare each later unready block's predicted completion (+ safety margin)
  // against the cumulative playback duration of all blocks preceding it.
  let cumulativePlaybackMs = 0;
  let unreadyRank = 0;
  let maxBufferDeficitMs = 0;

  for (let idx = 0; idx < totalBlocks; idx++) {
    const blk = normalizedBlocks[idx]!;
    const isUnready = blk.status !== "ready";
    if (isUnready) {
      unreadyRank += 1;
    }

    if (idx >= fromIdx && isUnready) {
      const finishOffsetMs = predictUnreadyFinishOffsetMs(unreadyRank);
      const requiredAtMs = finishOffsetMs + safetyMarginMs;
      const deficitMs = requiredAtMs - cumulativePlaybackMs;
      if (deficitMs > maxBufferDeficitMs) {
        maxBufferDeficitMs = deficitMs;
      }
    }

    if (idx >= fromIdx) {
      const segDur =
        isFiniteTime(blk.durationMs) && blk.durationMs > 0
          ? blk.durationMs
          : defaultDurationMs;
      cumulativePlaybackMs += segDur / playbackSpeed;
    }
  }

  const requiredContiguousFloor = Math.min(MIN_UNITS_FLOOR, totalBlocks - fromIdx);
  const meetsUnitThreshold =
    readyBlocks >= minUnitsRequired &&
    contiguousPlayable >= requiredContiguousFloor;
  // When mode tags are present (#167), NEVER unlock from fast-lane measurements alone — require
  // at least 1 measured `full`-mode block (Block 2). For untagged legacy/fixture snapshots, keep
  // the >= 2 timestamped sample rule (or timestamp-less snapshot fallback).
  const hasSufficientMeasurement = pace.hasModeTags
    ? pace.fullSampleCount >= 1
    : pace.sampleCount >= MIN_UNITS_FLOOR ||
      (pace.sampleCount === 0 && readyBlocks >= minUnitsRequired);

  const missingForUnitGate = Math.max(
    0,
    minUnitsRequired - readyBlocks,
    requiredContiguousFloor - contiguousPlayable
  );
  const unitGateWaitMs =
    missingForUnitGate > 0 ? predictUnreadyFinishOffsetMs(missingForUnitGate) : 0;

  const willPlayWithoutInterruption =
    hasSufficientMeasurement && maxBufferDeficitMs <= 0;

  const canPlay = meetsUnitThreshold && willPlayWithoutInterruption;

  const hasMeasuredTiming = pace.avgBlockBuildMs !== null;
  const usingInitialPrior = !canPlay && !hasMeasuredTiming;

  let rawEtaToPlayMs = canPlay
    ? 0
    : Math.max(
        unitGateWaitMs,
        Math.round(maxBufferDeficitMs),
        !hasSufficientMeasurement ? etaNextBlockMs : 0
      );

  if (usingInitialPrior) {
    const priorElapsedMs =
      isFiniteTime(input.buildStartedAtMs) && nowMs > input.buildStartedAtMs
        ? nowMs - input.buildStartedAtMs
        : 0;
    const priorRemainingMs =
      priorElapsedMs > 0
        ? Math.max(5_000, INITIAL_PLAYABLE_PRIOR_MS - priorElapsedMs)
        : INITIAL_PLAYABLE_PRIOR_MS;
    rawEtaToPlayMs = Math.max(rawEtaToPlayMs, priorRemainingMs);
  } else if (!canPlay) {
    rawEtaToPlayMs = Math.max(1_000, rawEtaToPlayMs);
  }

  return {
    readyBlocks,
    totalBlocks,
    remainingBlocks,
    minUnitsRequired,
    avgBlockBuildMs: pace.avgBlockBuildMs,
    avgBlockBuildSeconds,
    effectiveBlockBuildMs: pace.effectiveBlockBuildMs,
    earliestPlayAtMs: nowMs + rawEtaToPlayMs,
    etaToPlayMs: rawEtaToPlayMs,
    etaToPlaySeconds: canPlay
      ? 0
      : Math.max(1, Math.ceil(rawEtaToPlayMs / 1000)),
    etaNextBlockMs,
    etaNextBlockSeconds: Math.max(1, Math.ceil(etaNextBlockMs / 1000)),
    etaAllReadyMs,
    etaAllReadySeconds: Math.max(1, Math.ceil(etaAllReadyMs / 1000)),
    meetsUnitThreshold,
    willPlayWithoutInterruption,
    canPlay,
    canPlayNowAnyway: !canPlay && readyBlocks >= 1,
    usingInitialPrior,
  };
}

export function formatAvgBlockSeconds(avgMs: number | null): string | null {
  if (avgMs === null || !Number.isFinite(avgMs) || avgMs <= 0) {
    return null;
  }
  const sec = avgMs / 1000;
  const formatted = sec >= 10 ? `${Math.round(sec)}s` : `${sec.toFixed(1)}s`;
  return `~${formatted} / block`;
}

export function formatEtaSeconds(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return "~1s";
  }
  const rounded = Math.max(1, Math.round(seconds));
  if (rounded >= 55 && rounded <= 65) {
    return "about 1 minute";
  }
  return `~${rounded}s`;
}

/**
 * Fetches authoritative per-block build timings (`GET /v1/lessons/{id}/build`).
 * Returns `null` cleanly in fixture mode, on demo IDs without build state, or if
 * a unit test mocked only `/v1/lessons/{id}`.
 */
export async function fetchLessonBuildTiming(
  lessonId: string
): Promise<ServerLessonBuildTiming | null> {
  if (isFixtureMode()) return null;
  const trimmed = (lessonId || "").trim();
  if (!SAFE_LESSON_ID_RE.test(trimmed)) return null;
  const baseUrl = getApiBaseUrl();
  if (!baseUrl) return null;

  try {
    const token = await getAccessToken();
    const headers: Record<string, string> = { Accept: "application/json" };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetch(
      `${baseUrl}/v1/lessons/${encodeURIComponent(trimmed)}/build`,
      { method: "GET", headers }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    if (
      !data ||
      typeof data !== "object" ||
      typeof (data as Record<string, unknown>).lesson_id !== "string"
    ) {
      return null;
    }
    return data as ServerLessonBuildTiming;
  } catch {
    return null;
  }
}
