"use client";

import Link from "next/link";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getLesson } from "@/lib/api";
import {
  fetchLessonBuildTiming,
  formatAvgBlockSeconds,
  formatEtaSeconds,
} from "@/lib/build-eta";
import { isFixtureMode } from "@/lib/env";
import { subscribe } from "@/lib/realtime";
import { useSessionStore } from "@/lib/session-store";
import type { LessonResponse } from "@/lib/types";
import {
  applyBuildProgressEvent,
  buildLessonProgressFingerprint,
  createInitialBuildProgressState,
  getBuildStepStatuses,
  hydrateBuildProgressFromLesson,
  INTERRUPTED_EMPTY_RETRY_MESSAGE,
  markBuildProgressNoActiveJob,
  recomputeBuildProgressEta,
  type BuildProgressState,
} from "./BuildProgress.model";
import styles from "./BuildProgress.module.css";
import {
  registerBuildPlayCallbacks,
  resetStartGateReadiness,
  updateStartGateReadiness,
} from "./StartGate";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface BuildProgressProps {
  /** Active lesson ID to subscribe to; null/empty when rendered standalone without a lesson stream. */
  lessonId?: string | null;
  /** Fallback lesson title before `story.ready` / `getLesson` arrives. */
  title: string;
  /** Expected chapter count fallback. */
  chapterCount: number;
  /** Optional scale span label (e.g. "1.7 m → 1.5 nm"). */
  scaleSpan?: string | null;
  /** Optional shared-lesson player nickname badge. */
  playerBadge?: string | null;
  /** True while audio is unlocking / requesting mic after clicking Play in Controls. */
  starting?: boolean;
  /** If false, shows the calm ready state immediately with Play unlocked in Controls. */
  trackBuildProgress?: boolean;
  /** Optional fixture realtime speed multiplier (defaults to 1). */
  realtimeSpeedMultiplier?: number;
  /** Optional externally-controlled state (useful for deterministic unit tests). */
  controlledState?: BuildProgressState;
  /** Consecutive unchanged polls with zero Realtime events before treating build job as gone. */
  maxUnchangedPolls?: number;
  /** Hard cap on total live hydration polls so BuildProgress never spins forever. */
  maxTotalPolls?: number;
  /** Optional handler invoked when Play is triggered from Controls (for standalone tests). */
  onPlay?: () => void;
  /** Optional handler invoked when secondary "Play now anyway" is triggered from Controls. */
  onPlayAnyway?: () => void;
}

const POLL_INITIAL_MS = 2500;
const POLL_BACKOFF_MS = 5000;
const POLL_BACKOFF_AFTER_MS = 30_000;
const DEFAULT_MAX_UNCHANGED_POLLS = 4;
const DEFAULT_MAX_CONSECUTIVE_ERRORS = 3;
const DEFAULT_MAX_TOTAL_POLLS = 24;
const ACTIVE_JOB_MAX_TOTAL_POLLS = 72;

function shouldStopBuildPoll(
  state: BuildProgressState,
  sawLiveProgress: boolean
): boolean {
  return (
    state.lessonReady ||
    state.noActiveJob ||
    state.step === "failed" ||
    (state.totalBlocks > 0 && state.readyBlocks >= state.totalBlocks) ||
    (state.canPlay && sawLiveProgress)
  );
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function readFixtureMultiplierOverride(): number | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get("slowBuild") === "1") {
      return 2.4;
    }
    const raw = params.get("buildSpeed");
    if (raw) {
      const parsed = Number.parseFloat(raw);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed;
      }
    }
  } catch {
    // Ignore URL parsing errors
  }
  return undefined;
}

/**
 * Calm inline Field Guide build stage surface (#77, #136) rendered directly on
 * the lesson stage while a lesson progresses through:
 *   1. Researching                      (Tavily source titles)
 *   2. Checking your content            (uploaded files + planned chapters)
 *   3. The agent is building your units (one block tile per unit + Plate 01 preview)
 *
 * Shows measured average time per block + honest ETA ("Ready to play in ~Ns"),
 * keeps `▶ Play` visibly off until >= 30% (or first 2–3 units, never < 2) AND
 * the ETA model confirms playback will not stall, then turns `▶ Play` on with a
 * small unlock animation ("You're ready to go").
 */
