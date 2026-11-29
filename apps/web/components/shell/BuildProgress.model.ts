/**
 * Pure state machine, ETA integration, & message parsers for the Lesson Build Progress view (#77, #136).
 *
 * Tracks the ordered build stages shown inside StartGate before playback:
 *   1. Researching                      — Tavily source titles as they arrive
 *   2. Checking your content            — Uploaded files & chapter plan titles
 *   3. The agent is building your units — One block tile per unit + Plate 01 preview
 *
 * Unlocks `canPlay` ("You're ready to go") only when at least 30% of the units
 * (or the first 2–3 units, never before 2) are ready AND `lib/build-eta.ts`
 * predicts that every remaining unit will finish before playback reaches it.
 */

import {
  computeBuildEta,
  computeMinUnitsToUnlock,
  DEFAULT_BLOCK_PLAYBACK_MS,
  formatEtaSeconds,
  MIN_UNITS_FLOOR,
  type BlockTimingInput,
  type ServerLessonBuildTiming,
} from "@/lib/build-eta";
import { isSafeSvgUrl } from "@/lib/svg-sanitize";
import type { LessonResponse, RealtimeEvent } from "@/lib/types";

export const MIN_BLOCKS_TO_PLAY = MIN_UNITS_FLOOR;

export type BuildStep =
  | "researching"
  | "scripting"
  | "building"
  | "ready"
  | "failed";

export type BuildStepStatus = "pending" | "active" | "done";

export interface BuildProgressState {
  step: BuildStep;
  title: string | null;
  /** Researched Tavily source titles (capped at 4 unique titles). */
  sources: string[];
  /** Chapter titles from storyboard / lesson-planner / scene.ready. */
  chapters: string[];
  totalChapters: number | null;
  /** Authoritative planned total blocks once reported by server or events. */
  plannedTotalBlocks: number | null;
  /** Distinct main segment indices that are ready. */
  readyBlockIndices: number[];
  /** Distinct main segment indices currently building. */
  buildingBlockIndices: number[];
  /** Count of ready main blocks (also tracks parsed counts if events raced). */
  readyBlocks: number;
  /** Expected total main blocks for the lesson. */
  totalBlocks: number;
  /** Count of remaining blocks labeled "not finished" when a build stopped early. */
  unfinishedBlocks: number;
  /** True when the lesson's build job is no longer running (reopened / interrupted). */
  noActiveJob: boolean;
  /** Safe browser-loadable URL for the first F13 vector drawing. */
  firstDrawingUrl: string | null;
  /** Caption/title for the first F13 drawing. */
  firstDrawingTitle: string | null;
  /** Overall build percentage (0–100). */
  pct: number;
  /** Calm human-readable status message. */
  statusMessage: string;
  /** True once `lesson.ready` (or `lesson.status === "ready"` / all segments ready). */
  lessonReady: boolean;
  /** True once ▶ Play should unlock ("You're ready to go"). */
  canPlay: boolean;
  /** True when `"Play now anyway"` secondary action is available (`>= 1` ready unit). */
  canPlayNowAnyway: boolean;
  /** Minimum ready units required before unlocking (`>= 2`, `3` when `totalBlocks >= 7`). */
  minUnitsRequired: number;
  /** Timestamp (ms) when the lesson build started. */
  buildStartedAtMs: number | null;
  /** Timestamp (ms) when unit generation (`segment.building`) started. */
  blocksStartedAtMs: number | null;
  /** Latest reference timestamp (ms) observed on the build clock. */
  lastUpdatedAtMs: number;
  /** Per-unit timing map (`idx -> BlockTimingInput`) feeding `lib/build-eta.ts`. */
  blockTimings: Record<number, BlockTimingInput>;
  /** Measured ms per block from real `ready_at` timestamps (`null` before unit 1 finishes). */
  avgBlockBuildMs: number | null;
  /** Measured seconds per block (1 decimal), or `null` before unit 1 finishes. */
  avgBlockBuildSeconds: number | null;
  /** Remaining whole seconds until `▶ Play` unlocks (`0` once `canPlay` is true). */
  etaToPlaySeconds: number;
  /** Remaining whole seconds until the next unbuilt unit finishes (`0` when all ready). */
  etaNextBlockSeconds: number;
  /** Remaining whole seconds until all planned units finish (`0` when all ready). */
  etaAllReadySeconds: number;
  /** True when uploaded files are being checked in Step 2. */
  hasUploads: boolean;
  /** Set when `job.failed` arrives, `lesson.status === "failed"`, or 0 blocks exist with no job. */
  errorMessage: string | null;
}

export interface HydrateBuildProgressOptions {
  simulateProgressive?: boolean;
  /** Set true when polling/server confirms no build job is actively running for this lesson. */
  noActiveJob?: boolean;
  /** Optional reference clock timestamp (ms) when hydrating live polls. */
  nowMs?: number;
  /** Optional active playback speed multiplier (default 1). */
  playbackSpeed?: number;
  /** Optional authoritative timing payload from `GET /v1/lessons/{id}/build`. */
  serverTiming?: ServerLessonBuildTiming | null;
}

export interface ApplyBuildEventOptions {
  nowMs?: number;
  playbackSpeed?: number;
}

export const FAILED_LESSON_RETRY_MESSAGE =
  "We hit a snag building this lesson. Create a new lesson to try again.";
export const INTERRUPTED_EMPTY_RETRY_MESSAGE =
  "This lesson build stopped before any blocks finished. Create a new lesson to try again.";

const STEP_RANK: Record<BuildStep, number> = {
  researching: 0,
  scripting: 1,
  building: 2,
  ready: 3,
  failed: 4,
};

function cleanItemText(raw: string): string {
  return raw
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function mergeUniqueStrings(
  existing: string[],
  incoming: string[],
  maxItems: number
): string[] {
  const seen = new Set(existing.map((s) => s.toLowerCase()));
  const next = [...existing];
  for (const raw of incoming) {
    const cleaned = cleanItemText(raw);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(cleaned);
    if (next.length >= maxItems) break;
  }
  return next;
}

function splitDelimitedItems(rawList: string): string[] {
  return rawList
    .split(/\s*[·|]\s*/)
    .map((item) => cleanItemText(item))
    .filter((item) => item.length > 0);
}

/**
 * Extracts source titles from a `job.progress` message such as:
 *   "Found 3 sources: Title A · Title B · Title C"
 */
export function parseSourceTitlesFromMessage(message: string): string[] {
  const match = message.match(
    /(?:found\s+\d+\s+sources?|sources?)\s*:\s*(.+)$/i
  );
  if (!match?.[1]) return [];
  return splitDelimitedItems(match[1]).slice(0, 4);
}

/**
 * Extracts chapter titles (and optional chapter/block totals) from messages such as:
 *   "Scripting chapters (3/6): Human circulatory system · The human heart · ..."
 *   "Planned 6 chapters (7 blocks): Human circulatory system · ..."
 */
export function parseChapterTitlesFromMessage(message: string): {
  titles: string[];
  totalChapters?: number;
  totalBlocks?: number;
} {
  const colonIdx = message.indexOf(":");
  if (colonIdx === -1) return { titles: [] };

  const prefix = message.slice(0, colonIdx);
  const tail = message.slice(colonIdx + 1).trim();
  if (!tail) return { titles: [] };

  if (!/(?:chapter|chapters|scene|scenes|scripting|planned|outline)/i.test(prefix)) {
    return { titles: [] };
  }

  if (/story\s+outline\s+ready/i.test(prefix)) {
    return { titles: [] };
  }

  let totalChapters: number | undefined;
  let totalBlocks: number | undefined;

  const fracMatch = prefix.match(/\(\s*\d+\s*\/\s*(\d+)\s*\)/);
  if (fracMatch?.[1]) {
    totalChapters = Number.parseInt(fracMatch[1], 10);
  } else {
    const chapCountMatch = prefix.match(/(\d+)\s+(?:chapters?|scenes?)/i);
    if (chapCountMatch?.[1]) {
      totalChapters = Number.parseInt(chapCountMatch[1], 10);
    }
  }

  const blocksMatch = prefix.match(/(\d+)\s+blocks?/i);
  if (blocksMatch?.[1]) {
    totalBlocks = Number.parseInt(blocksMatch[1], 10);
  }

  return {
    titles: splitDelimitedItems(tail).slice(0, 10),
    totalChapters,
    totalBlocks,
  };
}

/**
 * Extracts ready/total block counts from messages such as:
 *   "Building video (1/7 blocks ready · 7.5 s buffered)…"
 *   "5 of 7 blocks ready…"
 */
export function parseBlockCountsFromMessage(
  message: string
): { ready: number; total: number } | null {
  const match = message.match(/(\d+)\s*(?:\/|\bof\b)\s*(\d+)\s*blocks?/i);
  if (!match?.[1] || !match[2]) return null;
  const ready = Number.parseInt(match[1], 10);
  const total = Number.parseInt(match[2], 10);
  if (!Number.isFinite(ready) || !Number.isFinite(total) || total <= 0) {
    return null;
  }
  return { ready: Math.max(0, ready), total };
}

function advanceStep(current: BuildStep, candidate: BuildStep): BuildStep {
  if (current === "failed") return current;
  return STEP_RANK[candidate] > STEP_RANK[current] ? candidate : current;
}

function applyEtaSnapshot(
  base: BuildProgressState,
  nowMs: number,
  playbackSpeed = 1
): BuildProgressState {
  const isFailed = base.step === "failed";
  const blocksList: BlockTimingInput[] = [];
  const total = Math.max(1, base.totalBlocks, base.readyBlocks);

  for (let idx = 0; idx < total; idx++) {
    const existing = base.blockTimings[idx];
    const isReady =
      base.readyBlockIndices.includes(idx) ||
      existing?.status === "ready" ||
      (base.readyBlockIndices.length === 0 && idx < base.readyBlocks);
    const isBuilding =
      !isReady &&
      (base.buildingBlockIndices.includes(idx) ||
        existing?.status === "building");

    blocksList.push({
      idx,
      status: isReady ? "ready" : isBuilding ? "building" : "queued",
      mode: existing?.mode ?? null,
      buildMs: existing?.buildMs ?? null,
      durationMs: existing?.durationMs ?? DEFAULT_BLOCK_PLAYBACK_MS,
      startedAtMs: existing?.startedAtMs ?? null,
      readyAtMs: existing?.readyAtMs ?? null,
    });
  }

  const eta = computeBuildEta({
    blocks: blocksList,
    totalBlocks: total,
    buildStartedAtMs: base.buildStartedAtMs,
    blocksStartedAtMs: base.blocksStartedAtMs,
    nowMs,
    lessonReady: base.lessonReady,
    noActiveJob: base.noActiveJob,
    failed: isFailed,
    playbackSpeed,
  });

  // Never re-lock Play once unlocked on an active build unless the build failed
  const canPlay = !isFailed && (base.canPlay || eta.canPlay);
  let nextStep = base.step;
  if (isFailed) {
    nextStep = "failed";
  } else if (canPlay) {
    nextStep = "ready";
  }

  const partialWithoutJob =
    !isFailed && !base.lessonReady && base.noActiveJob && eta.readyBlocks > 0;

  let statusMessage = base.statusMessage;
  if (!isFailed) {
    if (canPlay) {
      statusMessage = base.lessonReady
        ? "You're ready to go."
        : partialWithoutJob
          ? `${eta.readyBlocks} of ${total} blocks ready (${base.unfinishedBlocks} not finished) — ready to play.`
          : "You're ready to go — remaining units finish while you watch.";
    } else if (
      nextStep === "building" ||
      eta.readyBlocks > 0 ||
      base.buildingBlockIndices.length > 0
    ) {
      statusMessage = `Ready to play in ${formatEtaSeconds(eta.etaToPlaySeconds)} (${eta.readyBlocks}/${total} units ready)`;
    }
  }

  return {
    ...base,
    step: nextStep,
    readyBlocks: Math.max(base.readyBlocks, eta.readyBlocks),
    totalBlocks: total,
    canPlay,
    canPlayNowAnyway: !isFailed && !canPlay && Math.max(base.readyBlocks, eta.readyBlocks) >= 1,
    minUnitsRequired: eta.minUnitsRequired,
    lastUpdatedAtMs: nowMs,
    avgBlockBuildMs: eta.avgBlockBuildMs,
    avgBlockBuildSeconds: eta.avgBlockBuildSeconds,
    etaToPlaySeconds: canPlay ? 0 : eta.etaToPlaySeconds,
    etaNextBlockSeconds: eta.etaNextBlockSeconds,
    etaAllReadySeconds: eta.etaAllReadySeconds,
    statusMessage,
  };
}

export function recomputeBuildProgressEta(
  state: BuildProgressState,
  nowMs: number,
  playbackSpeed = 1
): BuildProgressState {
  if (state.lessonReady || state.noActiveJob || state.step === "failed") {
    return state;
  }
  return applyEtaSnapshot(state, nowMs, playbackSpeed);
}

export function createInitialBuildProgressState(options?: {
  title?: string | null;
  chapterCount?: number | null;
  alreadyReady?: boolean;
  nowMs?: number;
}): BuildProgressState {
  const alreadyReady = options?.alreadyReady ?? false;
  const chapterCount =
    typeof options?.chapterCount === "number" && options.chapterCount > 0
      ? options.chapterCount
      : null;
  const nowMs =
    typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : 0;

  const totalBlocks = Math.max(1, chapterCount ?? 6);
  const readyBlocks = alreadyReady
    ? Math.max(MIN_BLOCKS_TO_PLAY, chapterCount ?? 2)
    : 0;
  const minUnitsRequired = computeMinUnitsToUnlock(totalBlocks, alreadyReady);

  const initial: BuildProgressState = {
    step: alreadyReady ? "ready" : "researching",
    title: options?.title ?? null,
    sources: [],
    chapters: [],
    totalChapters: chapterCount,
    plannedTotalBlocks: alreadyReady ? totalBlocks : null,
    readyBlockIndices: alreadyReady
      ? Array.from({ length: readyBlocks }, (_, i) => i)
      : [],
    buildingBlockIndices: [],
    readyBlocks,
    totalBlocks,
    unfinishedBlocks: 0,
    noActiveJob: false,
    firstDrawingUrl: null,
    firstDrawingTitle: null,
    pct: alreadyReady ? 100 : 2,
    statusMessage: alreadyReady
      ? "You're ready to go."
      : "Gathering grounded sources…",
    lessonReady: alreadyReady,
    canPlay: alreadyReady,
    canPlayNowAnyway: false,
    minUnitsRequired,
    buildStartedAtMs: alreadyReady ? null : nowMs,
    blocksStartedAtMs: null,
    lastUpdatedAtMs: nowMs,
    blockTimings: {},
    avgBlockBuildMs: null,
    avgBlockBuildSeconds: null,
    etaToPlaySeconds: 0,
    etaNextBlockSeconds: 0,
    etaAllReadySeconds: 0,
    hasUploads: false,
    errorMessage: null,
  };

  return alreadyReady ? initial : applyEtaSnapshot(initial, nowMs);
}

function isPlaceholderTitle(title: string | null | undefined): boolean {
  if (!title) return true;
  const trimmed = title.trim();
  return !trimmed || trimmed === "Interactive Lesson";
}

function resolveLessonTitle(
  current: string | null,
  incoming: string | null | undefined
): string | null {
  const cleanedIncoming = incoming ? cleanItemText(incoming) : "";
  if (cleanedIncoming && !isPlaceholderTitle(cleanedIncoming)) {
    return cleanedIncoming;
  }
  return current;
}

function detectExplicitNoActiveJob(
  lesson: LessonResponse,
  options?: HydrateBuildProgressOptions
): boolean {
  if (options?.noActiveJob === true) return true;
  if (
    options?.serverTiming &&
    options.serverTiming.job_active === false &&
    options.serverTiming.status !== "ready"
  ) {
    return true;
  }
  const raw = lesson as unknown as Record<string, unknown>;
  if (
    raw.build_job_active === false ||
    raw.has_active_job === false ||
    raw.job_active === false
  ) {
    return true;
  }
  const jobStatus =
    typeof raw.job_status === "string" ? raw.job_status.trim().toLowerCase() : "";
  if (
    jobStatus === "missing" ||
    jobStatus === "none" ||
    jobStatus === "not_found" ||
    jobStatus === "interrupted" ||
    jobStatus === "stale"
  ) {
    return true;
  }
  const rawStatus =
    typeof lesson.status === "string" ? lesson.status.trim().toLowerCase() : "";
  if (
    rawStatus === "interrupted" ||
    rawStatus === "partial" ||
    rawStatus === "incomplete"
  ) {
    return true;
  }
  return false;
}

export function buildLessonProgressFingerprint(lesson: LessonResponse): string {
  const segSummary = (lesson.segments ?? [])
    .map((s) => `${s.idx}:${s.status}`)
    .join(",");
  return [
    lesson.status,
    lesson.sources?.length ?? 0,
    lesson.scenes?.length ?? 0,
    segSummary,
  ].join("|");
}

export function markBuildProgressNoActiveJob(
  state: BuildProgressState,
  fallbackErrorMessage?: string
): BuildProgressState {
  if (state.lessonReady) {
    return state;
  }
  if (state.readyBlocks > 0) {
    const totalBlocks = Math.max(state.totalBlocks, state.readyBlocks, 1);
    const unfinishedBlocks = Math.max(0, totalBlocks - state.readyBlocks);
    const allDone = unfinishedBlocks === 0;
    return {
      ...state,
      step: "ready",
      buildingBlockIndices: [],
      totalBlocks,
      unfinishedBlocks,
      noActiveJob: true,
      lessonReady: allDone,
      canPlay: true,
      canPlayNowAnyway: false,
      etaToPlaySeconds: 0,
      etaNextBlockSeconds: 0,
      etaAllReadySeconds: 0,
      pct: allDone
        ? 100
        : Math.max(
            state.pct,
            Math.round((state.readyBlocks / Math.max(1, totalBlocks)) * 100)
          ),
      statusMessage: allDone
        ? "You're ready to go."
        : `${state.readyBlocks} of ${totalBlocks} blocks ready (${unfinishedBlocks} not finished) — ready to play.`,
      errorMessage: null,
    };
  }
  const errMsg =
    fallbackErrorMessage ||
    state.errorMessage ||
    INTERRUPTED_EMPTY_RETRY_MESSAGE;
  return {
    ...state,
    step: "failed",
    buildingBlockIndices: [],
    noActiveJob: true,
    canPlay: false,
    canPlayNowAnyway: false,
    etaToPlaySeconds: 0,
    statusMessage: errMsg,
    errorMessage: errMsg,
  };
}

export function hydrateBuildProgressFromLesson(
  state: BuildProgressState,
  lesson: LessonResponse,
  options?: HydrateBuildProgressOptions
): BuildProgressState {
  const simulate = options?.simulateProgressive ?? false;
  const serverTiming = options?.serverTiming ?? null;
  const playbackSpeed = options?.playbackSpeed ?? 1;
  const hasExplicitNow =
    typeof options?.nowMs === "number" && Number.isFinite(options.nowMs);
  const nowMs = hasExplicitNow ? options!.nowMs! : state.lastUpdatedAtMs;

  if (simulate) {
    const nextTotal =
      state.totalBlocks > 0
        ? state.totalBlocks
        : Math.max(1, lesson.segments.length || lesson.scenes.length || 6);
    const nextBase: BuildProgressState = {
      ...state,
      title: resolveLessonTitle(state.title, lesson.title),
      totalChapters: state.totalChapters ?? (lesson.scenes.length || null),
      totalBlocks: nextTotal,
    };
    return applyEtaSnapshot(nextBase, nowMs, playbackSpeed);
  }

  const incomingSources = [
    ...(lesson.sources ?? []).map((s) => s.title),
    ...(serverTiming?.sources ?? []),
  ];
  const nextSources = mergeUniqueStrings(state.sources, incomingSources, 4);

  const sortedScenes = [...(lesson.scenes ?? [])].sort((a, b) => a.idx - b.idx);
  const sceneTitles = sortedScenes
    .map((sc) => cleanItemText(sc.title))
    .filter(Boolean);
  const plannedTitles = (serverTiming?.planned_chapters ?? [])
    .map((t) => cleanItemText(t))
    .filter(Boolean);
  const bestIncomingChapters =
    sceneTitles.length >= plannedTitles.length ? sceneTitles : plannedTitles;
  const nextChapters =
    bestIncomingChapters.length > state.chapters.length
      ? bestIncomingChapters
      : mergeUniqueStrings(state.chapters, bestIncomingChapters, 10);

  const lessonSegs = lesson.segments ?? [];
  const readySegs = lessonSegs.filter((seg) => seg.status === "ready");
  const buildingSegs = lessonSegs.filter((seg) => seg.status === "building");
  const hasExplicitNonReadySegs = lessonSegs.some(
    (seg) => seg.status !== "ready"
  );

  const nextBlockTimings: Record<number, BlockTimingInput> = {
    ...state.blockTimings,
  };

  let buildStartedAtMs = state.buildStartedAtMs;
  let blocksStartedAtMs = state.blocksStartedAtMs;
  if (
    typeof serverTiming?.started_at === "number" &&
    Number.isFinite(serverTiming.started_at)
  ) {
    buildStartedAtMs = serverTiming.started_at;
  }
  if (
    typeof serverTiming?.blocks_started_at === "number" &&
    Number.isFinite(serverTiming.blocks_started_at)
  ) {
    blocksStartedAtMs = serverTiming.blocks_started_at;
  }

  if (serverTiming?.blocks) {
    for (const sb of serverTiming.blocks) {
      if (typeof sb.idx !== "number" || sb.idx < 0) continue;
      const prev = nextBlockTimings[sb.idx];
      nextBlockTimings[sb.idx] = {
        idx: sb.idx,
        status: sb.status,
        mode:
          sb.mode === "fast" || sb.mode === "full"
            ? sb.mode
            : (prev?.mode ?? null),
        buildMs:
          typeof sb.build_ms === "number" && Number.isFinite(sb.build_ms)
            ? sb.build_ms
            : (prev?.buildMs ?? null),
        durationMs:
          sb.duration_ms ?? prev?.durationMs ?? DEFAULT_BLOCK_PLAYBACK_MS,
        startedAtMs: sb.started_at ?? prev?.startedAtMs ?? null,
        readyAtMs: sb.ready_at ?? prev?.readyAtMs ?? null,
      };
    }
  }

  const readyIndexSet = new Set(state.readyBlockIndices);
  for (const seg of readySegs) {
    readyIndexSet.add(seg.idx);
    const prev = nextBlockTimings[seg.idx];
    nextBlockTimings[seg.idx] = {
      idx: seg.idx,
      status: "ready",
      mode: prev?.mode ?? null,
      buildMs: prev?.buildMs ?? null,
      durationMs: seg.duration_ms || prev?.durationMs || DEFAULT_BLOCK_PLAYBACK_MS,
      startedAtMs: prev?.startedAtMs ?? null,
      readyAtMs: prev?.readyAtMs ?? null,
    };
  }
  for (const b of Object.values(nextBlockTimings)) {
    if (b.status === "ready") {
      readyIndexSet.add(b.idx);
    }
  }

  const readyBlockIndices = Array.from(readyIndexSet).sort((a, b) => a - b);
  const readyBlocks = Math.max(state.readyBlocks, readyBlockIndices.length);

  const noActiveJob =
    state.noActiveJob || detectExplicitNoActiveJob(lesson, options);

  const buildingIndexSet = new Set(
    noActiveJob
      ? []
      : state.buildingBlockIndices.filter((idx) => !readyIndexSet.has(idx))
  );
  if (!noActiveJob) {
    for (const seg of buildingSegs) {
      if (!readyIndexSet.has(seg.idx)) {
        buildingIndexSet.add(seg.idx);
      }
    }
    if (serverTiming?.blocks) {
      for (const sb of serverTiming.blocks) {
        if (sb.status === "building" && !readyIndexSet.has(sb.idx)) {
          buildingIndexSet.add(sb.idx);
        }
      }
    }
  }
  const buildingBlockIndices = Array.from(buildingIndexSet).sort(
    (a, b) => a - b
  );
  if (
    blocksStartedAtMs === null &&
    hasExplicitNow &&
    buildingBlockIndices.length > 0
  ) {
    blocksStartedAtMs = nowMs;
  }

  const explicitFailed =
    lesson.status === "failed" || serverTiming?.status === "failed";
  const explicitReady =
    lesson.status === "ready" || serverTiming?.status === "ready";

  const serverPlannedTotal =
    typeof serverTiming?.planned_total === "number" &&
    serverTiming.planned_total > 0
      ? serverTiming.planned_total
      : null;

  const expectedChapterFloor = Math.max(
    serverPlannedTotal ?? 0,
    state.plannedTotalBlocks ?? 0,
    sortedScenes.length,
    state.totalChapters ?? 0,
    state.totalBlocks,
    1
  );
  const readySceneSet = new Set(readySegs.map((s) => s.scene));
  const allScenesCovered =
    sortedScenes.length === 0 ||
    sortedScenes.every((sc) => readySceneSet.has(sc.idx));
  const allSegmentsReady =
    !explicitFailed &&
    lessonSegs.length > 0 &&
    !hasExplicitNonReadySegs &&
    allScenesCovered &&
    readyBlocks >= expectedChapterFloor;

  const lessonReady = state.lessonReady || explicitReady || allSegmentsReady;

  let plannedTotalBlocks = serverPlannedTotal ?? state.plannedTotalBlocks;
  if (lessonReady) {
    plannedTotalBlocks = Math.max(
      plannedTotalBlocks ?? 0,
      readyBlocks,
      lessonSegs.length,
      sortedScenes.length,
      1
    );
  } else if (hasExplicitNonReadySegs) {
    plannedTotalBlocks = Math.max(
      plannedTotalBlocks ?? 0,
      lessonSegs.length,
      sortedScenes.length,
      1
    );
  }

  const totalBlocks = lessonReady
    ? Math.max(
        plannedTotalBlocks ?? 0,
        readyBlocks,
        lessonSegs.length,
        sortedScenes.length,
        1
      )
    : Math.max(
        plannedTotalBlocks ?? 0,
        state.totalBlocks,
        lessonSegs.length,
        sortedScenes.length,
        nextChapters.length,
        readyBlocks,
        1
      );

  let firstDrawingUrl = state.firstDrawingUrl;
  let firstDrawingTitle = state.firstDrawingTitle;
  if (!firstDrawingUrl) {
    const firstSegWithSvg =
      readySegs.find((s) => s.idx === 0 && s.svg && isSafeSvgUrl(s.svg)) ??
      readySegs.find((s) => s.svg && isSafeSvgUrl(s.svg));
    if (firstSegWithSvg?.svg) {
      firstDrawingUrl = firstSegWithSvg.svg;
      const matchedScene = sortedScenes.find(
        (sc) => sc.idx === firstSegWithSvg.scene
      );
      firstDrawingTitle = matchedScene?.title ?? firstDrawingTitle;
    } else {
      const firstSceneWithSvg = sortedScenes.find(
        (sc) => sc.svg_url && isSafeSvgUrl(sc.svg_url)
      );
      if (firstSceneWithSvg?.svg_url) {
        firstDrawingUrl = firstSceneWithSvg.svg_url;
        firstDrawingTitle = firstSceneWithSvg.title || firstDrawingTitle;
      }
    }
  }

  const partialWithoutJob =
    !explicitFailed && !lessonReady && noActiveJob && readyBlocks > 0;
  const emptyWithoutJob =
    !explicitFailed && !lessonReady && noActiveJob && readyBlocks === 0;
  const failed = explicitFailed || emptyWithoutJob;

  const unfinishedBlocks = partialWithoutJob
    ? Math.max(0, totalBlocks - readyBlocks)
    : 0;

  let nextStep = state.step;
  const serverStage = (serverTiming?.stage || "").toLowerCase();
  if (failed) {
    nextStep = "failed";
  } else if (readyBlocks > 0 || buildingBlockIndices.length > 0) {
    nextStep = advanceStep(nextStep, "building");
  } else if (
    nextChapters.length > 0 ||
    serverStage === "content_analyst" ||
    serverStage === "scripting" ||
    serverStage === "plan" ||
    serverStage === "storyboard"
  ) {
    nextStep = advanceStep(nextStep, "scripting");
  }

  const nextPct = lessonReady
    ? 100
    : Math.max(
        state.pct,
        typeof serverTiming?.pct === "number" ? serverTiming.pct : 0,
        Math.min(95, Math.round((readyBlocks / Math.max(1, totalBlocks)) * 100))
      );

  const retryErrorMsg = explicitFailed
    ? state.errorMessage || FAILED_LESSON_RETRY_MESSAGE
    : emptyWithoutJob
      ? state.errorMessage || INTERRUPTED_EMPTY_RETRY_MESSAGE
      : null;

  const hydratedBase: BuildProgressState = {
    ...state,
    step: nextStep,
    title: resolveLessonTitle(state.title, lesson.title),
    sources: nextSources,
    chapters: nextChapters,
    totalChapters:
      sortedScenes.length > 0
        ? lessonReady
          ? sortedScenes.length
          : Math.max(state.totalChapters ?? 0, sortedScenes.length)
        : nextChapters.length > 0
          ? Math.max(state.totalChapters ?? 0, nextChapters.length)
          : state.totalChapters,
    plannedTotalBlocks,
    readyBlockIndices,
    buildingBlockIndices,
    readyBlocks,
    totalBlocks,
    unfinishedBlocks,
    noActiveJob: noActiveJob && !lessonReady,
    firstDrawingUrl,
    firstDrawingTitle,
    pct: nextPct,
    lessonReady,
    canPlay: failed ? false : state.canPlay || partialWithoutJob || lessonReady,
    buildStartedAtMs,
    blocksStartedAtMs,
    blockTimings: nextBlockTimings,
    hasUploads: state.hasUploads || Boolean(serverTiming?.has_uploads),
    statusMessage: failed
      ? retryErrorMsg || FAILED_LESSON_RETRY_MESSAGE
      : serverTiming?.message || state.statusMessage,
    errorMessage: failed ? retryErrorMsg : null,
  };

  return applyEtaSnapshot(hydratedBase, nowMs, playbackSpeed);
}

/**
 * Pure reducer applying a single Realtime event to the BuildProgress state.
 */
export function applyBuildProgressEvent(
  state: BuildProgressState,
  event: RealtimeEvent,
  options?: ApplyBuildEventOptions
): BuildProgressState {
  const playbackSpeed = options?.playbackSpeed ?? 1;
  const eventClockMs =
    typeof event.at_ms === "number" && Number.isFinite(event.at_ms)
      ? event.at_ms
      : typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
        ? options.nowMs
        : state.lastUpdatedAtMs;

  // Keep buildStartedAtMs aligned with whichever clock (fixture at_ms vs epoch nowMs) drives events
  const alignedBuildStartMs =
    typeof event.at_ms === "number" &&
    state.buildStartedAtMs !== null &&
    state.buildStartedAtMs > 1_000_000_000_000
      ? 0
      : state.buildStartedAtMs;

  switch (event.type) {
    case "job.progress": {
      const stageLower = (event.stage || "").toLowerCase();
      if (
        stageLower.startsWith("explainer") ||
        (event.job_id && /^job-exp-/i.test(event.job_id))
      ) {
        return state;
      }

      const msg = cleanItemText(event.message || "");
      const nextPct = Math.max(
        state.pct,
        Math.min(100, Math.round(event.pct || 0))
      );

      let nextStep = state.step;
      let nextSources = state.sources;
      let nextChapters = state.chapters;
      let nextTotalChapters = state.totalChapters;
      let nextReadyBlocks = state.readyBlocks;
      let nextTotalBlocks = state.totalBlocks;
      let nextLessonReady = state.lessonReady;
      let nextHasUploads = state.hasUploads;

      const parsedSources = parseSourceTitlesFromMessage(msg);
      if (parsedSources.length > 0) {
        nextSources = mergeUniqueStrings(nextSources, parsedSources, 4);
      }

      const parsedChapters = parseChapterTitlesFromMessage(msg);
      if (parsedChapters.titles.length > 0) {
        nextChapters = mergeUniqueStrings(
          nextChapters,
          parsedChapters.titles,
          10
        );
      }
      if (
        parsedChapters.totalChapters &&
        parsedChapters.totalChapters > 0
      ) {
        nextTotalChapters = parsedChapters.totalChapters;
      }
      let nextPlannedTotalBlocks = state.plannedTotalBlocks;
      if (
        parsedChapters.totalBlocks &&
        parsedChapters.totalBlocks > 0
      ) {
        nextTotalBlocks = Math.max(nextTotalBlocks, parsedChapters.totalBlocks);
        nextPlannedTotalBlocks = Math.max(
          nextPlannedTotalBlocks ?? 0,
          parsedChapters.totalBlocks
        );
      }

      const parsedBlocks = parseBlockCountsFromMessage(msg);
      if (parsedBlocks) {
        nextReadyBlocks = Math.max(nextReadyBlocks, parsedBlocks.ready);
        nextTotalBlocks = Math.max(nextTotalBlocks, parsedBlocks.total);
        nextPlannedTotalBlocks = Math.max(
          nextPlannedTotalBlocks ?? 0,
          parsedBlocks.total
        );
      }

      if (
        stageLower === "starting" ||
        stageLower === "research" ||
        stageLower === "research_sources"
      ) {
        nextStep = advanceStep(nextStep, "researching");
      } else if (stageLower === "content_analyst") {
        nextHasUploads = true;
        nextStep = advanceStep(nextStep, "scripting");
      } else if (
        stageLower === "storyboard" ||
        stageLower === "scripting" ||
        stageLower === "plan"
      ) {
        nextStep = advanceStep(nextStep, "scripting");
      } else if (
        stageLower === "building_video" ||
        stageLower === "segments" ||
        stageLower === "playable"
      ) {
        nextStep = advanceStep(nextStep, "building");
      } else if (stageLower === "ready") {
        nextLessonReady = true;
      }

      return applyEtaSnapshot(
        {
          ...state,
          step: nextStep,
          sources: nextSources,
          chapters: nextChapters,
          totalChapters: nextTotalChapters,
          plannedTotalBlocks: nextPlannedTotalBlocks,
          readyBlocks: nextReadyBlocks,
          totalBlocks: nextTotalBlocks,
          unfinishedBlocks: 0,
          noActiveJob: false,
          pct: nextPct,
          statusMessage: msg || state.statusMessage,
          lessonReady: nextLessonReady,
          buildStartedAtMs: alignedBuildStartMs,
          hasUploads: nextHasUploads,
        },
        eventClockMs,
        playbackSpeed
      );
    }

    case "story.ready": {
      const nextTotalBlocks = Math.max(1, event.segments);
      const nextTotalChapters =
        typeof event.scenes === "number" && event.scenes > 0
          ? event.scenes
          : state.totalChapters;
      return applyEtaSnapshot(
        {
          ...state,
          step: advanceStep(state.step, "scripting"),
          title: resolveLessonTitle(state.title, event.title),
          plannedTotalBlocks: nextTotalBlocks,
          totalBlocks: nextTotalBlocks,
          unfinishedBlocks: 0,
          noActiveJob: false,
          totalChapters: nextTotalChapters,
          pct: Math.max(state.pct, 14),
          buildStartedAtMs: alignedBuildStartMs,
          statusMessage: event.title
            ? `Checking content & planning ${event.title}…`
            : state.statusMessage,
        },
        eventClockMs,
        playbackSpeed
      );
    }

    case "segment.building": {
      const buildingSet = new Set(state.buildingBlockIndices);
      if (!state.readyBlockIndices.includes(event.idx)) {
        buildingSet.add(event.idx);
      }
      const prevTiming = state.blockTimings[event.idx];
      const nextBlockTimings: Record<number, BlockTimingInput> = {
        ...state.blockTimings,
        [event.idx]: {
          idx: event.idx,
          status:
            prevTiming?.status === "ready" ? "ready" : "building",
          mode: prevTiming?.mode ?? null,
          buildMs: prevTiming?.buildMs ?? null,
          durationMs: prevTiming?.durationMs ?? DEFAULT_BLOCK_PLAYBACK_MS,
          startedAtMs: prevTiming?.startedAtMs ?? eventClockMs,
          readyAtMs: prevTiming?.readyAtMs ?? null,
        },
      };
      const nextBlocksStarted =
        state.blocksStartedAtMs !== null &&
        !(typeof event.at_ms === "number" && state.blocksStartedAtMs > 1_000_000_000_000)
          ? Math.min(state.blocksStartedAtMs, eventClockMs)
          : eventClockMs;

      return applyEtaSnapshot(
        {
          ...state,
          step: advanceStep(state.step, "building"),
          buildingBlockIndices: Array.from(buildingSet).sort((a, b) => a - b),
          totalBlocks: Math.max(state.totalBlocks, event.idx + 1),
          unfinishedBlocks: 0,
          noActiveJob: false,
          buildStartedAtMs: alignedBuildStartMs,
          blocksStartedAtMs: nextBlocksStarted,
          blockTimings: nextBlockTimings,
        },
        eventClockMs,
        playbackSpeed
      );
    }

    case "segment.ready": {
      const readySet = new Set(state.readyBlockIndices);
      readySet.add(event.idx);
      const readyBlockIndices = Array.from(readySet).sort((a, b) => a - b);
      const buildingBlockIndices = state.buildingBlockIndices.filter(
        (idx) => idx !== event.idx
      );
      const readyBlocks = Math.max(state.readyBlocks, readyBlockIndices.length);
      const totalBlocks = Math.max(state.totalBlocks, event.idx + 1);

      let firstDrawingUrl = state.firstDrawingUrl;
      const incomingSvg = event.manifest?.svg;
      if (
        incomingSvg &&
        isSafeSvgUrl(incomingSvg) &&
        (!firstDrawingUrl || event.idx === 0)
      ) {
        firstDrawingUrl = incomingSvg;
      }

      const prevTiming = state.blockTimings[event.idx];
      // Preserve original readyAtMs if this `segment.ready` is a verified animation hot-swap!
      const recordedReadyAt = prevTiming?.readyAtMs ?? eventClockMs;
      const nextBlockTimings: Record<number, BlockTimingInput> = {
        ...state.blockTimings,
        [event.idx]: {
          idx: event.idx,
          status: "ready",
          mode: prevTiming?.mode ?? null,
          buildMs: prevTiming?.buildMs ?? null,
          durationMs:
            event.manifest?.duration_ms ||
            prevTiming?.durationMs ||
            DEFAULT_BLOCK_PLAYBACK_MS,
          startedAtMs: prevTiming?.startedAtMs ?? null,
          readyAtMs: recordedReadyAt,
        },
      };

      const computedPct = Math.round(
        (readyBlocks / Math.max(1, totalBlocks)) * 100
      );

      return applyEtaSnapshot(
        {
          ...state,
          step: advanceStep(state.step, "building"),
          readyBlockIndices,
          buildingBlockIndices,
          readyBlocks,
          totalBlocks,
          unfinishedBlocks: 0,
          noActiveJob: false,
          firstDrawingUrl,
          pct: Math.max(state.pct, Math.min(95, computedPct)),
          buildStartedAtMs: alignedBuildStartMs,
          blockTimings: nextBlockTimings,
        },
        eventClockMs,
        playbackSpeed
      );
    }

    case "scene.ready": {
      if (!event.scene) return state;
      const nextChapters = [...state.chapters];
      const sceneTitle = cleanItemText(event.scene.title || "");
      if (sceneTitle) {
        if (event.idx < nextChapters.length) {
          nextChapters[event.idx] = sceneTitle;
        } else if (
          !nextChapters.some(
            (c) => c.toLowerCase() === sceneTitle.toLowerCase()
          )
        ) {
          nextChapters.push(sceneTitle);
        }
      }

      let firstDrawingUrl = state.firstDrawingUrl;
      let firstDrawingTitle = state.firstDrawingTitle;
      if (
        event.scene.svg_url &&
        isSafeSvgUrl(event.scene.svg_url) &&
        (!firstDrawingUrl || event.idx === 0)
      ) {
        firstDrawingUrl = event.scene.svg_url;
      }
      if (sceneTitle && (!firstDrawingTitle || event.idx === 0)) {
        firstDrawingTitle = sceneTitle;
      }

      return {
        ...state,
        chapters: nextChapters,
        firstDrawingUrl,
        firstDrawingTitle,
      };
    }

    case "lesson.ready": {
      const totalBlocks = Math.max(
        state.plannedTotalBlocks ?? 0,
        event.segments_count ?? state.readyBlocks,
        state.readyBlocks,
        1
      );
      const readyBlocks = Math.max(state.readyBlocks, totalBlocks);
      return applyEtaSnapshot(
        {
          ...state,
          step: "ready",
          plannedTotalBlocks: totalBlocks,
          readyBlocks,
          totalBlocks,
          unfinishedBlocks: 0,
          noActiveJob: false,
          buildingBlockIndices: [],
          pct: 100,
          lessonReady: true,
          canPlay: true,
          buildStartedAtMs: alignedBuildStartMs,
          statusMessage: "You're ready to go.",
        },
        eventClockMs,
        playbackSpeed
      );
    }

    case "job.failed": {
      const errMsg = event.message || FAILED_LESSON_RETRY_MESSAGE;
      return {
        ...state,
        step: "failed",
        buildingBlockIndices: [],
        canPlay: false,
        canPlayNowAnyway: false,
        etaToPlaySeconds: 0,
        errorMessage: errMsg,
        statusMessage: errMsg,
      };
    }

    default:
      return state;
  }
}

/**
 * Maps `BuildProgressState` into crisp per-step statuses for the 3-step checklist:
 *   1. Researching
 *   2. Checking your content
 *   3. The agent is building your units
 */
export function getBuildStepStatuses(state: BuildProgressState): {
  researching: BuildStepStatus;
  scripting: BuildStepStatus;
  building: BuildStepStatus;
} {
  if (state.step === "failed") {
    const hadResearch =
      state.sources.length > 0 ||
      state.chapters.length > 0 ||
      state.readyBlocks > 0;
    const hadScripting = state.chapters.length > 0 || state.readyBlocks > 0;
    return {
      researching: hadResearch ? "done" : "pending",
      scripting: hadScripting ? "done" : "pending",
      building: state.readyBlocks > 0 ? "done" : "pending",
    };
  }

  const pastResearch =
    state.step === "scripting" ||
    state.step === "building" ||
    state.step === "ready" ||
    state.noActiveJob ||
    state.chapters.length > 0 ||
    state.readyBlocks > 0 ||
    state.lessonReady;

  const pastScripting =
    state.step === "building" ||
    state.step === "ready" ||
    state.noActiveJob ||
    state.buildingBlockIndices.length > 0 ||
    state.readyBlocks > 0 ||
    state.lessonReady;

  return {
    researching: pastResearch ? "done" : "active",
    scripting: pastScripting
      ? "done"
      : state.step === "scripting" || state.chapters.length > 0
        ? "active"
        : "pending",
    building:
      state.lessonReady || state.canPlay || state.noActiveJob
        ? "done"
        : pastScripting
          ? "active"
          : "pending",
  };
}