export function BuildProgress({
  lessonId,
  title,
  chapterCount,
  scaleSpan = null,
  playerBadge = null,
  starting = false,
  trackBuildProgress = true,
  realtimeSpeedMultiplier,
  controlledState,
  maxUnchangedPolls = DEFAULT_MAX_UNCHANGED_POLLS,
  maxTotalPolls = DEFAULT_MAX_TOTAL_POLLS,
  onPlay,
  onPlayAnyway,
}: BuildProgressProps) {
  const playbackSpeed = useSessionStore((s) => s.speed);
  const playbackSpeedRef = useRef(playbackSpeed);
  playbackSpeedRef.current = playbackSpeed;

  const effectiveMultiplier =
    realtimeSpeedMultiplier ?? readFixtureMultiplierOverride();

  const [internalState, setInternalState] = useState<BuildProgressState>(() =>
    createInitialBuildProgressState({
      title,
      chapterCount,
      alreadyReady: !trackBuildProgress,
      nowMs: isFixtureMode() ? 0 : Date.now(),
    })
  );

  const state = controlledState ?? internalState;

  // Trigger a subtle one-shot unlock animation strictly when `canPlay` transitions OFF -> ON
  const prevCanPlayRef = useRef(state.canPlay);
  const [justUnlocked, setJustUnlocked] = useState(false);

  useEffect(() => {
    const wasReady = prevCanPlayRef.current;
    prevCanPlayRef.current = state.canPlay;
    if (!wasReady && state.canPlay) {
      setJustUnlocked(true);
      const timer = setTimeout(() => {
        setJustUnlocked(false);
      }, 950);
      return () => clearTimeout(timer);
    }
    if (!state.canPlay) {
      setJustUnlocked(false);
    }
    return undefined;
  }, [state.canPlay]);

  // Keep title synced if parent resolves it before realtime arrives
  useEffect(() => {
    if (controlledState) return;
    if (!title || title === "Interactive Lesson") return;
    setInternalState((prev) =>
      prev.title && prev.title !== "Interactive Lesson"
        ? prev
        : { ...prev, title }
    );
  }, [controlledState, title]);

  // Subscribe to Realtime build events and hydrate from GET /v1/lessons/{id} (+ /build)
  useEffect(() => {
    if (controlledState || !trackBuildProgress || !lessonId) {
      return;
    }

    let mounted = true;
    const simulateProgressive = isFixtureMode();
    const startedAt = Date.now();
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let pollStopped = simulateProgressive;
    let inFlight = false;
    let totalPolls = 0;
    let unchangedPolls = 0;
    let consecutiveErrors = 0;
    let sawLiveProgress = false;
    let realtimeEventsSinceLastPoll = 0;
    let lastFingerprint: string | null = null;
    let lastLoadedLesson: LessonResponse | null = null;
    let buildTimingEndpointAvailable = !simulateProgressive;
    let serverConfirmedActiveJob = false;

    const initialState = createInitialBuildProgressState({
      title,
      chapterCount,
      alreadyReady: false,
      nowMs: simulateProgressive ? 0 : startedAt,
    });
    let latestState = initialState;
    setInternalState(initialState);

    const clearPollTimer = () => {
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    };

    const stopPolling = () => {
      pollStopped = true;
      clearPollTimer();
    };

    const isDocumentHidden = () =>
      typeof document !== "undefined" && Boolean(document.hidden);

    const finalizeStalledPoll = (fallbackMsg?: string) => {
      stopPolling();
      if (lastLoadedLesson) {
        const currentLesson = lastLoadedLesson;
        latestState = hydrateBuildProgressFromLesson(
          latestState,
          currentLesson,
          {
            simulateProgressive: false,
            noActiveJob: true,
            nowMs: Date.now(),
            playbackSpeed: playbackSpeedRef.current,
          }
        );
        setInternalState((prev) =>
          hydrateBuildProgressFromLesson(prev, currentLesson, {
            simulateProgressive: false,
            noActiveJob: true,
            nowMs: Date.now(),
            playbackSpeed: playbackSpeedRef.current,
          })
        );
      } else {
        latestState = markBuildProgressNoActiveJob(latestState, fallbackMsg);
        setInternalState((prev) =>
          markBuildProgressNoActiveJob(prev, fallbackMsg)
        );
      }
    };

    const effectiveMaxTotalPolls = () =>
      serverConfirmedActiveJob
        ? Math.max(maxTotalPolls, ACTIVE_JOB_MAX_TOTAL_POLLS)
        : maxTotalPolls;

    const scheduleNextPoll = () => {
      if (!mounted || pollStopped || simulateProgressive) return;
      if (isDocumentHidden() || inFlight) return;
      if (totalPolls >= effectiveMaxTotalPolls()) {
        finalizeStalledPoll();
        return;
      }
      clearPollTimer();
      const elapsedMs = Date.now() - startedAt;
      const delayMs =
        elapsedMs >= POLL_BACKOFF_AFTER_MS ? POLL_BACKOFF_MS : POLL_INITIAL_MS;
      pollTimer = setTimeout(() => {
        pollTimer = null;
        if (!mounted || pollStopped || isDocumentHidden()) return;
        void runPollCycle();
      }, delayMs);
    };

    const hydrateOnce = async () => {
      if (!mounted || inFlight) return;
      inFlight = true;
      totalPolls += 1;
      try {
        const loaded = await getLesson(lessonId);
        if (!mounted) return;
        consecutiveErrors = 0;
        lastLoadedLesson = loaded;

        // Fetch authoritative per-block server timings ONLY while building/queued
        // (and skip further calls if the endpoint isn't mocked in unit tests).
        let serverTiming = null;
        if (
          buildTimingEndpointAvailable &&
          (loaded.status === "queued" || loaded.status === "building")
        ) {
          serverTiming = await fetchLessonBuildTiming(lessonId);
          if (!mounted) return;
          if (serverTiming === null) {
            buildTimingEndpointAvailable = false;
          } else {
            serverConfirmedActiveJob = serverTiming.job_active === true;
          }
        }

        const nowMs = Date.now();
        const timingFp = serverTiming
          ? `${serverTiming.stage}:${serverTiming.pct}:${serverTiming.blocks?.filter((b) => b.status === "ready").length ?? 0}`
          : "";
        const fp = `${buildLessonProgressFingerprint(loaded)}|${timingFp}`;
        if (lastFingerprint === null) {
          lastFingerprint = fp;
        } else if (fp !== lastFingerprint || realtimeEventsSinceLastPoll > 0) {
          lastFingerprint = fp;
          unchangedPolls = 0;
          sawLiveProgress = true;
        } else {
          unchangedPolls += 1;
        }
        realtimeEventsSinceLastPoll = 0;

        const inferredNoJob =
          !simulateProgressive &&
          loaded.status !== "ready" &&
          loaded.status !== "failed" &&
          (serverTiming?.job_active === false ||
            (!serverConfirmedActiveJob &&
              unchangedPolls >= maxUnchangedPolls) ||
            totalPolls >= effectiveMaxTotalPolls());

        latestState = hydrateBuildProgressFromLesson(latestState, loaded, {
          simulateProgressive,
          noActiveJob: inferredNoJob,
          nowMs,
          playbackSpeed: playbackSpeedRef.current,
          serverTiming,
        });
        setInternalState((prev) =>
          hydrateBuildProgressFromLesson(prev, loaded, {
            simulateProgressive,
            noActiveJob: inferredNoJob,
            nowMs,
            playbackSpeed: playbackSpeedRef.current,
            serverTiming,
          })
        );

        if (
          !simulateProgressive &&
          (loaded.status === "ready" ||
            loaded.status === "failed" ||
            inferredNoJob ||
            shouldStopBuildPoll(latestState, sawLiveProgress))
        ) {
          stopPolling();
        }
      } catch (err) {
        if (!mounted || simulateProgressive) return;
        consecutiveErrors += 1;
        const status =
          typeof (err as { status?: unknown })?.status === "number"
            ? (err as { status: number }).status
            : 0;
        if (
          consecutiveErrors >= DEFAULT_MAX_CONSECUTIVE_ERRORS ||
          totalPolls >= effectiveMaxTotalPolls()
        ) {
          finalizeStalledPoll(
            status === 404
              ? "This lesson is no longer available on the server. Create a new lesson to try again."
              : INTERRUPTED_EMPTY_RETRY_MESSAGE
          );
        }
      } finally {
        inFlight = false;
      }
    };

    const runPollCycle = async () => {
      await hydrateOnce();
      scheduleNextPoll();
    };

    void runPollCycle();

    const unsubscribe = subscribe(
      lessonId,
      (rawEvent) => {
        if (!mounted) return;
        const event =
          simulateProgressive &&
          effectiveMultiplier !== undefined &&
          effectiveMultiplier > 1 &&
          typeof rawEvent.at_ms === "number"
            ? { ...rawEvent, at_ms: Math.round(rawEvent.at_ms * effectiveMultiplier) }
            : rawEvent;
        const eventNow = simulateProgressive ? undefined : Date.now();
        const nextCandidate = applyBuildProgressEvent(latestState, event, {
          nowMs: eventNow,
          playbackSpeed: playbackSpeedRef.current,
        });
        if (nextCandidate !== latestState) {
          realtimeEventsSinceLastPoll += 1;
          unchangedPolls = 0;
          sawLiveProgress = true;
        }
        latestState = nextCandidate;
        setInternalState((prev) =>
          applyBuildProgressEvent(prev, event, {
            nowMs: eventNow,
            playbackSpeed: playbackSpeedRef.current,
          })
        );
        if (
          !simulateProgressive &&
          shouldStopBuildPoll(latestState, sawLiveProgress)
        ) {
          stopPolling();
        }
      },
      effectiveMultiplier !== undefined
        ? { speedMultiplier: effectiveMultiplier }
        : {}
    );

    const onVisibilityChange = () => {
      if (!mounted || pollStopped || simulateProgressive) return;
      if (isDocumentHidden()) {
        clearPollTimer();
      } else {
        scheduleNextPoll();
      }
    };

    if (!simulateProgressive && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      mounted = false;
      stopPolling();
      unsubscribe();
      if (!simulateProgressive && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
    // Intentionally re-subscribe only when lessonId / mode / speed multiplier changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controlledState, lessonId, trackBuildProgress, effectiveMultiplier]);

  // Smooth 1s live countdown ticker while waiting on ETA in live mode
  useEffect(() => {
    if (
      controlledState ||
      !trackBuildProgress ||
      isFixtureMode() ||
      state.canPlay ||
      state.lessonReady ||
      state.noActiveJob ||
      state.step === "failed"
    ) {
      return;
    }
    const ticker = setInterval(() => {
      setInternalState((prev) =>
        recomputeBuildProgressEta(prev, Date.now(), playbackSpeedRef.current)
      );
    }, 1000);
    return () => clearInterval(ticker);
  }, [
    controlledState,
    state.canPlay,
    state.lessonReady,
    state.noActiveJob,
    state.step,
    trackBuildProgress,
  ]);

  // Progressive one-by-one reveal for chapter titles (instant when reduced motion is enabled)
  const [revealedChapters, setRevealedChapters] = useState<number>(() =>
    prefersReducedMotion() || effectiveMultiplier === 0
      ? state.chapters.length
      : Math.min(1, state.chapters.length)
  );
  const revealedRef = useRef(revealedChapters);
  revealedRef.current = revealedChapters;

  useEffect(() => {
    const target = state.chapters.length;
    if (target === 0) {
      setRevealedChapters(0);
      return;
    }

    if (
      prefersReducedMotion() ||
      effectiveMultiplier === 0 ||
      !trackBuildProgress
    ) {
      setRevealedChapters(target);
      return;
    }

    if (revealedRef.current >= target) {
      return;
    }

    const stepDelay =
      typeof effectiveMultiplier === "number" &&
      effectiveMultiplier > 0 &&
      effectiveMultiplier < 1
        ? Math.max(12, Math.round(150 * effectiveMultiplier))
        : 150;

    const timer = setInterval(() => {
      setRevealedChapters((prev) => {
        const next = Math.min(target, prev + 1);
        if (next >= target) {
          clearInterval(timer);
        }
        return next;
      });
    }, stepDelay);

    return () => {
      clearInterval(timer);
    };
  }, [state.chapters.length, effectiveMultiplier, trackBuildProgress]);

  const stepStatuses = useMemo(() => getBuildStepStatuses(state), [state]);
  const visibleChapters = state.chapters.slice(
    0,
    Math.max(revealedChapters, prefersReducedMotion() ? state.chapters.length : 0)
  );

  const displayTitle =
    state.title && state.title !== "Interactive Lesson"
      ? state.title
      : title || "Preparing your lesson";
  const resolvedChapterTotal =
    state.totalChapters ?? (chapterCount > 0 ? chapterCount : 6);
  const resolvedBlockTotal = Math.max(
    state.totalBlocks,
    state.readyBlocks,
    1
  );
  const partialStopped =
    state.noActiveJob && state.canPlay && state.unfinishedBlocks > 0;
  const isFailed = state.step === "failed";

  const unitTiles = useMemo(
    () =>
      Array.from({ length: Math.min(20, resolvedBlockTotal) }, (_, idx) => {
        if (
          state.readyBlockIndices.includes(idx) ||
          (state.readyBlockIndices.length === 0 && idx < state.readyBlocks)
        ) {
          return "ready" as const;
        }
        if (partialStopped || isFailed) {
          return "unfinished" as const;
        }
        if (state.buildingBlockIndices.includes(idx)) {
          return "building" as const;
        }
        return "queued" as const;
      }),
    [
      isFailed,
      partialStopped,
      resolvedBlockTotal,
      state.buildingBlockIndices,
      state.readyBlockIndices,
      state.readyBlocks,
    ]
  );

  const avgPaceText = formatAvgBlockSeconds(state.avgBlockBuildMs);
  const etaCountdownText = formatEtaSeconds(state.etaToPlaySeconds);

  useIsomorphicLayoutEffect(() => {
    registerBuildPlayCallbacks({ onPlay, onPlayAnyway });
    updateStartGateReadiness({
      mounted: true,
      canPlay: state.canPlay,
      canPlayNowAnyway: state.canPlayNowAnyway,
      isFailed,
      justUnlocked,
    });
  }, [
    isFailed,
    justUnlocked,
    onPlay,
    onPlayAnyway,
    state.canPlay,
    state.canPlayNowAnyway,
  ]);

  useEffect(() => {
    return () => {
      resetStartGateReadiness();
    };
  }, []);

  const eyebrowLabel = state.canPlay
    ? "Field note · You're ready to go"
    : isFailed
      ? "Field note · Build stopped"
      : "Field note · Preparing lesson";

  const pillLabel = isFailed
    ? "Not finished"
    : state.canPlay
      ? state.lessonReady
        ? "You're ready to go"
        : partialStopped
          ? `${state.readyBlocks}/${resolvedBlockTotal} ready · ${state.unfinishedBlocks} not finished`
          : `You're ready to go · ${state.readyBlocks}/${resolvedBlockTotal} units`
      : `Ready to play in ${etaCountdownText}`;

  return (
    <div
      data-testid="build-progress"
      data-build-step={state.step}
      data-can-play={state.canPlay ? "true" : "false"}
      data-surface="inline-stage"
      role="region"
      aria-label="Lesson build progress"
      aria-busy={!state.canPlay && !isFailed}
      className={styles.stageSurface}
    >
      <div className={styles.content}>
        {/* Header: calm Field Guide eyebrow, title, and honest live ETA pill */}
        <div className={styles.header}>
          <div className={styles.headerMain}>
            <div className={styles.eyebrowRow}>
              <span className={styles.eyebrow}>{eyebrowLabel}</span>
              <span className={styles.metaText}>
                {resolvedChapterTotal}{" "}
                {resolvedChapterTotal === 1 ? "chapter" : "chapters"}
                {scaleSpan ? ` · ${scaleSpan}` : ""}
              </span>
              {playerBadge && (
                <span className={styles.playerBadge}>
                  Playing as {playerBadge}
                </span>
              )}
            </div>
            <h1 className={styles.title}>{displayTitle}</h1>
          </div>

          <span
            data-testid="build-progress-pill"
            className={styles.progressStatus}
            aria-live="polite"
          >
            {pillLabel}
          </span>
        </div>

        {/* Two-column inline stage body: ordered checklist rows on left + inline F13 preview on right */}
        <div className={styles.bodyGrid}>
          <ol className={styles.stepsList} aria-live="polite">
            {/* Step 1: Researching */}
            <li
              data-testid="build-step-researching"
              data-state={stepStatuses.researching}
              className={styles.stepRow}
            >
              <span className={styles.stepCheck} aria-hidden="true">
                {stepStatuses.researching === "done"
                  ? "✓"
                  : stepStatuses.researching === "active"
                    ? "•"
                    : "·"}
              </span>
              <div className={styles.stepBody}>
                <div className={styles.stepHeader}>
                  <span className={styles.stepTitle}>Researching</span>
                  <span className={styles.stepMeta}>
                    {state.sources.length > 0
                      ? `${state.sources.length} ${state.sources.length === 1 ? "source" : "sources"} found`
                      : stepStatuses.researching === "done"
                        ? "Grounded"
                        : isFailed
                          ? "Not finished"
                          : "Searching sources…"}
                  </span>
                </div>
                {state.sources.length > 0 ? (
                  <ul
                    data-testid="build-sources-list"
                    className={styles.sourcesList}
                  >
                    {state.sources.slice(0, 3).map((srcTitle) => (
                      <li
                        key={srcTitle}
                        data-testid="build-source-item"
                        className={styles.sourceRow}
                      >
                        <span className={styles.sourceText}>{srcTitle}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className={styles.stepDetail}>
                    Checking reference articles to ground every diagram and note.
                  </p>
                )}
              </div>
            </li>

            {/* Step 2: Checking your content */}
            <li
              data-testid="build-step-scripting"
              data-state={stepStatuses.scripting}
              className={styles.stepRow}
            >
              <span className={styles.stepCheck} aria-hidden="true">
                {stepStatuses.scripting === "done"
                  ? "✓"
                  : stepStatuses.scripting === "active"
                    ? "•"
                    : "·"}
              </span>
              <div className={styles.stepBody}>
                <div className={styles.stepHeader}>
                  <span className={styles.stepTitle}>
                    Checking your content
                  </span>
                  <span className={styles.stepMeta}>
                    {visibleChapters.length > 0
                      ? partialStopped &&
                        visibleChapters.length < resolvedChapterTotal
                        ? `${visibleChapters.length}/${resolvedChapterTotal} chapters (${resolvedChapterTotal - visibleChapters.length} not finished)`
                        : `${visibleChapters.length}/${Math.max(resolvedChapterTotal, visibleChapters.length)} chapters`
                      : isFailed || partialStopped
                        ? "Not finished"
                        : stepStatuses.scripting === "pending"
                          ? "Up next"
                          : state.hasUploads
                            ? "Reading uploads & planning…"
                            : "Planning chapters…"}
                  </span>
                </div>
                {visibleChapters.length > 0 ? (
                  <div
                    data-testid="build-chapters-list"
                    className={styles.chaptersInline}
                  >
                    {visibleChapters.slice(0, 8).map((chapTitle, idx) => (
                      <span
                        key={`${idx}-${chapTitle}`}
                        data-testid="build-chapter-item"
                        className={styles.chapterItem}
                      >
                        <span className={styles.chapterNum}>{idx + 1}.</span>
                        <span>{chapTitle}</span>
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className={styles.stepDetail}>
                    Reviewing your topic and structuring the chapter progression.
                  </p>
                )}
              </div>
            </li>

            {/* Step 3: The agent is building your units */}
            <li
              data-testid="build-step-building"
              data-state={stepStatuses.building}
              className={styles.stepRow}
            >
              <span className={styles.stepCheck} aria-hidden="true">
                {stepStatuses.building === "done"
                  ? "✓"
                  : stepStatuses.building === "active"
                    ? "•"
                    : "·"}
              </span>
              <div className={styles.stepBody}>
                <div className={styles.stepHeader}>
                  <span className={styles.stepTitle}>
                    The agent is building your units
                  </span>
                  <span
                    data-testid="build-blocks-count"
                    className={styles.stepMeta}
                  >
                    {partialStopped
                      ? `${state.readyBlocks} / ${resolvedBlockTotal} blocks ready · ${state.unfinishedBlocks} not finished`
                      : isFailed && state.readyBlocks === 0
                        ? `0 / ${resolvedBlockTotal} blocks · not finished`
                        : `${state.readyBlocks} / ${resolvedBlockTotal} blocks ready`}
                  </span>
                </div>

                {/* Units shown as blocks (one tile per unit, filling as each is ready) */}
                <div
                  data-testid="build-unit-tiles"
                  className={styles.unitTileGrid}
                  aria-label={`${state.readyBlocks} of ${resolvedBlockTotal} lesson units ready`}
                >
                  {unitTiles.map((slotState, idx) => (
                    <span
                      key={idx}
                      data-testid="build-unit-tile"
                      data-unit-index={idx}
                      data-block-state={slotState}
                      title={`Unit ${idx + 1}: ${slotState}`}
                      className={styles.unitTile}
                    >
                      <span className={styles.unitTileNum}>{idx + 1}</span>
                    </span>
                  ))}
                </div>

                {/* Real measured average time per block + honest ETA / Ready callout */}
                <div
                  data-testid="build-eta-summary"
                  className={styles.etaSummaryRow}
                >
                  <span
                    data-testid="build-avg-block-time"
                    className={styles.avgPaceBadge}
                  >
                    {avgPaceText
                      ? `Avg ${avgPaceText}`
                      : isFailed
                        ? "Build stopped"
                        : state.lessonReady
                          ? "All units built"
                          : "Measuring pace…"}
                  </span>

                  <span
                    data-testid="build-eta-text"
                    className={
                      state.canPlay ? styles.readyCallout : styles.etaCountdown
                    }
                  >
                    {isFailed ? (
                      "Create a new lesson below to try again."
                    ) : partialStopped ? (
                      `${state.readyBlocks} ${state.readyBlocks === 1 ? "unit" : "units"} ready · press Play in Controls →`
                    ) : state.canPlay ? (
                      <strong data-testid="build-ready-callout">
                        You&apos;re ready to go · press Play in Controls →
                        {!state.lessonReady && state.etaAllReadySeconds > 0
                          ? ` (rest builds in ${formatEtaSeconds(state.etaAllReadySeconds)})`
                          : ""}
                      </strong>
                    ) : (
                      `Ready to play in ${etaCountdownText}`
                    )}
                  </span>
                </div>
              </div>
            </li>
          </ol>

          {/* Right column: inline Plate 01 vector preview directly on the stage surface */}
          <figure
            data-testid="build-drawing-preview"
            data-tour="stage-preview"
            className={styles.inlinePreview}
          >
            <div
              className={styles.inlineDrawingBox}
              data-has-drawing={state.firstDrawingUrl ? "true" : "false"}
            >
              {state.firstDrawingUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={state.firstDrawingUrl}
                  alt={
                    state.firstDrawingTitle
                      ? `First diagram: ${state.firstDrawingTitle}`
                      : `First diagram for ${displayTitle}`
                  }
                  data-testid="build-first-drawing"
                  className={styles.plateDrawing}
                />
              ) : (
                <div className={styles.platePlaceholder}>
                  <svg
                    viewBox="0 0 36 36"
                    fill="none"
                    aria-hidden="true"
                    className={styles.plateSketchIcon}
                  >
                    <rect
                      x="5"
                      y="6"
                      width="26"
                      height="24"
                      rx="3"
                      stroke="currentColor"
                      strokeWidth="1.5"
                    />
                    <path
                      d="M10 23c3-6 7-8 10-4s4-2 6-6"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                    />
                    <circle cx="13" cy="13" r="2" fill="currentColor" />
                  </svg>
                  <span className="text-xs font-medium">
                    {stepStatuses.building === "active"
                      ? "Drawing first F13 vector plate…"
                      : "First vector plate appears here"}
                  </span>
                </div>
              )}
            </div>

            <figcaption className={styles.plateCaption}>
              <span>
                {state.firstDrawingUrl
                  ? `Plate 01 · ${state.firstDrawingTitle || state.chapters[0] || "Opening scene"}`
                  : "Plate 01 · Waiting for unit 1"}
              </span>
              <span>{state.firstDrawingUrl ? "F13 vector" : "Drafting"}</span>
            </figcaption>
          </figure>
        </div>

        {state.errorMessage && (
          <div
            role="alert"
            data-testid="build-error"
            className={styles.errorBanner}
          >
            <span>{state.errorMessage}</span>
            <Link
              href="/"
              data-testid="build-retry-link"
              className={styles.retryLink}
            >
              Create a new lesson →
            </Link>
          </div>
        )}

        {/* Footer: calm audio/voice note on left + Controls sidebar status line on right (no stage Play button) */}
        <div className={styles.footer}>
          <p className={styles.footerNote}>
            Press Play in Controls to turn on narration audio &amp; hands-free
            voice when paused. Point at any part to pause and ask out loud.
          </p>

          <span
            data-testid="build-footer-status"
            data-can-play={state.canPlay ? "true" : "false"}
            aria-live="polite"
            className={`${styles.footerStatus} ${
              state.canPlay ? styles.footerStatusReady : ""
            } ${justUnlocked ? styles.footerStatusUnlocked : ""}`}
          >
            {starting
              ? "Starting lesson…"
              : isFailed
                ? "Build stopped"
                : state.canPlay
                  ? "You're ready to go · press Play in Controls →"
                  : state.canPlayNowAnyway
                    ? `Ready in ${etaCountdownText} · or Play now anyway in Controls →`
                    : `Ready to play in ${etaCountdownText} · Play unlocks in Controls →`}
          </span>
        </div>
      </div>
    </div>
  );
}

export default BuildProgress;
