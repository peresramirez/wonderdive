"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { getLesson } from "@/lib/api";
import { acquireNarrationAudio, pausePrimedAudio } from "@/lib/audio-unlock";
import { fetchLessonBuildTiming } from "@/lib/build-eta";
import { isFixtureMode } from "@/lib/env";
import { useFlags } from "@/lib/flags";
import {
  HOVER_OUT_COUNTDOWN_WINDOW_MS,
  HOVER_OUT_LISTEN_GRACE_MS,
  playerEvents,
  usePlayerStore,
  type PlayerStatus,
} from "@/lib/player-store";
import {
  explainerStatusToEvent,
  fetchExplainerStatus,
  isAuthoritativeRealtimeEvent,
  subscribe,
} from "@/lib/realtime";
import {
  runAnimation,
  screenAnimationCode,
  type AnimationController,
} from "@/lib/sandbox";
import { useSessionStore } from "@/lib/session-store";
import { isSafeSvgUrl } from "@/lib/svg-sanitize";
import type {
  Checkpoint,
  LessonResponse,
  RealtimeEvent,
  Scene,
  ScenePart,
  SegmentManifest,
} from "@/lib/types";
import styles from "./Player.module.css";
import { DiveBadges } from "./badges";
import {
  applyLayerTransitionFrame,
  canPushCameraTowardTarget,
  getTransitionDurationSec,
  resolveEffectiveCameraTransition,
  type CameraTransition,
} from "./camera-transitions";
import {
  syncPlayerChapters,
  usePlayerChapters,
  type PlayerChapter,
  type UsePlayerChaptersResult,
} from "./chapters";
import { HowItWasMade } from "./HowItWasMade";
import {
  buildActivePlateProofSnapshot,
  closeHowItWasMade,
  hasRunnableSegmentAnimation,
  resetPlateProofStore,
  syncActivePlateProof,
  usePlateProofStore,
} from "./HowItWasMade.model";
import {
  buildSubtitleCues,
  getActiveSubtitleState,
  type SubtitleCue,
} from "./subtitles";
import {
  applyRealtimeEvent,
  canFinishLessonQueue,
  computeWaitingNextEtaSeconds,
  createInitialQueueState,
  flushDeferredHotSwaps,
  getBlockStartTimeSec,
  getContiguousReadyMs,
  interpolateScaleLabel,
  READY_BUFFER_THRESHOLD_MS,
  resolveSeekTarget,
  shouldAutoStartPlayback,
  syncServerBuildTimingToQueue,
  type BonusToastItem,
  type ProgressiveQueueState,
  type QueueBlock,
} from "./queue";
import {
  applyCameraDrift,
  applyCameraPan,
  applyDiveFrame,
  applyDrawProgress,
  applyStepRevealProgress,
  applyTimedHighlights,
  clamp,
  clearStepRevealHighlights,
  DEFAULT_DRIFT_ZOOM,
  DIVE_DURATION_S,
  DRAW_DURATION_S,
  lockNonScalingStrokes,
  mixRgb,
  mountSceneSvg,
  normalizePartSlug,
  PAPER_RGB,
  prepareSvgMarkupForSandbox,
  probeLabelAtPointer,
  rgbString,
  samplePartColor,
  svgPointToClient,
  TheatreSfx,
  updateSceneTarget,
  type LabelRuntime,
  type SceneSvgRuntime,
  type ViewBoxTuple,
} from "./svg-stage";

export interface PlayerProps {
  lessonId?: string;
  className?: string;
  /** Show the built-in bottom transport row & keyboard hint (default true). */
  showControls?: boolean;
  /** Show the built-in part Listen/Read popup on stage click (default true; pass false when VoiceLayer owns part conversations). */
  showInfoCard?: boolean;
  /** Multiplier for fixture realtime event timing (default 1; tests may pass 0.01). */
  realtimeSpeedMultiplier?: number;
  /** Initial buffer threshold before auto-starting playback (default 15_000 ms). */
  bufferThresholdMs?: number;
}

interface PlayerConfigContextValue {
  showInfoCard?: boolean;
}

const PlayerConfigContext = createContext<PlayerConfigContextValue>({});

export function PlayerConfigProvider({
  showInfoCard,
  children,
}: {
  showInfoCard?: boolean;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ showInfoCard }), [showInfoCard]);
  return (
    <PlayerConfigContext.Provider value={value}>
      {children}
    </PlayerConfigContext.Provider>
  );
}

interface TooltipState {
  name: string;
  x: number;
  y: number;
}

interface InfoCardState {
  slug: string;
  name: string;
  note: string;
  audioUrl: string | null;
  isDoor: boolean;
  x: number;
  y: number;
  reading: boolean;
  speaking: boolean;
}

interface BonusTitleCardState {
  title: string;
  reason: string;
  jobId: string;
}

interface ReturnPoint {
  blockKey: string;
  localTimeSec: number;
  wasPlaying: boolean;
}

type EnginePhase =
  | "building"
  | "title_card"
  | "narrate"
  | "dive"
  | "waiting_next"
  | "ended";

interface EngineRuntime {
  started: boolean;
  ended: boolean;
  phase: EnginePhase;
  vt: number;
  speed: number;
  targetSpeed: number;
  queueIdx: number;
  currentBlockKey: string | null;
  blockStartVt: number;
  blockDurationS: number;
  drawDurationS: number;
  titleCardStartVt: number;
  titleCardDurationS: number;
  titleCardTargetIdx: number;
  diveStartVt: number;
  diveFromZ: number;
  diveFromVb: ViewBoxTuple;
  divePartRgb: [number, number, number];
  diveNextIdx: number;
  waitingForIdx: number;
  front: SceneSvgRuntime | null;
  activeLayer: "a" | "b";
  audio: HTMLAudioElement | null;
  partAudio: HTMLAudioElement | null;
  hoverPaused: boolean;
  userPaused: boolean;
  preHoverStatus: PlayerStatus;
  armed: boolean;
  armTimer: ReturnType<typeof setTimeout> | null;
  hoverGraceTimeout: ReturnType<typeof setTimeout> | null;
  hoverGraceInterval: ReturnType<typeof setInterval> | null;
  hoverGraceDeadlineMs: number | null;
  hotLabel: LabelRuntime | null;
  infoLabel: LabelRuntime | null;
  passedQuizIds: Set<string>;
  pendingCheckpoint: Checkpoint | null;
  watchedBonusJobIds: Set<string>;
  returnPoint: ReturnPoint | null;
  lastStoreSyncMs: number;
  lastScaleLabel: string;
  internalStoreAction: boolean;
  mountSeq: number;
  activeTransition: CameraTransition;
  layerTransitionMode: Exclude<CameraTransition, "zoom_dive"> | null;
  layerTransitionStartVt: number;
  layerTransitionDurationS: number;
  outgoingLayerEl: HTMLDivElement | null;
  activeSandboxSignature: string | null;
}

const BONUS_TITLE_CARD_DURATION_S = 1.6;
const svgMarkupCache = new Map<string, string>();

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

async function fetchSvgMarkup(url: string): Promise<string | null> {
  if (!isSafeSvgUrl(url)) return null;
  const cached = svgMarkupCache.get(url);
  if (cached) return cached;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const text = await res.text();
    if (text && /<svg[\s>]/i.test(text)) {
      svgMarkupCache.set(url, text);
      return text;
    }
  } catch {
    // Offline or network failure
  }
  return null;
}

function createInitialEngine(): EngineRuntime {
  return {
    started: false,
    ended: false,
    phase: "building",
    vt: 0,
    speed: 0,
    targetSpeed: 0,
    queueIdx: 0,
    currentBlockKey: null,
    blockStartVt: 0,
    blockDurationS: 8,
    drawDurationS: DRAW_DURATION_S,
    titleCardStartVt: 0,
    titleCardDurationS: BONUS_TITLE_CARD_DURATION_S,
    titleCardTargetIdx: 0,
    diveStartVt: 0,
    diveFromZ: 1,
    diveFromVb: [0, 0, 640, 360],
    divePartRgb: [...PAPER_RGB],
    diveNextIdx: 0,
    waitingForIdx: -1,
    front: null,
    activeLayer: "a",
    audio: null,
    partAudio: null,
    hoverPaused: false,
    userPaused: false,
    preHoverStatus: "playing",
    armed: true,
    armTimer: null,
    hoverGraceTimeout: null,
    hoverGraceInterval: null,
    hoverGraceDeadlineMs: null,
    hotLabel: null,
    infoLabel: null,
    passedQuizIds: new Set(),
    pendingCheckpoint: null,
    watchedBonusJobIds: new Set(),
    returnPoint: null,
    lastStoreSyncMs: 0,
    lastScaleLabel: "",
    internalStoreAction: false,
    mountSeq: 0,
    activeTransition: "fade",
    layerTransitionMode: null,
    layerTransitionStartVt: 0,
    layerTransitionDurationS: 0.48,
    outgoingLayerEl: null,
    activeSandboxSignature: null,
  };
}

export function Player({
  lessonId = "heart",
  className = "",
  showControls = true,
  showInfoCard,
  realtimeSpeedMultiplier,
  bufferThresholdMs = READY_BUFFER_THRESHOLD_MS,
}: PlayerProps) {
  const playerConfig = useContext(PlayerConfigContext);
  const effectiveShowInfoCard =
    showInfoCard ?? playerConfig.showInfoCard ?? true;
  const { flags } = useFlags();
  const status = usePlayerStore((s) => s.status);
  const muted = usePlayerStore((s) => s.muted);
  const selectedPart = usePlayerStore((s) => s.selectedPart);
  const toggleMute = usePlayerStore((s) => s.toggleMute);

  const [lesson, setLesson] = useState<LessonResponse | null>(null);
  const [queueState, setQueueState] = useState<ProgressiveQueueState>(() =>
    createInitialQueueState(null, { simulateProgressive: isFixtureMode() })
  );
  const [hasStarted, setHasStarted] = useState(false);
  const [watchedBonusIds, setWatchedBonusIds] = useState<string[]>([]);
  const [activeBlockIdx, setActiveBlockIdx] = useState(0);
  const [waitingNext, setWaitingNext] = useState(false);
  const [bonusTitleCard, setBonusTitleCard] =
    useState<BonusTitleCardState | null>(null);
  const [bonusToast, setBonusToast] = useState<BonusToastItem | null>(null);
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const [infoCard, setInfoCard] = useState<InfoCardState | null>(null);
  const [svgError, setSvgError] = useState<string | null>(null);
  const [waitingBranchPart, setWaitingBranchPart] = useState<string | null>(
    null
  );
  const [sceneSettled, setSceneSettled] = useState(false);
  const [activeTransitionAttr, setActiveTransitionAttr] =
    useState<CameraTransition>("fade");
  const sceneSettledRef = useRef(false);
  const markSceneSettled = useCallback((settled: boolean) => {
    if (sceneSettledRef.current === settled) return;
    sceneSettledRef.current = settled;
    setSceneSettled(settled);
  }, []);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const layerARef = useRef<HTMLDivElement | null>(null);
  const layerBRef = useRef<HTMLDivElement | null>(null);
  const sandboxLayerRef = useRef<HTMLDivElement | null>(null);
  const sandboxCtrlRef = useRef<AnimationController | null>(null);
  const barFillRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const captionCueRefs = useRef<Array<HTMLParagraphElement | null>>([]);
  const captionWordRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const subtitleCuesRef = useRef<SubtitleCue[]>([]);

  const lessonRef = useRef<LessonResponse | null>(null);
  const queueRef = useRef<ProgressiveQueueState>(queueState);
  const engineRef = useRef<EngineRuntime>(createInitialEngine());
  const sfxRef = useRef<TheatreSfx | null>(null);
  const mutedRef = useRef(muted);
  const flagsRef = useRef(flags);

  useEffect(() => {
    mutedRef.current = muted;
    const eng = engineRef.current;
    if (eng.audio) {
      eng.audio.muted = muted;
    }
    if (eng.partAudio) {
      eng.partAudio.muted = muted;
    }
    sfxRef.current?.syncState(eng.targetSpeed > 0, muted);
  }, [muted]);

  useEffect(() => {
    flagsRef.current = flags;
  }, [flags]);

  const syncCaptionDom = useCallback((elapsedMs: number) => {
    const cues = subtitleCuesRef.current;
    if (cues.length === 0) return;
    const { activeCueIndex, activeWordIndex } = getActiveSubtitleState(
      cues,
      elapsedMs
    );
    for (let i = 0; i < cues.length; i++) {
      const cueEl = captionCueRefs.current[i];
      if (cueEl) {
        cueEl.dataset.cueActive = i === activeCueIndex ? "true" : "false";
      }
    }
    for (const cue of cues) {
      for (const tok of cue.words) {
        const span = captionWordRefs.current[tok.index];
        if (!span) continue;
        span.dataset.said = tok.index <= activeWordIndex ? "true" : "false";
        span.dataset.current = tok.index === activeWordIndex ? "true" : "false";
      }
    }
  }, []);

  useEffect(() => {
    syncPlayerChapters(lessonId, lesson, queueState);
  }, [lessonId, lesson, queueState]);

  const withInternalStore = useCallback((fn: () => void) => {
    const eng = engineRef.current;
    eng.internalStoreAction = true;
    try {
      fn();
    } finally {
      eng.internalStoreAction = false;
    }
  }, []);

  const stopNarrationAudio = useCallback(() => {
    const eng = engineRef.current;
    if (eng.audio) {
      pausePrimedAudio("narration", eng.audio);
      eng.audio = null;
    }
  }, []);

  const teardownSandboxAnimation = useCallback(() => {
    const ctrl = sandboxCtrlRef.current;
    sandboxCtrlRef.current = null;
    engineRef.current.activeSandboxSignature = null;
    if (ctrl) {
      try {
        ctrl.destroy();
      } catch {
        // Ignore teardown errors
      }
    }
    if (sandboxLayerRef.current) {
      sandboxLayerRef.current.style.opacity = "0";
      sandboxLayerRef.current.replaceChildren();
    }
    if (engineRef.current.front) {
      engineRef.current.front.svg.style.opacity = "1";
    }
  }, []);

  const activateSandboxAnimationIfPresent = useCallback(
    (
      manifest: SegmentManifest,
      scene: Scene | null,
      rawSvg: string | null,
      rt: SceneSvgRuntime,
      offsetSec: number,
      shouldPlay: boolean,
      expectedMountSeq: number
    ) => {
      const runnable = hasRunnableSegmentAnimation(manifest, scene);
      if (!runnable || !rawSvg || prefersReducedMotion()) {
        teardownSandboxAnimation();
        return;
      }
      if (screenAnimationCode(runnable.code) !== null) {
        teardownSandboxAnimation();
        return;
      }

      const signature = `${manifest.svg}::${runnable.code}`;
      const existing = sandboxCtrlRef.current;
      if (
        engineRef.current.activeSandboxSignature === signature &&
        existing &&
        existing.getState() !== "error" &&
        existing.getState() !== "destroyed"
      ) {
        existing.seek(Math.max(0, offsetSec));
        if (shouldPlay) {
          existing.play();
        } else {
          existing.pause();
        }
        return;
      }

      teardownSandboxAnimation();
      const container = sandboxLayerRef.current;
      if (!container || typeof window === "undefined") return;

      try {
        const syncedSvg = prepareSvgMarkupForSandbox(rawSvg, rt.vb0);
        const ctrl = runAnimation(syncedSvg, runnable.code, {
          container,
          autoplay: shouldPlay,
          initialTime: Math.max(0, offsetSec),
          onError: () => {
            if (sandboxCtrlRef.current === ctrl) {
              teardownSandboxAnimation();
            }
          },
        });
        sandboxCtrlRef.current = ctrl;
        engineRef.current.activeSandboxSignature = signature;

        void ctrl.ready
          .then(() => {
            if (
              engineRef.current.mountSeq !== expectedMountSeq ||
              sandboxCtrlRef.current !== ctrl
            ) {
              return;
            }
            if (sandboxLayerRef.current) {
              sandboxLayerRef.current.style.opacity = "1";
            }
            // Keep host SVG interactive (`0.001` != `"0"`) for hover, click & DiveBadges
            rt.svg.style.opacity = "0.001";
          })
          .catch(() => {
            if (sandboxCtrlRef.current === ctrl) {
              teardownSandboxAnimation();
            }
          });
      } catch {
        teardownSandboxAnimation();
      }
    },
    [teardownSandboxAnimation]
  );

  const stopPartAudio = useCallback(() => {
    const eng = engineRef.current;
    if (eng.partAudio) {
      pausePrimedAudio("part", eng.partAudio);
      eng.partAudio = null;
    }
    setInfoCard((prev) => (prev ? { ...prev, speaking: false } : null));
  }, []);

  const clearHotLabel = useCallback(() => {
    const eng = engineRef.current;
    if (eng.hotLabel && eng.hotLabel !== eng.infoLabel) {
      eng.hotLabel.g.classList.remove(styles.hot);
    }
    eng.hotLabel = null;
    setTooltip(null);
  }, []);

  const closeInfoCard = useCallback(() => {
    stopPartAudio();
    const eng = engineRef.current;
    if (eng.infoLabel && eng.infoLabel !== eng.hotLabel) {
      eng.infoLabel.g.classList.remove(styles.hot);
    }
    eng.infoLabel = null;
    setInfoCard(null);
  }, [stopPartAudio]);

  const armHoverSoon = useCallback((delayMs = 250) => {
    const eng = engineRef.current;
    eng.armed = false;
    if (eng.armTimer) clearTimeout(eng.armTimer);
    eng.armTimer = setTimeout(() => {
      eng.armed = true;
    }, delayMs);
  }, []);

  const isClockActiveForStatus = useCallback((st: PlayerStatus): boolean => {
    return st === "playing" || st === "diving" || st === "branch";
  }, []);

  const getSceneForBlock = useCallback((blk: QueueBlock | undefined): Scene | null => {
    if (!blk) return null;
    if (blk.isBonus) return null;
    return (
      queueRef.current.scenesByIdx[blk.scene] ??
      lessonRef.current?.scenes.find((s) => s.idx === blk.scene) ??
      null
    );
  }, []);

  /**
   * Guarantees that pausing (hover, user, voice, or checkpoint quiz) NEVER leaves
   * an empty or faded frame on the stage:
   * - During a dive: clamps/rewinds dive progress back to `MAX_PAUSED_DIVE_U`
   *   where the target part, its strokes, and labels are clearly visible.
   * - During narration: completes draw-on and any post-dive colour settle if the
   *   scene had just mounted (`p < 1`).
   */
  const stabilizePausedStage = useCallback(() => {
    const eng = engineRef.current;
    eng.speed = 0;
    eng.targetSpeed = 0;
    const front = eng.front;
    if (!eng.started || eng.ended || !front) return;

    if (eng.phase === "dive") {
      const rawU = (eng.vt - eng.diveStartVt) / DIVE_DURATION_S;
      const { u: safeU } = applyDiveFrame(
        front,
        eng.diveFromVb,
        eng.diveFromZ,
        rawU,
        { paused: true }
      );
      eng.diveStartVt = eng.vt - safeU * DIVE_DURATION_S;

      const currentBlk = queueRef.current.blocks[eng.queueIdx];
      const fromScene = getSceneForBlock(currentBlk);
      const sceneScale = fromScene?.scale;
      if (sceneScale && sceneScale !== eng.lastScaleLabel) {
        eng.lastScaleLabel = sceneScale;
        withInternalStore(() => {
          usePlayerStore.getState().setProgress({ scaleLabel: sceneScale });
        });
      }
      if (currentBlk) {
        const fillEl = barFillRefs.current.get(currentBlk.key);
        if (fillEl) {
          fillEl.style.width = `${(85 + 15 * safeU).toFixed(1)}%`;
        }
      }
      return;
    }

    if (eng.phase === "narrate") {
      if (front.p < 1) {
        applyDrawProgress(front, 1, null);
        front.drawStart = eng.vt - eng.drawDurationS;
      }
      front.svg.style.strokeOpacity = "1";
      clearStepRevealHighlights(front, styles.cue);
      for (const l of front.labels) {
        l.g.style.opacity = "1";
      }
      if (eng.layerTransitionMode !== null) {
        applyLayerTransitionFrame(
          eng.layerTransitionMode,
          eng.outgoingLayerEl,
          front.layer,
          1
        );
        if (eng.outgoingLayerEl) {
          eng.outgoingLayerEl.replaceChildren();
          eng.outgoingLayerEl.style.opacity = "0";
          eng.outgoingLayerEl.style.transform = "none";
        }
        front.layer.style.opacity = "1";
        front.layer.style.transform = "none";
        eng.layerTransitionMode = null;
        eng.outgoingLayerEl = null;
      }
      if (front.arriveStart !== null && stageRef.current) {
        front.arriveStart = null;
        front.layer.style.transform = "none";
        stageRef.current.style.background = rgbString(front.bgTo);
      }
      markSceneSettled(true);
    }
  }, [getSceneForBlock, markSceneSettled, withInternalStore]);

  const syncClockAndAudio = useCallback(
    (overrideStatus?: PlayerStatus) => {
      const eng = engineRef.current;
      const st = overrideStatus ?? usePlayerStore.getState().status;
      const canRun =
        eng.started &&
        !eng.ended &&
        eng.phase !== "building" &&
        eng.phase !== "waiting_next" &&
        eng.phase !== "ended" &&
        isClockActiveForStatus(st);

      eng.targetSpeed = canRun ? 1 : 0;
      if (!canRun && !isClockActiveForStatus(st)) {
        stabilizePausedStage();
      }
      if (sandboxCtrlRef.current) {
        if (canRun && eng.phase === "narrate") {
          sandboxCtrlRef.current.play();
        } else {
          sandboxCtrlRef.current.pause();
        }
      }
      if (eng.audio) {
        eng.audio.muted = mutedRef.current;
        const gateVisible =
          typeof document !== "undefined" &&
          Boolean(document.querySelector('[data-testid="start-gate"]'));
        if (!gateVisible && canRun && eng.phase === "narrate") {
          try {
            const p = eng.audio.play();
            if (p && typeof p.catch === "function") {
              void p.catch(() => {});
            }
          } catch {
            // Ignore autoplay / jsdom errors
          }
        } else {
          try {
            eng.audio.pause();
          } catch {
            // Ignore pause errors
          }
        }
      }
      sfxRef.current?.syncState(canRun, mutedRef.current);
      if (canRun) {
        clearHotLabel();
        closeInfoCard();
      }
    },
    [clearHotLabel, closeInfoCard, isClockActiveForStatus, stabilizePausedStage]
  );

  const findPartInfo = useCallback(
    (slug: string, blk: QueueBlock | undefined): ScenePart | null => {
      const scene = getSceneForBlock(blk);
      const fromScene = scene?.parts.find((p) => p.part_key === slug);
      if (fromScene) return fromScene;
      return (
        lessonRef.current?.parts.find(
          (p) => p.part_key === slug && (!scene || p.scene_idx === scene.idx)
        ) ??
        lessonRef.current?.parts.find((p) => p.part_key === slug) ??
        null
      );
    },
    [getSceneForBlock]
  );

  const startNarrationAudio = useCallback(
    (manifest: SegmentManifest, offsetSec = 0) => {
      stopNarrationAudio();
      if (!manifest.audio || typeof Audio === "undefined") return;
      try {
        const audio = acquireNarrationAudio(manifest.audio, {
          channel: "narration",
          muted: mutedRef.current,
          offsetSec,
        });
        if (!audio) return;
        engineRef.current.audio = audio;
        const st = usePlayerStore.getState().status;
        const gateVisible =
          typeof document !== "undefined" &&
          Boolean(document.querySelector('[data-testid="start-gate"]'));
        if (
          !gateVisible &&
          engineRef.current.started &&
          !engineRef.current.ended &&
          isClockActiveForStatus(st)
        ) {
          const p = audio.play();
          if (p && typeof p.catch === "function") {
            void p.catch(() => {});
          }
        }
      } catch {
        engineRef.current.audio = null;
      }
    },
    [isClockActiveForStatus, stopNarrationAudio]
  );

  const shouldZoomDiveAfter = useCallback(
    (
      currBlk: QueueBlock | undefined,
      nextBlk: QueueBlock | undefined,
      front: SceneSvgRuntime | null
    ): {
      dive: boolean;
      fallbackMode: Exclude<CameraTransition, "zoom_dive">;
    } => {
      if (!currBlk?.manifest || !nextBlk || nextBlk.isBonus || !front) {
        return { dive: false, fallbackMode: "fade" };
      }
      const scene = getSceneForBlock(currBlk);
      const resolved = resolveEffectiveCameraTransition(
        front,
        currBlk.manifest.camera,
        scene?.dive_into
      );
      const rawCamera = currBlk.manifest.camera as {
        dive_at_end?: boolean;
        transition?: string | null;
      };
      const wantsEndDive =
        Boolean(rawCamera.dive_at_end) ||
        rawCamera.transition?.trim().toLowerCase() === "zoom_dive";

      if (
        resolved.effective === "zoom_dive" &&
        wantsEndDive &&
        nextBlk.scene !== currBlk.scene
      ) {
        return { dive: true, fallbackMode: "step_reveal" };
      }

      return {
        dive: false,
        fallbackMode:
          resolved.effective === "zoom_dive" ? "step_reveal" : resolved.effective,
      };
    },
    [getSceneForBlock]
  );

  const enterBlock = useCallback(
    async (
      queueIdx: number,
      options: {
        localOffsetSec?: number;
        skipTitleCard?: boolean;
        fromDiveRgb?: [number, number, number] | null;
        transitionMode?: Exclude<CameraTransition, "zoom_dive"> | null;
        autoStatus?: PlayerStatus;
      } = {}
    ) => {
      const eng = engineRef.current;

      // Flush any deferred animation hot-swaps strictly at segment boundaries (#107 Goal 3)
      const flushed = flushDeferredHotSwaps(queueRef.current);
      if (flushed.swappedKeys.length > 0) {
        queueRef.current = flushed.state;
        setQueueState(flushed.state);
      }

      const blocks = queueRef.current.blocks;
      const blk = blocks[queueIdx];
      if (!blk) {
        if (!canFinishLessonQueue(queueRef.current, -1)) {
          eng.phase = "waiting_next";
          eng.waitingForIdx = Math.max(0, queueIdx);
          eng.targetSpeed = 0;
          stopNarrationAudio();
          sandboxCtrlRef.current?.pause();
          setWaitingNext(true);
        }
        return;
      }

      if (blk.status !== "ready" || !blk.manifest) {
        eng.phase = "waiting_next";
        eng.waitingForIdx = queueIdx;
        eng.targetSpeed = 0;
        stopNarrationAudio();
        sandboxCtrlRef.current?.pause();
        setWaitingNext(true);
        return;
      }

      setWaitingNext(false);
      setWaitingBranchPart(null);
      setSvgError(null);

      // Show a short "Bonus level" title card before the first segment of a bonus explainer
      if (
        blk.isBonus &&
        blk.bonusMeta &&
        blk.bonusMeta.segmentPos === 0 &&
        !options.skipTitleCard &&
        (options.localOffsetSec ?? 0) === 0
      ) {
        eng.started = true;
        eng.ended = false;
        setHasStarted(true);
        eng.queueIdx = queueIdx;
        eng.currentBlockKey = blk.key;
        eng.phase = "title_card";
        eng.titleCardStartVt = eng.vt;
        eng.titleCardDurationS = BONUS_TITLE_CARD_DURATION_S;
        eng.titleCardTargetIdx = queueIdx;
        stopNarrationAudio();
        setActiveBlockIdx(queueIdx);
        setBonusTitleCard({
          title: blk.bonusMeta.title,
          reason: blk.bonusMeta.reason,
          jobId: blk.bonusMeta.jobId,
        });

        withInternalStore(() => {
          const st = usePlayerStore.getState();
          if (st.status !== "branch") {
            st.startBranch(blk.bonusMeta?.partKey ?? blk.bonusMeta?.jobId ?? "bonus");
          }
        });
        syncClockAndAudio("branch");
        return;
      }

      setBonusTitleCard(null);
      const manifest = blk.manifest;
      const scene = getSceneForBlock(blk);
      const targetPart =
        normalizePartSlug(manifest.camera.push_to) ?? scene?.dive_into ?? null;
      const nextBlk = blocks[queueIdx + 1];
      const hasDiveDoor = Boolean(
        manifest.camera.dive_at_end &&
          nextBlk &&
          (nextBlk.isBonus !== blk.isBonus || nextBlk.scene !== blk.scene)
      );

      const offsetSec = Math.max(0, options.localOffsetSec ?? 0);
      const durS = Math.max(1, (manifest.duration_ms || 8000) / 1000);
      const drawDurS = Math.min(DRAW_DURATION_S, durS * 0.68);

      eng.started = true;
      eng.ended = false;
      setHasStarted(true);
      eng.queueIdx = queueIdx;
      eng.currentBlockKey = blk.key;
      eng.phase = "narrate";
      eng.blockStartVt = eng.vt - offsetSec;
      eng.blockDurationS = durS;
      eng.drawDurationS = drawDurS;
      eng.pendingCheckpoint = null;
      setActiveBlockIdx(queueIdx);

      const nextStatus: PlayerStatus =
        options.autoStatus ?? (blk.isBonus ? "branch" : "playing");

      withInternalStore(() => {
        const store = usePlayerStore.getState();
        const absTime = getBlockStartTimeSec(blocks, queueIdx) + offsetSec;
        const scaleLabel =
          scene?.scale ??
          (blk.isBonus ? "Bonus" : store.scaleLabel || "1.7 m");
        eng.lastScaleLabel = scaleLabel;
        store.setProgress({
          currentTime: absTime,
          segmentIndex: blk.mainIdx ?? queueIdx,
          sceneIndex: blk.isBonus ? store.sceneIndex : blk.scene,
          totalScenes: Math.max(
            1,
            Object.keys(queueRef.current.scenesByIdx).length ||
              lessonRef.current?.scenes.length ||
              6
          ),
          scaleLabel,
        });
        if (nextStatus === "branch") {
          if (store.status !== "branch") {
            store.startBranch(
              blk.bonusMeta?.partKey ?? blk.bonusMeta?.jobId ?? "bonus"
            );
          }
        } else if (nextStatus === "playing") {
          if (store.status !== "playing") {
            store.play();
          }
        } else if (store.status !== nextStatus) {
          store.setStatus(nextStatus);
        }
      });

      const mountSeq = ++eng.mountSeq;

      // Reuse already-mounted SVG when consecutive segments share the exact same SVG (no dive!)
      if (
        !options.fromDiveRgb &&
        eng.front &&
        eng.front.svgUrl === manifest.svg
      ) {
        const resolvedReuse = resolveEffectiveCameraTransition(
          eng.front,
          manifest.camera,
          scene?.dive_into
        );
        eng.activeTransition = resolvedReuse.effective;
        setActiveTransitionAttr(resolvedReuse.effective);
        updateSceneTarget(
          eng.front,
          targetPart,
          hasDiveDoor && resolvedReuse.effective === "zoom_dive",
          styles.ring
        );
        clearStepRevealHighlights(eng.front, styles.cue);
        eng.front.svg.style.strokeOpacity = "1";
        for (const l of eng.front.labels) {
          l.g.style.opacity = "1";
        }
        applyCameraDrift(eng.front, 1);
        if (stageRef.current) {
          stageRef.current.style.background = rgbString(PAPER_RGB);
        }
        const cachedRawSvg = svgMarkupCache.get(manifest.svg) ?? null;
        activateSandboxAnimationIfPresent(
          manifest,
          scene,
          cachedRawSvg,
          eng.front,
          offsetSec,
          isClockActiveForStatus(nextStatus),
          mountSeq
        );
        markSceneSettled(eng.front.p >= 1 && eng.front.arriveStart === null);
        startNarrationAudio(manifest, offsetSec);
        syncClockAndAudio(nextStatus);
        return;
      }

      markSceneSettled(false);
      const rawSvg = await fetchSvgMarkup(manifest.svg);
      if (mountSeq !== eng.mountSeq) return;

      // Respect any play / pause / voice / checkpoint that arrived while awaiting SVG fetch
      const liveStatus = usePlayerStore.getState().status;
      const effectiveStatus =
        liveStatus === "building" ? nextStatus : liveStatus;
      const isPausedAtMount = !isClockActiveForStatus(effectiveStatus);

      const stageEl = stageRef.current;
      const layerA = layerARef.current;
      const layerB = layerBRef.current;

      if (rawSvg && stageEl && layerA && layerB) {
        const requestedLayerTransition =
          !options.fromDiveRgb &&
          options.transitionMode &&
          eng.front !== null &&
          !isPausedAtMount &&
          !prefersReducedMotion()
            ? options.transitionMode
            : null;
        const swapLayers =
          Boolean(options.fromDiveRgb) || requestedLayerTransition !== null;
        const useB = swapLayers ? eng.activeLayer === "a" : false;
        const targetLayer = useB ? layerB : layerA;
        const prevLayer = useB ? layerA : layerB;

        if (options.fromDiveRgb) {
          eng.layerTransitionMode = null;
          eng.outgoingLayerEl = null;
          stageEl.style.background = rgbString(
            isPausedAtMount
              ? mixRgb(PAPER_RGB, options.fromDiveRgb, 0.13)
              : options.fromDiveRgb
          );
          prevLayer.replaceChildren();
          Object.assign(prevLayer.style, {
            zIndex: "1",
            opacity: "0",
            transform: "none",
            pointerEvents: "none",
          });
          Object.assign(targetLayer.style, {
            zIndex: "2",
            opacity: "1",
            transform: isPausedAtMount ? "none" : "scale(1.06)",
            transformOrigin: "50% 50%",
            pointerEvents: "auto",
          });
          eng.activeLayer = useB ? "b" : "a";
        } else if (requestedLayerTransition) {
          stageEl.style.background = rgbString(PAPER_RGB);
          Object.assign(prevLayer.style, {
            zIndex: "1",
            opacity: "1",
            transform: "none",
            pointerEvents: "none",
          });
          Object.assign(targetLayer.style, {
            zIndex: "2",
            opacity: "0",
            transform: "none",
            pointerEvents: "auto",
          });
          eng.activeLayer = useB ? "b" : "a";
          eng.layerTransitionMode = requestedLayerTransition;
          eng.layerTransitionStartVt = eng.vt;
          eng.layerTransitionDurationS = getTransitionDurationSec(
            requestedLayerTransition
          );
          eng.outgoingLayerEl = prevLayer;
          applyLayerTransitionFrame(
            requestedLayerTransition,
            prevLayer,
            targetLayer,
            0
          );
        } else {
          eng.layerTransitionMode = null;
          eng.outgoingLayerEl = null;
          stageEl.style.background = rgbString(PAPER_RGB);
          layerB.replaceChildren();
          Object.assign(layerB.style, {
            zIndex: "1",
            opacity: "0",
            transform: "none",
            pointerEvents: "none",
          });
          Object.assign(layerA.style, {
            zIndex: "2",
            opacity: "1",
            transform: "none",
            pointerEvents: "auto",
          });
          eng.activeLayer = "a";
        }

        try {
          const rt = mountSceneSvg(rawSvg, manifest.svg, targetLayer, {
            targetPartSlug: targetPart,
            hasDiveDoor,
            alreadyDrawn:
              isPausedAtMount ||
              offsetSec >= drawDurS ||
              requestedLayerTransition === "morph" ||
              requestedLayerTransition === "pan",
            ringClassName: styles.ring,
          });
          rt.svg.setAttribute("data-stage-svg", "true");
          const resolvedMountCam = resolveEffectiveCameraTransition(
            rt,
            manifest.camera,
            scene?.dive_into
          );
          eng.activeTransition = resolvedMountCam.effective;
          setActiveTransitionAttr(resolvedMountCam.effective);
          if (resolvedMountCam.effective !== "zoom_dive" && rt.door?.ring) {
            rt.door.ring.remove();
            rt.door.ring = undefined;
            rt.door = null;
          }
          rt.drawStart =
            isPausedAtMount ||
            requestedLayerTransition === "morph" ||
            requestedLayerTransition === "pan"
              ? eng.vt - drawDurS
              : eng.vt - offsetSec;
          if (options.fromDiveRgb && !isPausedAtMount) {
            rt.arriveStart = eng.vt;
            rt.bgFrom = [...options.fromDiveRgb];
            rt.bgTo = mixRgb(PAPER_RGB, options.fromDiveRgb, 0.13);
          } else {
            rt.arriveStart = null;
          }
          eng.front = rt;
          if (!isPausedAtMount && offsetSec > 0 && rt.p < 1) {
            applyDrawProgress(rt, clamp(offsetSec / Math.max(0.1, drawDurS)), null);
          }
          activateSandboxAnimationIfPresent(
            manifest,
            scene,
            rawSvg,
            rt,
            offsetSec,
            !isPausedAtMount,
            mountSeq
          );
          markSceneSettled(
            rt.p >= 1 &&
              rt.arriveStart === null &&
              eng.layerTransitionMode === null
          );
        } catch {
          teardownSandboxAnimation();
          setSvgError("Unable to render sanitized vector art for this scene.");
        }
      } else if (!rawSvg) {
        teardownSandboxAnimation();
        if (stageEl) {
          stageEl.style.background = rgbString(PAPER_RGB);
        }
        eng.front = null;
        setSvgError(null);
      }

      startNarrationAudio(manifest, offsetSec);
      syncClockAndAudio(effectiveStatus);
    },
    [
      activateSandboxAnimationIfPresent,
      getSceneForBlock,
      isClockActiveForStatus,
      markSceneSettled,
      startNarrationAudio,
      stopNarrationAudio,
      syncClockAndAudio,
      teardownSandboxAnimation,
      withInternalStore,
    ]
  );

  const findNextPlayableIndex = useCallback(
    (afterIdx: number): number => {
      const blocks = queueRef.current.blocks;
      const watched = engineRef.current.watchedBonusJobIds;
      let idx = afterIdx + 1;
      while (idx < blocks.length) {
        const candidate = blocks[idx];
        if (
          candidate.isBonus &&
          candidate.bonusMeta &&
          watched.has(candidate.bonusMeta.jobId)
        ) {
          idx += 1;
          continue;
        }
        return idx;
      }
      return -1;
    },
    []
  );

  const finishLesson = useCallback(() => {
    const eng = engineRef.current;
    eng.ended = true;
    eng.phase = "ended";
    eng.targetSpeed = 0;
    stopNarrationAudio();
    teardownSandboxAnimation();
    closeHowItWasMade();
    withInternalStore(() => {
      usePlayerStore.getState().setStatus("ended");
    });
    syncClockAndAudio("ended");
  }, [
    stopNarrationAudio,
    syncClockAndAudio,
    teardownSandboxAnimation,
    withInternalStore,
  ]);

  const enterWaitingForNextBlock = useCallback(
    (waitingIdx: number) => {
      const eng = engineRef.current;
      eng.phase = "waiting_next";
      eng.waitingForIdx =
        waitingIdx >= 0 ? waitingIdx : queueRef.current.blocks.length;
      eng.targetSpeed = 0;
      stopNarrationAudio();
      sandboxCtrlRef.current?.pause();
      setWaitingNext(true);
    },
    [stopNarrationAudio]
  );

  const startDiveTo = useCallback(
    (nextIdx: number) => {
      const eng = engineRef.current;
      const front = eng.front;
      const blocks = queueRef.current.blocks;
      const currBlk = blocks[eng.queueIdx];
      const nextBlk = blocks[nextIdx];
      if (!nextBlk || nextBlk.status !== "ready" || !nextBlk.manifest) {
        enterWaitingForNextBlock(nextIdx);
        return;
      }

      if (!front) {
        void enterBlock(nextIdx);
        return;
      }

      const decision = shouldZoomDiveAfter(currBlk, nextBlk, front);
      if (!decision.dive) {
        void enterBlock(nextIdx, { transitionMode: decision.fallbackMode });
        return;
      }

      stopNarrationAudio();
      teardownSandboxAnimation();
      markSceneSettled(false);
      eng.phase = "dive";
      eng.diveStartVt = eng.vt;
      eng.diveFromZ = front.z;
      eng.diveFromVb = [...front.currentVb];
      eng.diveNextIdx = nextIdx;
      applyDrawProgress(front, 1, null);

      const clientPt = svgPointToClient(front.svg, front.anchor.x, front.anchor.y);
      eng.divePartRgb = clientPt
        ? samplePartColor(front, clientPt.x, clientPt.y)
        : [...PAPER_RGB];

      lockNonScalingStrokes(front);
      sfxRef.current?.whoosh(DIVE_DURATION_S, mutedRef.current);

      withInternalStore(() => {
        usePlayerStore.getState().setStatus("diving");
      });
      syncClockAndAudio("diving");
    },
    [
      enterBlock,
      enterWaitingForNextBlock,
      markSceneSettled,
      shouldZoomDiveAfter,
      stopNarrationAudio,
      syncClockAndAudio,
      teardownSandboxAnimation,
      withInternalStore,
    ]
  );

  const advanceAfterCurrentBlock = useCallback(() => {
    const eng = engineRef.current;
    const blocks = queueRef.current.blocks;
    const currentBlk = blocks[eng.queueIdx];
    if (!currentBlk) {
      if (canFinishLessonQueue(queueRef.current, -1)) {
        finishLesson();
      } else {
        enterWaitingForNextBlock(Math.max(0, eng.queueIdx));
      }
      return;
    }

    // Check if we just finished a bonus explainer's last segment
    if (currentBlk.isBonus && currentBlk.bonusMeta) {
      const isLastBonusSeg =
        currentBlk.bonusMeta.segmentPos >= currentBlk.bonusMeta.segmentTotal - 1;
      if (isLastBonusSeg) {
        eng.watchedBonusJobIds.add(currentBlk.bonusMeta.jobId);
        setWatchedBonusIds(Array.from(eng.watchedBonusJobIds));
        // If entered via "Watch now", return to the exact saved moment!
        if (eng.returnPoint) {
          const rp = eng.returnPoint;
          eng.returnPoint = null;
          const returnIdx = blocks.findIndex((b) => b.key === rp.blockKey);
          if (returnIdx !== -1) {
            void enterBlock(returnIdx, {
              localOffsetSec: rp.localTimeSec,
              skipTitleCard: true,
              autoStatus: rp.wasPlaying ? "playing" : "paused",
            });
            return;
          }
        }
      }
    }

    // Checkpoints trigger after the designated main-story segment finishes
    if (
      !currentBlk.isBonus &&
      currentBlk.mainIdx !== null &&
      flagsRef.current.FLAG_QUIZ
    ) {
      const cp = queueRef.current.checkpoints.find(
        (c) =>
          c.after_segment === currentBlk.mainIdx &&
          !eng.passedQuizIds.has(c.quiz_id)
      );
      if (cp) {
        if (eng.front) applyDrawProgress(eng.front, 1, null);
        stopNarrationAudio();
        eng.pendingCheckpoint = cp;
        eng.targetSpeed = 0;
        withInternalStore(() => {
          usePlayerStore.getState().enterQuiz(cp.quiz_id);
        });
        syncClockAndAudio("quiz");
        return;
      }
    }

    const nextIdx = findNextPlayableIndex(eng.queueIdx);
    if (nextIdx === -1) {
      if (canFinishLessonQueue(queueRef.current, -1)) {
        finishLesson();
      } else {
        enterWaitingForNextBlock(blocks.length);
      }
      return;
    }

    const nextBlk = blocks[nextIdx];
    if (nextBlk.status !== "ready" || !nextBlk.manifest) {
      enterWaitingForNextBlock(nextIdx);
      return;
    }

    const decision = shouldZoomDiveAfter(currentBlk, nextBlk, eng.front);
    if (decision.dive && eng.front) {
      startDiveTo(nextIdx);
    } else {
      void enterBlock(nextIdx, { transitionMode: decision.fallbackMode });
    }
  }, [
    enterBlock,
    enterWaitingForNextBlock,
    findNextPlayableIndex,
    finishLesson,
    shouldZoomDiveAfter,
    startDiveTo,
    stopNarrationAudio,
    syncClockAndAudio,
    withInternalStore,
  ]);

  const launchBonusWatchNow = useCallback(
    (jobId: string, firstBlockKey?: string) => {
      const eng = engineRef.current;
      const blocks = queueRef.current.blocks;
      const targetIdx = blocks.findIndex(
        (b) =>
          (firstBlockKey && b.key === firstBlockKey) ||
          (b.isBonus && b.bonusMeta?.jobId === jobId && b.bonusMeta.segmentPos === 0)
      );
      if (targetIdx === -1) return;

      const currentBlk = blocks[eng.queueIdx];
      const st = usePlayerStore.getState().status;
      if (currentBlk && !currentBlk.isBonus && !eng.returnPoint) {
        const localElapsed =
          eng.phase === "narrate"
            ? clamp(eng.vt - eng.blockStartVt, 0, Math.max(0, eng.blockDurationS - 0.5))
            : 0;
        eng.returnPoint = {
          blockKey: currentBlk.key,
          localTimeSec: localElapsed,
          wasPlaying: st === "playing" || st === "diving" || st === "paused",
        };
      }

      setBonusToast(null);
      armHoverSoon();
      void enterBlock(targetIdx, { skipTitleCard: false, autoStatus: "branch" });
    },
    [armHoverSoon, enterBlock]
  );

  // ── Load lesson + subscribe to progressive realtime events ─────────────────
  useEffect(() => {
    let mounted = true;
    const eng = createInitialEngine();
    engineRef.current = eng;
    sfxRef.current = new TheatreSfx();

    const simulateProgressive = isFixtureMode();
    const initialQueue = createInitialQueueState(null, { simulateProgressive });
    queueRef.current = initialQueue;
    setQueueState(initialQueue);
    setLesson(null);
    setHasStarted(false);
    setWatchedBonusIds([]);
    setActiveBlockIdx(0);
    setWaitingNext(false);
    setBonusTitleCard(null);
    setBonusToast(null);
    setTooltip(null);
    setInfoCard(null);
    setWaitingBranchPart(null);
    resetPlateProofStore();

    withInternalStore(() => {
      usePlayerStore.getState().setProgress({
        lessonId,
        currentTime: 0,
        segmentIndex: 0,
        sceneIndex: 0,
        buildProgress: 0,
      });
    });

    let buildTimingEndpointAvailable = !simulateProgressive;
    const syncBuildTimingIfBuilding = async (loaded: LessonResponse) => {
      if (
        !mounted ||
        simulateProgressive ||
        !buildTimingEndpointAvailable ||
        (loaded.status !== "queued" && loaded.status !== "building")
      ) {
        return null;
      }
      const timing = await fetchLessonBuildTiming(lessonId);
      if (!mounted) return null;
      if (timing === null) {
        buildTimingEndpointAvailable = false;
        return null;
      }
      const synced = syncServerBuildTimingToQueue(queueRef.current, timing);
      queueRef.current = synced;
      setQueueState(synced);
      return timing;
    };

    void getLesson(lessonId).then(async (loaded) => {
      if (!mounted) return;
      lessonRef.current = loaded;
      setLesson(loaded);

      // Merge lesson metadata without clobbering realtime events that may have already arrived
      const current = queueRef.current;
      const base = createInitialQueueState(loaded, { simulateProgressive });
      const mergedBlocks = base.blocks.map((b, idx) => {
        const existing = current.blocks.find(
          (eb) => !eb.isBonus && eb.mainIdx === idx
        );
        if (existing && (existing.status === "ready" || existing.status === "building")) {
          return existing;
        }
        return b;
      });
      const existingBonuses = current.blocks.filter((b) => b.isBonus);
      let merged: ProgressiveQueueState = {
        ...base,
        blocks: [...mergedBlocks, ...existingBonuses],
        scenesByIdx: { ...base.scenesByIdx, ...current.scenesByIdx },
        lessonReady: base.lessonReady || current.lessonReady,
        noActiveJob: base.noActiveJob || current.noActiveJob,
        buildFailed: base.buildFailed || current.buildFailed,
        buildStartedAtMs: current.buildStartedAtMs ?? base.buildStartedAtMs,
        blocksStartedAtMs: current.blocksStartedAtMs ?? base.blocksStartedAtMs,
        clockMode: current.clockMode ?? base.clockMode,
        lastObservedTimeMs: current.lastObservedTimeMs ?? base.lastObservedTimeMs,
        buildPct: Math.max(base.buildPct, current.buildPct),
        buildMessage: current.buildPct > base.buildPct ? current.buildMessage : base.buildMessage,
        insertedBonusJobIds: current.insertedBonusJobIds,
        pendingToast: current.pendingToast,
      };
      queueRef.current = merged;
      setQueueState(merged);

      const timing = await syncBuildTimingIfBuilding(loaded);
      if (!mounted) return;
      if (timing) {
        merged = queueRef.current;
      }

      withInternalStore(() => {
        usePlayerStore.getState().setProgress({
          totalScenes: Math.max(1, loaded.scenes.length),
          scaleLabel: loaded.scenes[0]?.scale ?? "1.7 m",
          buildProgress: merged.buildPct,
        });
      });

      // Preload first SVG if already ready
      const firstReady = merged.blocks.find((b) => b.status === "ready" && b.manifest);
      if (firstReady?.manifest?.svg) {
        void fetchSvgMarkup(firstReady.manifest.svg);
      }

      if (!eng.started && shouldAutoStartPlayback(merged, bufferThresholdMs)) {
        void enterBlock(0, { autoStatus: "playing" });
      }
    });

    const applyTrustedRealtimeEvent = (event: RealtimeEvent) => {
      if (!mounted) return;
      const prevQueue = queueRef.current;
      const isPlayingActiveBlock =
        eng.started && !eng.ended && eng.phase === "narrate";
      const nextQueue = applyRealtimeEvent(prevQueue, event, eng.queueIdx, {
        isPlayingActiveBlock,
        nowMs: simulateProgressive ? undefined : Date.now(),
      });
      queueRef.current = nextQueue;

      // Re-align engine.queueIdx if an insertion shifted indices
      if (eng.currentBlockKey) {
        const updatedIdx = nextQueue.blocks.findIndex(
          (b) => b.key === eng.currentBlockKey
        );
        if (updatedIdx !== -1 && updatedIdx !== eng.queueIdx) {
          eng.queueIdx = updatedIdx;
          setActiveBlockIdx(updatedIdx);
        }
      }

      setQueueState(nextQueue);

      withInternalStore(() => {
        const sceneCount = Math.max(
          1,
          Object.keys(nextQueue.scenesByIdx).length ||
            lessonRef.current?.scenes.length ||
            6
        );
        usePlayerStore.getState().setProgress({
          buildProgress: nextQueue.buildPct,
          totalScenes: sceneCount,
        });
      });

      // Prefetch SVG assets as soon as segments become ready
      if (event.type === "segment.ready" && event.manifest.svg) {
        void fetchSvgMarkup(event.manifest.svg);
      } else if (event.type === "explainer.ready") {
        for (const seg of event.segments) {
          if (seg.svg) void fetchSvgMarkup(seg.svg);
        }
        if (
          nextQueue.pendingToast &&
          nextQueue.pendingToast.jobId === event.job_id
        ) {
          setBonusToast(nextQueue.pendingToast);
        }
        // If user was explicitly waiting for a requested branch, launch immediately
        if (usePlayerStore.getState().status === "branch" && !eng.front) {
          launchBonusWatchNow(event.job_id, nextQueue.pendingToast?.firstBlockKey);
          return;
        }
      }

      // Auto-start progressive playback once ≥ 15 s are ready (or lesson ready)
      if (!eng.started && shouldAutoStartPlayback(nextQueue, bufferThresholdMs)) {
        void enterBlock(0, { autoStatus: "playing" });
        return;
      }

      // Resume seamlessly if playback had caught up to a still-building block
      if (eng.phase === "waiting_next") {
        const resumeIdx =
          eng.waitingForIdx >= 0 &&
          eng.waitingForIdx < nextQueue.blocks.length &&
          eng.waitingForIdx > eng.queueIdx
            ? eng.waitingForIdx
            : findNextPlayableIndex(eng.queueIdx);

        if (resumeIdx !== -1) {
          eng.waitingForIdx = resumeIdx;
          const waitingBlk = nextQueue.blocks[resumeIdx];
          if (waitingBlk && waitingBlk.status === "ready" && waitingBlk.manifest) {
            const prevBlk = nextQueue.blocks[eng.queueIdx];
            const decision = shouldZoomDiveAfter(prevBlk, waitingBlk, eng.front);
            if (decision.dive && eng.front) {
              startDiveTo(resumeIdx);
            } else {
              void enterBlock(resumeIdx, {
                transitionMode: decision.fallbackMode,
              });
            }
          }
        } else if (canFinishLessonQueue(nextQueue, -1)) {
          setWaitingNext(false);
          finishLesson();
        }
      }
    };

    let hintRefetchInFlight = false;
    let hintRefetchPending = false;
    const refetchAuthoritativeLessonFromHint = () => {
      if (!mounted) return;
      if (hintRefetchInFlight) {
        hintRefetchPending = true;
        return;
      }
      hintRefetchInFlight = true;
      void getLesson(lessonId)
        .then(async (loaded) => {
          if (!mounted) return;
          lessonRef.current = loaded;
          setLesson(loaded);

          const timing = await syncBuildTimingIfBuilding(loaded);
          if (!mounted) return;

          if (loaded.status === "ready") {
            if (loaded.scenes.length > 0 || loaded.segments.length > 0) {
              applyTrustedRealtimeEvent({
                type: "story.ready",
                title: loaded.title,
                segments: Math.max(1, loaded.segments.length),
                scenes: loaded.scenes.length,
              });
            }
          } else if (timing?.planned_total && timing.planned_total > 0) {
            applyTrustedRealtimeEvent({
              type: "story.ready",
              title: loaded.title,
              segments: timing.planned_total,
              scenes: Math.max(loaded.scenes.length, timing.planned_chapters?.length ?? 0),
            });
          } else if (loaded.scenes.length > 0 || loaded.segments.length > 0) {
            // Never shrink expected segments to partial `loaded.segments.length` while building!
            const safeExpected = Math.max(
              queueRef.current.totalExpectedSegments,
              loaded.scenes.length,
              loaded.segments.length + 1
            );
            applyTrustedRealtimeEvent({
              type: "story.ready",
              title: loaded.title,
              segments: safeExpected,
              scenes: loaded.scenes.length,
            });
          }

          for (const sc of loaded.scenes) {
            applyTrustedRealtimeEvent({ type: "scene.ready", idx: sc.idx, scene: sc });
          }
          for (const seg of loaded.segments) {
            if (seg.status === "ready") {
              applyTrustedRealtimeEvent({
                type: "segment.ready",
                idx: seg.idx,
                manifest: seg,
              });
            } else if (seg.status === "building") {
              applyTrustedRealtimeEvent({
                type: "segment.building",
                idx: seg.idx,
                scene: seg.scene,
              });
            }
          }
          if (loaded.status === "ready") {
            applyTrustedRealtimeEvent({
              type: "lesson.ready",
              lesson_id: loaded.id,
              segments_count: loaded.segments.length,
            });
          } else if (loaded.status === "failed") {
            applyTrustedRealtimeEvent({
              type: "job.failed",
              job_id: loaded.id,
              code: "BUILD_FAILED",
              message: "Build encountered an error.",
            });
          }
        })
        .catch(() => {})
        .finally(() => {
          hintRefetchInFlight = false;
          if (mounted && hintRefetchPending) {
            hintRefetchPending = false;
            refetchAuthoritativeLessonFromHint();
          }
        });
    };

    // Live-mode poll fallback ONLY once playback has started (or is waiting for next block)
    // and the lesson build is still active, so missed Realtime broadcasts never freeze playback.
    let livePollTimer: ReturnType<typeof setInterval> | null = null;
    if (!simulateProgressive) {
      livePollTimer = setInterval(() => {
        if (!mounted) return;
        const q = queueRef.current;
        if (q.lessonReady || q.noActiveJob || q.buildFailed) {
          if (livePollTimer) {
            clearInterval(livePollTimer);
            livePollTimer = null;
          }
          return;
        }
        if (eng.started || eng.phase === "waiting_next") {
          refetchAuthoritativeLessonFromHint();
        }
      }, 2500);
    }

    const handleRealtimeEvent = (rawEvent: RealtimeEvent) => {
      if (!mounted) return;
      const event =
        simulateProgressive &&
        typeof realtimeSpeedMultiplier === "number" &&
        realtimeSpeedMultiplier > 1 &&
        typeof rawEvent.at_ms === "number"
          ? {
              ...rawEvent,
              at_ms: Math.round(rawEvent.at_ms * realtimeSpeedMultiplier),
            }
          : rawEvent;
      if (isFixtureMode() || isAuthoritativeRealtimeEvent(event)) {
        applyTrustedRealtimeEvent(event);
        return;
      }

      // Untrusted live broadcast hint -> never render or run broadcast payload fields;
      // refetch authoritative data from the API instead.
      if (event.type === "explainer.ready" || event.type === "explainer.failed") {
        void fetchExplainerStatus(lessonId, event.job_id).then((statusRes) => {
          if (!mounted || !statusRes) return;
          const authEv = explainerStatusToEvent(lessonId, statusRes);
          if (authEv) applyTrustedRealtimeEvent(authEv);
        });
        return;
      }

      refetchAuthoritativeLessonFromHint();
    };

    const unsubscribe = subscribe(lessonId, handleRealtimeEvent, {
      speedMultiplier: realtimeSpeedMultiplier,
    });

    return () => {
      mounted = false;
      if (livePollTimer) {
        clearInterval(livePollTimer);
        livePollTimer = null;
      }
      unsubscribe();
      stopNarrationAudio();
      stopPartAudio();
      teardownSandboxAnimation();
      resetPlateProofStore();
      if (eng.armTimer) clearTimeout(eng.armTimer);
      if (eng.hoverGraceTimeout) clearTimeout(eng.hoverGraceTimeout);
      if (eng.hoverGraceInterval) clearInterval(eng.hoverGraceInterval);
      sfxRef.current?.dispose();
    };
  }, [
    bufferThresholdMs,
    enterBlock,
    findNextPlayableIndex,
    finishLesson,
    launchBonusWatchNow,
    lessonId,
    realtimeSpeedMultiplier,
    shouldZoomDiveAfter,
    startDiveTo,
    stopNarrationAudio,
    stopPartAudio,
    teardownSandboxAnimation,
    withInternalStore,
  ]);

  const cancelHoverListenGrace = useCallback((clearStore = true) => {
    const eng = engineRef.current;
    if (eng.hoverGraceTimeout !== null) {
      clearTimeout(eng.hoverGraceTimeout);
      eng.hoverGraceTimeout = null;
    }
    if (eng.hoverGraceInterval !== null) {
      clearInterval(eng.hoverGraceInterval);
      eng.hoverGraceInterval = null;
    }
    eng.hoverGraceDeadlineMs = null;
    if (clearStore && usePlayerStore.getState().hoverListenGraceMs !== null) {
      usePlayerStore.getState().setHoverListenGraceMs(null);
    }
  }, []);

  const resumeFromHover = useCallback(() => {
    const eng = engineRef.current;
    cancelHoverListenGrace();
    eng.hoverPaused = false;

    const store = usePlayerStore.getState();
    if (
      eng.userPaused ||
      store.status !== "paused" ||
      store.voiceEngagement === "engaged" ||
      store.keepListeningPinned ||
      store.voiceTypingFocused
    ) {
      return;
    }

    closeInfoCard();
    if (eng.preHoverStatus === "branch") {
      withInternalStore(() => {
        store.setStatus("branch");
      });
      syncClockAndAudio("branch");
    } else if (eng.preHoverStatus === "diving" && eng.phase === "dive") {
      withInternalStore(() => {
        store.setStatus("diving");
      });
      syncClockAndAudio("diving");
    } else {
      store.play();
    }
  }, [cancelHoverListenGrace, closeInfoCard, syncClockAndAudio, withInternalStore]);

  const startHoverListenGrace = useCallback(() => {
    const eng = engineRef.current;
    cancelHoverListenGrace(false);
    const deadline = Date.now() + HOVER_OUT_LISTEN_GRACE_MS;
    eng.hoverGraceDeadlineMs = deadline;
    usePlayerStore.getState().setHoverListenGraceMs(HOVER_OUT_LISTEN_GRACE_MS);

    const syncRemaining = () => {
      if (eng.hoverGraceDeadlineMs === null) return;
      const store = usePlayerStore.getState();
      if (
        eng.userPaused ||
        store.status !== "paused" ||
        store.voiceEngagement === "engaged" ||
        store.keepListeningPinned ||
        store.voiceTypingFocused
      ) {
        eng.hoverPaused = false;
        cancelHoverListenGrace();
        return;
      }
      const remaining = Math.max(0, eng.hoverGraceDeadlineMs - Date.now());
      if (remaining <= 0) {
        resumeFromHover();
        return;
      }
      const bucketMs =
        remaining <= HOVER_OUT_COUNTDOWN_WINDOW_MS
          ? Math.max(1, Math.ceil(remaining / 1000)) * 1000
          : HOVER_OUT_LISTEN_GRACE_MS;
      store.setHoverListenGraceMs(bucketMs);
    };

    eng.hoverGraceInterval = setInterval(syncRemaining, 200);
    eng.hoverGraceTimeout = setTimeout(() => {
      resumeFromHover();
    }, HOVER_OUT_LISTEN_GRACE_MS);
  }, [cancelHoverListenGrace, resumeFromHover]);

  // ── Subscribe to shared PlayerStore imperative events ──────────────────────
  useEffect(() => {
    const offPlay = playerEvents.on("play", () => {
      const eng = engineRef.current;
      cancelHoverListenGrace();
      if (eng.internalStoreAction) return;
      eng.userPaused = false;
      eng.hoverPaused = false;
      if (!eng.started) {
        armHoverSoon(250);
        const firstReadyIdx = queueRef.current.blocks.findIndex(
          (b) => b.status === "ready" && b.manifest
        );
        if (firstReadyIdx !== -1) {
          void enterBlock(firstReadyIdx, { autoStatus: "playing" });
        }
        return;
      }
      if (eng.ended) {
        eng.passedQuizIds.clear();
        eng.watchedBonusJobIds.clear();
        void enterBlock(0, { autoStatus: "playing" });
        return;
      }
      if (eng.phase === "dive") {
        withInternalStore(() => {
          usePlayerStore.getState().setStatus("diving");
        });
        syncClockAndAudio("diving");
        return;
      }
      syncClockAndAudio("playing");
    });

    const offPause = playerEvents.on("pause", ({ reason }) => {
      const eng = engineRef.current;
      if (eng.internalStoreAction) return;
      if (reason === "user") {
        eng.userPaused = true;
        cancelHoverListenGrace();
      }
      if (reason === "voice") {
        eng.hoverPaused = false;
        cancelHoverListenGrace();
      }
      syncClockAndAudio("paused");
    });

    const offState = playerEvents.on("stateChange", ({ next }) => {
      const eng = engineRef.current;
      if (next !== "paused") {
        cancelHoverListenGrace();
      }
      if (eng.internalStoreAction) return;
      if (next === "listening" || next === "answering" || next === "quiz") {
        // Voice or quiz took over; mouse-out must not resume automatically
        eng.hoverPaused = false;
      }
      syncClockAndAudio(next);
    });

    const offVoiceEngagement = playerEvents.on(
      "voiceEngagementChange",
      ({ next }) => {
        if (next === "engaged") {
          engineRef.current.hoverPaused = false;
          cancelHoverListenGrace();
        }
      }
    );

    const offKeepListening = playerEvents.on("keepListening", () => {
      engineRef.current.hoverPaused = false;
      cancelHoverListenGrace();
    });

    const offSelectPart = playerEvents.on("selectPart", ({ partKey }) => {
      if (partKey && engineRef.current.hoverGraceDeadlineMs !== null) {
        engineRef.current.hoverPaused = false;
        cancelHoverListenGrace();
      }
    });

    const offSeek = playerEvents.on("seek", ({ time, segmentIndex }) => {
      const eng = engineRef.current;
      if (eng.internalStoreAction) return;
      const target = resolveSeekTarget(
        queueRef.current.blocks,
        time,
        segmentIndex
      );
      const currentStatus = usePlayerStore.getState().status;
      const nextStatus: PlayerStatus =
        currentStatus === "paused" || currentStatus === "listening"
          ? "paused"
          : "playing";
      void enterBlock(target.queueIndex, {
        localOffsetSec: target.localTimeSec,
        skipTitleCard: true,
        autoStatus: nextStatus,
      });
    });

    const offExitQuiz = playerEvents.on("exitQuiz", (result) => {
      const eng = engineRef.current;
      if (eng.internalStoreAction) return;
      const pending = eng.pendingCheckpoint;
      eng.pendingCheckpoint = null;
      const answeredId =
        pending?.quiz_id ??
        ("quizId" in result && typeof result.quizId === "string"
          ? result.quizId
          : null);
      if (answeredId) {
        eng.passedQuizIds.add(answeredId);
      }

      if (
        result.correct === true ||
        (result.replayTime === undefined &&
          result.replaySegmentIndex === undefined)
      ) {
        // If the checkpoint interrupted an active dive, seamlessly finish that dive
        if (eng.phase === "dive" && eng.front) {
          withInternalStore(() => {
            usePlayerStore.getState().setStatus("diving");
          });
          syncClockAndAudio("diving");
          return;
        }
        // Advance past the checkpoint to the next block / dive / end
        const nextIdx = findNextPlayableIndex(eng.queueIdx);
        if (nextIdx === -1) {
          if (canFinishLessonQueue(queueRef.current, -1)) {
            finishLesson();
          } else {
            enterWaitingForNextBlock(queueRef.current.blocks.length);
          }
          return;
        }
        const blocks = queueRef.current.blocks;
        const curr = blocks[eng.queueIdx];
        const nextBlk = blocks[nextIdx];
        const decision = shouldZoomDiveAfter(curr, nextBlk, eng.front);
        if (decision.dive && nextBlk?.status === "ready" && eng.front) {
          startDiveTo(nextIdx);
        } else {
          void enterBlock(nextIdx, {
            autoStatus: "playing",
            transitionMode: decision.fallbackMode,
          });
        }
      }
      // Note: when replayTime/replaySegmentIndex IS provided (optional "Rewatch that part"),
      // player-store.ts emits `seek` right before `exitQuiz`, handled by `offSeek` above.
    });

    const offStartBranch = playerEvents.on("startBranch", ({ partKey }) => {
      const eng = engineRef.current;
      if (eng.internalStoreAction) return;
      const blocks = queueRef.current.blocks;
      const bonusBlock =
        blocks.find(
          (b) =>
            b.isBonus &&
            b.bonusMeta?.segmentPos === 0 &&
            b.bonusMeta.partKey === partKey
        ) ??
        blocks.find((b) => b.isBonus && b.bonusMeta?.segmentPos === 0);

      if (bonusBlock && bonusBlock.bonusMeta) {
        launchBonusWatchNow(bonusBlock.bonusMeta.jobId, bonusBlock.key);
      } else {
        stopNarrationAudio();
        eng.targetSpeed = 0;
        setWaitingBranchPart(partKey);
      }
    });

    const offEndBranch = playerEvents.on("endBranch", () => {
      const eng = engineRef.current;
      if (eng.internalStoreAction) return;
      setWaitingBranchPart(null);
      setBonusTitleCard(null);
      if (eng.returnPoint) {
        const rp = eng.returnPoint;
        eng.returnPoint = null;
        const returnIdx = queueRef.current.blocks.findIndex(
          (b) => b.key === rp.blockKey
        );
        if (returnIdx !== -1) {
          void enterBlock(returnIdx, {
            localOffsetSec: rp.localTimeSec,
            skipTitleCard: true,
            autoStatus: "paused",
          });
          return;
        }
      }
      syncClockAndAudio("paused");
    });

    return () => {
      offPlay();
      offPause();
      offState();
      offVoiceEngagement();
      offKeepListening();
      offSelectPart();
      offSeek();
      offExitQuiz();
      offStartBranch();
      offEndBranch();
    };
  }, [
    armHoverSoon,
    cancelHoverListenGrace,
    enterBlock,
    enterWaitingForNextBlock,
    findNextPlayableIndex,
    finishLesson,
    launchBonusWatchNow,
    shouldZoomDiveAfter,
    startDiveTo,
    stopNarrationAudio,
    syncClockAndAudio,
    withInternalStore,
  ]);

  // ── 60 fps Master Theatre Clock (`requestAnimationFrame`) ──────────────────
  useEffect(() => {
    let rafId = 0;
    let lastNow = performance.now();

    const frame = (now: number) => {
      const dt = Math.min(0.05, Math.max(0, (now - lastNow) / 1000));
      lastNow = now;

      const eng = engineRef.current;
      eng.speed += (eng.targetSpeed - eng.speed) * Math.min(1, dt * 12);
      if (eng.speed < 0.002 && eng.targetSpeed === 0) {
        eng.speed = 0;
      }
      eng.vt += dt * eng.speed;

      const blocks = queueRef.current.blocks;
      const currentBlk = blocks[eng.queueIdx];

      if (eng.phase === "title_card") {
        const elapsed = eng.vt - eng.titleCardStartVt;
        if (elapsed >= eng.titleCardDurationS) {
          const targetIdx = eng.titleCardTargetIdx;
          eng.phase = "narrate";
          void enterBlock(targetIdx, {
            skipTitleCard: true,
            autoStatus: "branch",
          });
        }
      } else if (eng.phase === "narrate" && currentBlk?.manifest) {
        const manifest = currentBlk.manifest;
        const elapsed = Math.max(0, eng.vt - eng.blockStartVt);
        const u = clamp(elapsed / Math.max(0.2, eng.blockDurationS));

        if (eng.front) {
          // 1. Stroke draw-on
          const drawP = clamp(
            (eng.vt - eng.front.drawStart) / Math.max(0.2, eng.drawDurationS)
          );
          applyDrawProgress(eng.front, drawP, (freq) => {
            sfxRef.current?.tick(freq, mutedRef.current);
          });

          // 2a. Between-plate layer transition (fade / morph / pan / step_reveal)
          if (eng.layerTransitionMode !== null) {
            const tu = clamp(
              (eng.vt - eng.layerTransitionStartVt) /
                Math.max(0.15, eng.layerTransitionDurationS)
            );
            applyLayerTransitionFrame(
              eng.layerTransitionMode,
              eng.outgoingLayerEl,
              eng.front.layer,
              tu
            );
            if (tu >= 1) {
              if (eng.outgoingLayerEl) {
                eng.outgoingLayerEl.replaceChildren();
                eng.outgoingLayerEl.style.opacity = "0";
                eng.outgoingLayerEl.style.transform = "none";
              }
              eng.front.layer.style.opacity = "1";
              eng.front.layer.style.transform = "none";
              eng.layerTransitionMode = null;
              eng.outgoingLayerEl = null;
            }
          }

          // 2b. Arrival settle animation after dive
          if (eng.front.arriveStart !== null && stageRef.current) {
            const a = clamp((eng.vt - eng.front.arriveStart) / 1.5);
            const easeOut = 1 - Math.pow(1 - a, 3);
            eng.front.layer.style.transform =
              a < 1 ? `scale(${1.06 - 0.06 * easeOut})` : "none";
            stageRef.current.style.background = rgbString(
              mixRgb(eng.front.bgFrom, eng.front.bgTo, easeOut)
            );
            if (a >= 1) {
              eng.front.arriveStart = null;
            }
          }

          if (
            drawP >= 1 &&
            eng.front.arriveStart === null &&
            eng.layerTransitionMode === null
          ) {
            markSceneSettled(true);
          }

          // 3. Content-aware camera movement & part/term reveals (#107 Goal 4)
          const activeScene = getSceneForBlock(currentBlk);
          if (eng.activeTransition === "step_reveal") {
            applyStepRevealProgress(eng.front, u, styles.cue);
          } else if (eng.activeTransition === "pan") {
            applyCameraPan(eng.front, u);
          } else {
            const targetZoom = manifest.camera.zoom ?? DEFAULT_DRIFT_ZOOM;
            const allowPush = canPushCameraTowardTarget(
              eng.front,
              manifest.camera,
              activeScene?.dive_into
            );
            if (allowPush && targetZoom > 1.005) {
              const push = clamp((u - 0.5) / 0.5);
              const smooth = push * push * (3 - 2 * push);
              applyCameraDrift(eng.front, 1 + (targetZoom - 1) * smooth);
            } else if (eng.front.z !== 1) {
              applyCameraDrift(eng.front, 1);
            }
          }

          // 4. Narration-timed part highlights (when not in step_reveal mode)
          if (
            eng.activeTransition !== "step_reveal" &&
            manifest.highlights &&
            manifest.highlights.length > 0
          ) {
            applyTimedHighlights(
              eng.front,
              manifest.highlights,
              elapsed * 1000,
              styles.cue
            );
          }
        }

        // 5. Subtitle cue & current-word highlight (direct DOM update, zero React re-renders)
        syncCaptionDom(elapsed * 1000);

        // 6. Active timeline block progress bar
        const fillEl = barFillRefs.current.get(currentBlk.key);
        if (fillEl) {
          const hasDive = Boolean(manifest.camera.dive_at_end);
          const pct = (hasDive ? u * 0.85 : u) * 100;
          fillEl.style.width = `${pct.toFixed(1)}%`;
        }

        // 7. Throttled store currentTime sync (~10 Hz)
        if (now - eng.lastStoreSyncMs >= 100) {
          eng.lastStoreSyncMs = now;
          const absTime =
            getBlockStartTimeSec(blocks, eng.queueIdx) + elapsed;
          withInternalStore(() => {
            usePlayerStore.getState().setProgress({ currentTime: absTime });
          });
        }

        // 8. End of segment
        if (elapsed >= eng.blockDurationS) {
          advanceAfterCurrentBlock();
        }
      } else if (eng.phase === "dive" && eng.front) {
        const liveStatus = usePlayerStore.getState().status;
        if (!isClockActiveForStatus(liveStatus)) {
          // Paused / listening / answering / quiz mid-dive: keep the readable
          // part frame stabilized on stage (never coast into a blank frame).
          rafId = window.requestAnimationFrame(frame);
          return;
        }

        const rawU = (eng.vt - eng.diveStartVt) / DIVE_DURATION_S;
        const { u, k } = applyDiveFrame(
          eng.front,
          eng.diveFromVb,
          eng.diveFromZ,
          rawU,
          { paused: false }
        );

        // Logarithmic scale altimeter update in HUD
        const fromScene = getSceneForBlock(currentBlk);
        const toScene = getSceneForBlock(blocks[eng.diveNextIdx]);
        const nextScale = interpolateScaleLabel(
          fromScene?.scale,
          toScene?.scale,
          k
        );
        if (nextScale && nextScale !== eng.lastScaleLabel) {
          eng.lastScaleLabel = nextScale;
          withInternalStore(() => {
            usePlayerStore.getState().setProgress({ scaleLabel: nextScale });
          });
        }

        if (currentBlk) {
          const fillEl = barFillRefs.current.get(currentBlk.key);
          if (fillEl) {
            fillEl.style.width = `${(85 + 15 * u).toFixed(1)}%`;
          }
        }

        if (u >= 1) {
          const targetIdx = eng.diveNextIdx;
          const partRgb = eng.divePartRgb;
          eng.phase = "narrate";
          void enterBlock(targetIdx, { fromDiveRgb: partRgb });
        }
      }

      rafId = window.requestAnimationFrame(frame);
    };

    rafId = window.requestAnimationFrame(frame);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [
    advanceAfterCurrentBlock,
    enterBlock,
    getSceneForBlock,
    isClockActiveForStatus,
    markSceneSettled,
    syncCaptionDom,
    withInternalStore,
  ]);

  // ── Keyboard shortcuts (Space pause/play, ArrowRight dive, Escape close) ───
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeInfoCard();
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.tagName === "BUTTON" ||
          target.isContentEditable ||
          target.getAttribute?.("contenteditable") === "" ||
          target.getAttribute?.("contenteditable") === "true" ||
          target.getAttribute?.("contenteditable") === "plaintext-only" ||
          Boolean(
            target.closest?.(
              'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'
            )
          ))
      ) {
        return;
      }
      const eng = engineRef.current;
      if (!eng.started || eng.ended) return;

      if (e.code === "Space") {
        e.preventDefault();
        const st = usePlayerStore.getState();
        if (
          st.status === "playing" ||
          st.status === "branch" ||
          st.status === "diving"
        ) {
          eng.userPaused = true;
          st.pause("user");
        } else if (
          st.status === "paused" ||
          st.status === "listening" ||
          st.status === "answering"
        ) {
          cancelHoverListenGrace();
          eng.userPaused = false;
          eng.hoverPaused = false;
          armHoverSoon();
          st.play();
        }
      } else if (e.code === "ArrowRight") {
        const nextIdx = findNextPlayableIndex(eng.queueIdx);
        if (nextIdx !== -1 && queueRef.current.blocks[nextIdx]?.status === "ready") {
          e.preventDefault();
          cancelHoverListenGrace();
          eng.userPaused = false;
          eng.hoverPaused = false;
          armHoverSoon();
          const curr = queueRef.current.blocks[eng.queueIdx];
          const nxt = queueRef.current.blocks[nextIdx];
          const decision = shouldZoomDiveAfter(curr, nxt, eng.front);
          if (decision.dive && eng.front) {
            startDiveTo(nextIdx);
          } else {
            void enterBlock(nextIdx, { transitionMode: decision.fallbackMode });
          }
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    armHoverSoon,
    cancelHoverListenGrace,
    closeInfoCard,
    enterBlock,
    findNextPlayableIndex,
    shouldZoomDiveAfter,
    startDiveTo,
  ]);

  // ── Hover-to-pause, Part Highlight & Info Card ─────────────────────────────
  const setHotLabel = useCallback(
    (label: LabelRuntime, clientX: number, clientY: number) => {
      const eng = engineRef.current;
      const stageEl = stageRef.current;
      if (stageEl) {
        const rect = stageEl.getBoundingClientRect();
        const x = Math.max(8, Math.min(clientX - rect.left + 16, Math.max(8, rect.width - 260)));
        const y = Math.max(8, Math.min(clientY - rect.top + 16, Math.max(8, rect.height - 64)));
        if (eng.infoLabel !== label) {
          setTooltip({ name: label.name, x, y });
        }
      }

      if (eng.hotLabel === label) return;
      clearHotLabel();
      eng.hotLabel = label;
      label.g.classList.add(styles.hot);
      usePlayerStore.getState().selectPart(label.slug);
    },
    [clearHotLabel]
  );

  const pauseForHover = useCallback(
    (hit: LabelRuntime | null) => {
      const eng = engineRef.current;
      const store = usePlayerStore.getState();
      if (!eng.started || eng.ended) return;
      if (
        store.status !== "playing" &&
        store.status !== "branch" &&
        store.status !== "diving"
      ) {
        return;
      }
      if (!hit && !eng.armed) return;

      eng.preHoverStatus = store.status;
      eng.hoverPaused = true;
      if (hit) {
        store.selectPart(hit.slug);
      }
      store.pause("hover");
      syncClockAndAudio("paused");
    },
    [syncClockAndAudio]
  );

  const handleStagePointerEnter = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const eng = engineRef.current;
      if (eng.hoverGraceDeadlineMs !== null) {
        cancelHoverListenGrace();
      }
      const target = e.target as Element | null;
      if (target?.closest('[data-player-ui="true"]')) return;
      const hit = eng.front
        ? probeLabelAtPointer(eng.front, e.target, e.clientX, e.clientY)
        : null;
      pauseForHover(hit);
      if (hit) {
        setHotLabel(hit, e.clientX, e.clientY);
      }
    },
    [cancelHoverListenGrace, pauseForHover, setHotLabel]
  );

  const handleStagePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const eng = engineRef.current;
      if (eng.hoverGraceDeadlineMs !== null) {
        cancelHoverListenGrace();
      }
      const target = e.target as Element | null;
      if (target?.closest('[data-player-ui="true"]')) return;
      if (!eng.started || eng.ended) return;

      const hit = eng.front
        ? probeLabelAtPointer(eng.front, e.target, e.clientX, e.clientY)
        : null;

      if (!eng.hoverPaused) {
        pauseForHover(hit);
      }

      const canInspectParts =
        eng.phase === "narrate" ||
        (eng.phase === "dive" &&
          !isClockActiveForStatus(usePlayerStore.getState().status));
      if (eng.front && canInspectParts) {
        if (hit) {
          setHotLabel(hit, e.clientX, e.clientY);
        } else {
          clearHotLabel();
        }
      }
    },
    [
      cancelHoverListenGrace,
      clearHotLabel,
      isClockActiveForStatus,
      pauseForHover,
      setHotLabel,
    ]
  );

  const handleStagePointerLeave = useCallback(() => {
    const eng = engineRef.current;
    eng.armed = true;
    clearHotLabel();
    playerEvents.emit("stagePointerLeave", undefined);

    if (!eng.hoverPaused) return;

    // Never resume if voice (`listening` / `answering`), `quiz`, `ended`, or user pause took over
    const store = usePlayerStore.getState();
    if (eng.userPaused || store.status !== "paused") {
      eng.hoverPaused = false;
      cancelHoverListenGrace();
      return;
    }

    if (
      store.voiceEngagement === "engaged" ||
      store.keepListeningPinned ||
      store.voiceTypingFocused
    ) {
      eng.hoverPaused = false;
      cancelHoverListenGrace();
      return;
    }

    if (store.voiceEngagement === "listening") {
      startHoverListenGrace();
      return;
    }

    resumeFromHover();
  }, [
    cancelHoverListenGrace,
    clearHotLabel,
    resumeFromHover,
    startHoverListenGrace,
  ]);

  const openInfoForLabel = useCallback(
    (label: LabelRuntime) => {
      closeInfoCard();
      const eng = engineRef.current;
      eng.infoLabel = label;
      label.g.classList.add(styles.hot);
      setTooltip(null);

      const currentBlk = queueRef.current.blocks[eng.queueIdx];
      const partMeta = findPartInfo(label.slug, currentBlk);
      const isDoor = eng.front?.door === label;

      const stageEl = stageRef.current;
      let x = 24;
      let y = 56;
      if (stageEl && eng.front) {
        const rect = stageEl.getBoundingClientRect();
        const pt = svgPointToClient(
          eng.front.svg,
          label.x ?? eng.front.anchor.x,
          label.y ?? eng.front.anchor.y
        );
        if (pt && rect.width > 0) {
          const px = pt.x - rect.left;
          const py = pt.y - rect.top;
          const cardW = 280;
          x = Math.max(
            8,
            Math.min(
              px + cardW + 24 < rect.width ? px + 18 : px - cardW - 18,
              Math.max(8, rect.width - cardW - 8)
            )
          );
          y = Math.max(8, Math.min(py - 24, Math.max(8, rect.height - 180)));
        }
      }

      usePlayerStore.getState().selectPart(label.slug);
      if (!effectiveShowInfoCard) {
        return;
      }
      setInfoCard({
        slug: label.slug,
        name: partMeta?.name || label.name,
        note: partMeta?.note || "Explore this part or ask the voice tutor about it.",
        audioUrl: partMeta?.note_audio_url ?? null,
        isDoor,
        x,
        y,
        reading: false,
        speaking: false,
      });
    },
    [closeInfoCard, effectiveShowInfoCard, findPartInfo]
  );

  const handleStageClick = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      const target = e.target as Element | null;
      if (target?.closest('[data-player-ui="true"]')) return;
      const eng = engineRef.current;
      const canInspectParts =
        eng.phase === "narrate" ||
        (eng.phase === "dive" &&
          !isClockActiveForStatus(usePlayerStore.getState().status));
      if (!eng.started || !canInspectParts) return;

      const hit =
        eng.hotLabel ??
        (eng.front
          ? probeLabelAtPointer(eng.front, e.target, e.clientX, e.clientY)
          : null);
      if (hit) {
        eng.hoverPaused = false;
        cancelHoverListenGrace();
        openInfoForLabel(hit);
      } else {
        closeInfoCard();
      }
    },
    [cancelHoverListenGrace, closeInfoCard, isClockActiveForStatus, openInfoForLabel]
  );

  const handleListenPart = useCallback(() => {
    const eng = engineRef.current;
    if (eng.partAudio) {
      stopPartAudio();
      return;
    }
    if (!infoCard?.audioUrl || typeof Audio === "undefined") return;
    try {
      const audio = acquireNarrationAudio(infoCard.audioUrl, {
        channel: "part",
        muted: false,
        offsetSec: 0,
      });
      if (!audio) return;
      audio.onended = () => stopPartAudio();
      audio.onerror = () => stopPartAudio();
      eng.partAudio = audio;
      setInfoCard((prev) => (prev ? { ...prev, speaking: true } : null));
      const p = audio.play();
      if (p && typeof p.catch === "function") {
        void p.catch(() => stopPartAudio());
      }
    } catch {
      stopPartAudio();
    }
  }, [infoCard?.audioUrl, stopPartAudio]);

  // ── Derived View State ─────────────────────────────────────────────────────
  const currentBlock = queueState.blocks[activeBlockIdx] ?? null;
  const currentManifest = currentBlock?.manifest ?? null;
  const currentScene = useMemo(() => {
    if (!currentBlock || currentBlock.isBonus) return null;
    return (
      queueState.scenesByIdx[currentBlock.scene] ??
      lesson?.scenes.find((s) => s.idx === currentBlock.scene) ??
      null
    );
  }, [currentBlock, lesson?.scenes, queueState.scenesByIdx]);

  const subtitleCues = useMemo(
    () => buildSubtitleCues(currentManifest),
    [currentManifest]
  );

  // Sync active segment provenance to PlateHeader & HowItWasMade (#107 Goal 2)
  useEffect(() => {
    const snapshot = buildActivePlateProofSnapshot({
      lessonId,
      lessonTitle: lesson?.title ?? null,
      segment: currentManifest,
      scene: currentScene,
      fallbackSceneIdx: currentBlock?.scene ?? 0,
    });
    syncActivePlateProof(snapshot);
  }, [currentBlock?.scene, currentManifest, currentScene, lesson?.title, lessonId]);

  useEffect(() => {
    subtitleCuesRef.current = subtitleCues;
    const eng = engineRef.current;
    const elapsedMs =
      eng.phase === "narrate"
        ? Math.max(0, (eng.vt - eng.blockStartVt) * 1000)
        : 0;
    syncCaptionDom(elapsedMs);
  }, [subtitleCues, syncCaptionDom]);

  const playbackSpeed = useSessionStore((s) => s.speed);
  const [waitingClockMs, setWaitingClockMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!waitingNext) return;
    setWaitingClockMs(Date.now());
    const timer = setInterval(() => {
      setWaitingClockMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [waitingNext]);

  const waitingNextEtaSec = useMemo(
    () =>
      waitingNext
        ? computeWaitingNextEtaSeconds(
            queueState,
            activeBlockIdx,
            waitingClockMs,
            playbackSpeed
          )
        : 1,
    [activeBlockIdx, playbackSpeed, queueState, waitingClockMs, waitingNext]
  );

  const contiguousReadySec = useMemo(
    () => getContiguousReadyMs(queueState.blocks, 0) / 1000,
    [queueState.blocks]
  );
  const firstBlockReady = queueState.blocks[0]?.status === "ready";
  const nextPlayableIdx = useMemo(() => {
    const watched = new Set(watchedBonusIds);
    for (let i = activeBlockIdx + 1; i < queueState.blocks.length; i++) {
      const b = queueState.blocks[i];
      if (b.isBonus && b.bonusMeta && watched.has(b.bonusMeta.jobId)) continue;
      return i;
    }
    return -1;
  }, [activeBlockIdx, queueState.blocks, watchedBonusIds]);
  const canDiveNext =
    nextPlayableIdx !== -1 &&
    queueState.blocks[nextPlayableIdx]?.status === "ready";

  const readyExplainerPartKeys = useMemo(() => {
    const set = new Set<string>();
    for (const blk of queueState.blocks) {
      if (blk.isBonus && blk.bonusMeta?.partKey) {
        set.add(blk.bonusMeta.partKey);
      }
    }
    return set;
  }, [queueState.blocks]);

  const handleDiveBadgeClick = useCallback(
    (partKey: string) => {
      const eng = engineRef.current;
      const store = usePlayerStore.getState();
      if (
        store.status === "playing" ||
        store.status === "branch" ||
        store.status === "diving"
      ) {
        eng.hoverPaused = false;
        store.pause("voice");
      }
      const matchedLabel = eng.front?.labels.find((l) => l.slug === partKey);
      if (matchedLabel) {
        openInfoForLabel(matchedLabel);
      } else {
        store.selectPart(partKey);
      }
    },
    [openInfoForLabel]
  );

  const proofPanelOpen = usePlateProofStore(
    (s) => s.open && s.snapshot?.provenance.status === "verified"
  );
  const isPausedOverlay =
    status === "paused" || status === "listening" || status === "answering";
  const isBuildingCanvas = status === "building" && !hasStarted;
  const showDiveBadges =
    !isBuildingCanvas &&
    !bonusTitleCard &&
    !waitingBranchPart &&
    status !== "diving" &&
    status !== "quiz" &&
    status !== "ended";

  return (
    <div data-stub="Player" className={`flex flex-col gap-3 ${className}`}>
      {/* 16:9 Vector Theatre Stage + compact sibling HowItWasMade panel (#107) */}
      <div data-testid="player-stage-row" className={styles.stageWorkspaceRow}>
        <div
          ref={stageRef}
          data-testid="player-stage"
          data-tour="stage"
          data-camera-transition={activeTransitionAttr}
          onPointerEnter={handleStagePointerEnter}
          onPointerMove={handleStagePointerMove}
          onPointerLeave={handleStagePointerLeave}
          onClick={handleStageClick}
          className={styles.stageRoot}
        >
          {/* Dual alternating F13 SVG vector layers */}
          <div
            ref={layerARef}
            data-testid="stage-layer-a"
            className={styles.layer}
            style={{ zIndex: 2 }}
          />
          <div
            ref={layerBRef}
            data-testid="stage-layer-b"
            className={styles.layer}
            style={{ zIndex: 1, opacity: 0, pointerEvents: "none" }}
          />
          {/* Sandboxed Gemini animation iframe layer (`pointer-events: none`) */}
          <div
            ref={sandboxLayerRef}
            data-testid="stage-sandbox-layer"
            className={styles.sandboxLayer}
          />

        {/* Reading-order D1/D2/D3… dive badges (hidden while drawing-on, shown once settled) */}
        <DiveBadges
          stageRef={stageRef}
          scene={currentScene}
          sceneIndex={currentScene?.idx ?? 0}
          allParts={lesson?.parts}
          svgUrl={currentManifest?.svg ?? null}
          settled={sceneSettled}
          visible={showDiveBadges}
          selectedPart={selectedPart}
          readyExplainerParts={readyExplainerPartKeys}
          onBadgeClick={(partKey) => handleDiveBadgeClick(partKey)}
        />

        {/* Paused vignette */}
        <div
          className={`${styles.vignette} ${isPausedOverlay ? styles.vignettePaused : ""}`}
        />

        {/* Top-left scene & F13 tag */}
        {!isBuildingCanvas && (
          <div
            data-player-ui="true"
            className={`pointer-events-none absolute left-3 z-20 flex flex-wrap items-center gap-2 ${
              proofPanelOpen && isPausedOverlay ? "top-14" : "top-3"
            }`}
          >
            <span
              data-stage-level-badge={currentBlock?.isBonus ? "bonus" : "scene"}
              className={`rounded-md border px-2.5 py-0.5 font-label text-[11px] font-bold uppercase tracking-wider shadow-[0_1px_0_rgba(35,54,45,0.08)] ${
                currentBlock?.isBonus
                  ? "border-fg-forest bg-fg-forest text-fg-sheet"
                  : "border-[#c6c9b8] bg-fg-sheet/95 text-fg-forest"
              }`}
            >
              {currentBlock?.isBonus
                ? `★ Bonus · ${currentBlock.bonusMeta?.title ?? "Explainer"}`
                : `Level ${(currentScene?.idx ?? 0) + 1} · ${currentScene?.title ?? lesson?.title ?? "Wonderdive"}`}
            </span>
            {selectedPart && (
              <span className="rounded-md border border-fg-forest/30 bg-[#f2cf83]/90 px-2.5 py-0.5 font-label text-[11px] font-bold text-fg-forest">
                {selectedPart}
              </span>
            )}
          </div>
        )}

        {/* Top-center status badge when paused / listening / answering */}
        {!isBuildingCanvas && isPausedOverlay && (
          <div
            data-player-ui="true"
            className="pointer-events-none absolute left-1/2 top-3 z-20 -translate-x-1/2 whitespace-nowrap rounded-lg border border-fg-line bg-fg-sheet/95 px-3.5 py-1 text-xs font-medium text-fg-ink shadow-[2px_3px_0_rgba(36,86,66,0.10)]"
          >
            <strong className="uppercase text-fg-forest">
              {status === "paused" ? "❚❚ Paused" : status}
            </strong>
            {" · "}point at any part, click for info
          </div>
        )}

        {/* Catch-up state: "Building the next chapter… ~Ns" (calm spinner on the plate, audio paused) */}
        {waitingNext && !isBuildingCanvas && (
          <div
            data-player-ui="true"
            data-testid="drawing-next-state"
            role="status"
            aria-live="polite"
            className="pointer-events-none absolute inset-x-0 top-1/2 z-30 flex -translate-y-1/2 justify-center px-4"
          >
            <div className="flex items-center gap-3 rounded-xl border border-fg-line bg-fg-sheet/95 px-5 py-3 text-sm font-semibold text-fg-ink shadow-[3px_5px_0_rgba(36,86,66,0.10)] backdrop-blur-sm">
              <svg
                aria-hidden="true"
                data-testid="waiting-next-spinner"
                viewBox="0 0 24 24"
                className="h-4 w-4 shrink-0 animate-spin text-fg-forest motion-reduce:animate-none"
                fill="none"
              >
                <circle
                  cx="12"
                  cy="12"
                  r="9"
                  stroke="currentColor"
                  strokeOpacity="0.22"
                  strokeWidth="2.5"
                />
                <path
                  d="M21 12a9 9 0 0 0-9-9"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                />
              </svg>
              <span>
                Building the next chapter… ~{waitingNextEtaSec}s
              </span>
            </div>
          </div>
        )}

        {/* Waiting for an on-demand branch requested before explainer.ready */}
        {waitingBranchPart && !bonusTitleCard && (
          <div
            data-player-ui="true"
            className="absolute inset-0 z-30 grid place-items-center bg-fg-paper/92 p-6 text-center text-fg-ink backdrop-blur-sm"
          >
            <div className="max-w-md space-y-3 rounded-xl border border-fg-line bg-fg-sheet p-5 shadow-[4px_6px_0_rgba(36,86,66,0.10)]">
              <span className="inline-flex rounded-[4px] border border-[#9fb9a9] bg-[#e6f0e5] px-3 py-0.5 font-label text-xs font-bold uppercase tracking-wider text-fg-forest">
                ★ Bonus Level Generating
              </span>
              <h3 className="font-heading text-2xl font-bold text-fg-ink">
                Drawing inside {waitingBranchPart}…
              </h3>
              <p className="text-sm text-fg-muted">
                We&apos;ll play your bonus dive as soon as F13 finishes sketching it.
              </p>
              <button
                type="button"
                onClick={() => usePlayerStore.getState().endBranch()}
                className="btn-console px-4 py-1.5 text-xs"
              >
                ↩ Back to lesson
              </button>
            </div>
          </div>
        )}

        {/* Short "Bonus Level" title card before bonus segments */}
        {bonusTitleCard && (
          <div
            data-player-ui="true"
            data-testid="bonus-title-card"
            className="absolute inset-0 z-30 grid place-items-center bg-fg-paper/95 p-6 text-center text-fg-ink"
          >
            <div className="fg-tape-card max-w-lg space-y-3 rounded-xl border border-fg-line bg-fg-sheet p-6 shadow-[4px_6px_0_rgba(36,86,66,0.10)]">
              <span className="inline-flex items-center gap-1.5 rounded-[4px] border border-[#9fb9a9] bg-[#e6f0e5] px-3.5 py-0.5 font-label text-xs font-bold uppercase tracking-widest text-fg-forest">
                ★ Bonus Level
              </span>
              <h2 className="font-heading text-3xl font-bold tracking-tight text-fg-ink sm:text-4xl">
                {bonusTitleCard.title}
              </h2>
              <p className="text-sm leading-relaxed text-fg-muted">
                {bonusTitleCard.reason}
              </p>
              <button
                type="button"
                onClick={() => {
                  const eng = engineRef.current;
                  void enterBlock(eng.titleCardTargetIdx, {
                    skipTitleCard: true,
                    autoStatus: "branch",
                  });
                }}
                className="btn-arcade px-5 py-2 text-xs"
              >
                Dive In Now →
              </button>
            </div>
          </div>
        )}

        {/* Bonus ready toast with "Watch now" */}
        {bonusToast && !bonusTitleCard && status !== "quiz" && (
          <div
            data-player-ui="true"
            data-testid="bonus-ready-toast"
            role="status"
            className="absolute bottom-14 right-3 z-30 flex max-w-sm flex-col gap-2 rounded-xl border border-fg-forest/45 bg-fg-sheet/98 p-3.5 text-left text-fg-ink shadow-[3px_5px_0_rgba(36,86,66,0.10)] backdrop-blur-sm"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <span className="font-label text-[10px] font-bold uppercase tracking-wider text-fg-forest">
                  ★ Bonus Level Ready
                </span>
                <p className="font-heading text-sm font-bold text-fg-ink">
                  {bonusToast.title}
                </p>
                <p className="mt-0.5 text-xs text-fg-muted">
                  {bonusToast.placedAtEnd
                    ? "Queued as a bonus round at the end."
                    : "Slotted cleanly after this scene boundary."}
                </p>
              </div>
              <button
                type="button"
                aria-label="Dismiss bonus notification"
                onClick={() => setBonusToast(null)}
                className="rounded-md px-1.5 text-base leading-none text-fg-muted hover:text-fg-ink"
              >
                ×
              </button>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                data-testid="bonus-watch-now"
                onClick={() =>
                  launchBonusWatchNow(bonusToast.jobId, bonusToast.firstBlockKey)
                }
                className="rounded-lg border border-fg-forest bg-fg-forest px-3.5 py-1.5 font-body text-xs font-bold text-fg-sheet transition hover:bg-[#1c4434]"
              >
                ▶ Watch now
              </button>
              <button
                type="button"
                onClick={() => setBonusToast(null)}
                className="rounded-lg border border-[#8c9a8b] bg-fg-sheet px-3 py-1.5 text-xs font-semibold text-fg-forest hover:border-fg-forest hover:bg-fg-ochre/20"
              >
                Keep watching
              </button>
            </div>
          </div>
        )}

        {/* Hover tooltip on named vector part */}
        {tooltip && !infoCard && status !== "answering" && !isBuildingCanvas && (
          <div
            data-player-ui="true"
            data-testid="part-tooltip"
            style={{ left: tooltip.x, top: tooltip.y }}
            className="pointer-events-none absolute z-30 max-w-[260px] rounded-lg border border-fg-line bg-fg-sheet/98 px-3 py-2 text-xs text-fg-ink shadow-[3px_4px_0_rgba(36,86,66,0.12)]"
          >
            <strong className="block font-heading text-sm font-bold text-fg-forest">
              {tooltip.name}
            </strong>
            <span className="text-fg-muted">Click for info</span>
          </div>
        )}

        {/* Part Info Card (Listen / Read / Dive in) */}
        {effectiveShowInfoCard && infoCard && !isBuildingCanvas && (
          <div
            data-player-ui="true"
            data-testid="part-info-card"
            role="dialog"
            aria-label={`About ${infoCard.name}`}
            style={{ left: infoCard.x, top: infoCard.y }}
            className="absolute z-30 w-[280px] rounded-xl border border-fg-forest/40 bg-fg-sheet/98 p-3.5 text-sm text-fg-ink shadow-[4px_6px_0_rgba(36,86,66,0.12)] backdrop-blur-sm"
          >
            <header className="mb-2.5 flex items-center gap-2">
              <span className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-fg-ochre font-heading text-xs font-bold italic text-fg-forest">
                i
              </span>
              <strong className="flex-1 truncate font-heading text-sm font-bold text-fg-forest">
                {infoCard.name}
              </strong>
              <button
                type="button"
                aria-label="Close part info"
                onClick={closeInfoCard}
                className="px-1 text-lg leading-none text-fg-muted hover:text-fg-ink"
              >
                ×
              </button>
            </header>
            <div className="flex flex-wrap gap-1.5">
              {infoCard.audioUrl && (
                <button
                  type="button"
                  onClick={handleListenPart}
                  className={`rounded-lg border px-3 py-1 text-xs font-semibold transition ${
                    infoCard.speaking
                      ? "border-fg-forest bg-[#e6f0e5] text-fg-forest"
                      : "border-[#8c9a8b] bg-fg-sheet text-fg-forest hover:border-fg-forest hover:bg-fg-ochre/20"
                  }`}
                >
                  {infoCard.speaking ? "■ Stop" : "🔊 Listen"}
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  setInfoCard((prev) =>
                    prev ? { ...prev, reading: !prev.reading } : null
                  )
                }
                className={`rounded-lg border px-3 py-1 text-xs font-semibold transition ${
                  infoCard.reading
                    ? "border-fg-forest bg-[#e6f0e5] text-fg-forest"
                    : "border-[#8c9a8b] bg-fg-sheet text-fg-forest hover:border-fg-forest hover:bg-fg-ochre/20"
                }`}
              >
                Aa Read
              </button>
              {infoCard.isDoor && canDiveNext && (
                <button
                  type="button"
                  data-tour="part-dive"
                  onClick={() => {
                    closeInfoCard();
                    clearHotLabel();
                    engineRef.current.hoverPaused = false;
                    engineRef.current.userPaused = false;
                    armHoverSoon();
                    startDiveTo(nextPlayableIdx);
                  }}
                  className="rounded-lg border border-fg-forest bg-fg-forest px-3 py-1 text-xs font-bold text-fg-sheet hover:bg-[#1c4434]"
                >
                  Dive in ↓
                </button>
              )}
            </div>
            {infoCard.reading && (
              <p className="mt-2.5 text-xs leading-relaxed text-fg-ink">
                {infoCard.note}
              </p>
            )}
          </div>
        )}

        {/* Progressive build canvas before ≥ 15 s are buffered (standalone Player fallback) */}
        {isBuildingCanvas && (
          <div
            data-player-ui="true"
            data-testid="building-canvas"
            className="absolute inset-0 z-30 grid place-items-center bg-fg-paper/95 p-6 text-center text-fg-ink"
          >
            <div className="max-w-xl space-y-4 rounded-xl border border-fg-line bg-fg-sheet p-6 shadow-[4px_6px_0_rgba(36,86,66,0.10)]">
              <div className="inline-flex items-center gap-2 rounded-[4px] border border-[#dfb964] bg-[#f6e2b3]/85 px-3.5 py-1 font-label text-xs font-bold text-fg-forest">
                <span className="h-2 w-2 rounded-full bg-fg-forest animate-pulse" />
                Building F13 vector blocks · {contiguousReadySec.toFixed(1)}s /{" "}
                {(bufferThresholdMs / 1000).toFixed(0)}s buffered
              </div>
              <h2 className="font-heading text-2xl font-bold tracking-tight text-fg-ink sm:text-4xl">
                {lesson?.title ?? "Preparing your interactive lesson"}
              </h2>
              <p className="text-sm text-fg-muted">{queueState.buildMessage}</p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {firstBlockReady && (
                  <button
                    type="button"
                    onClick={() => {
                      armHoverSoon();
                      void enterBlock(0, { autoStatus: "playing" });
                    }}
                    className="btn-arcade px-5 py-2 text-sm"
                  >
                    ▶ Start Now
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* End of lesson overlay (standalone Player fallback) */}
        {status === "ended" && (
          <div
            data-player-ui="true"
            data-testid="lesson-ended-overlay"
            className="absolute inset-0 z-30 grid place-items-center bg-fg-paper/92 p-6 text-center text-fg-ink backdrop-blur-sm"
          >
            <div className="fg-tape-card max-w-lg space-y-4 rounded-xl border border-fg-line bg-fg-sheet p-6 shadow-[4px_6px_0_rgba(36,86,66,0.10)]">
              <span className="inline-flex rounded-[4px] border border-fg-forest/25 bg-[#f2cf83]/90 px-3.5 py-0.5 font-label text-xs font-bold uppercase tracking-widest text-fg-forest">
                ★ Lesson Complete
              </span>
              <h2 className="font-heading text-3xl font-bold tracking-tight text-fg-ink">
                {lesson?.title ?? "Journey Complete"}
              </h2>
              <p className="text-sm leading-relaxed text-fg-muted">
                {lesson?.outro ??
                  "You explored every layer from macro to molecular scale."}
              </p>
              <button
                type="button"
                onClick={() => {
                  const eng = engineRef.current;
                  eng.passedQuizIds.clear();
                  eng.watchedBonusJobIds.clear();
                  setWatchedBonusIds([]);
                  eng.returnPoint = null;
                  armHoverSoon();
                  void enterBlock(0, { autoStatus: "playing" });
                }}
                className="btn-arcade px-5 py-2.5 text-sm"
              >
                ↺ Dive Again
              </button>
            </div>
          </div>
        )}

        {svgError && (
          <div className="pointer-events-none absolute inset-x-4 top-14 z-20 rounded-lg border border-fg-russet/40 bg-fg-sheet/95 px-3 py-1.5 text-center text-xs font-medium text-fg-russet">
            {svgError}
          </div>
        )}

        {/* Bottom-centered readable subtitle pill (max ~2 lines, white text, gold current word) */}
        {!isBuildingCanvas && status !== "diving" && subtitleCues.length > 0 && (
          <div
            data-player-ui="true"
            data-testid="player-captions"
            aria-live="polite"
            className={styles.captionWrap}
          >
            {subtitleCues.map((cue, cueIdx) => (
              <p
                key={`${currentBlock?.key ?? "cap"}-cue-${cueIdx}`}
                ref={(el) => {
                  captionCueRefs.current[cueIdx] = el;
                }}
                data-cue-index={cueIdx}
                data-cue-active={cueIdx === 0 ? "true" : "false"}
                className={styles.captionCue}
              >
                {cue.words.map((tok, wordPos) => (
                  <span
                    key={`${currentBlock?.key ?? "cap"}-w-${tok.index}`}
                    ref={(el) => {
                      captionWordRefs.current[tok.index] = el;
                    }}
                    data-word-index={tok.index}
                    data-said={tok.index === 0 ? "true" : "false"}
                    data-current={tok.index === 0 ? "true" : "false"}
                    className={styles.captionWord}
                  >
                    {tok.w}
                    {wordPos < cue.words.length - 1 ? " " : ""}
                  </span>
                ))}
              </p>
            ))}
          </div>
        )}
        </div>

        <HowItWasMade />
      </div>

      {/* Progressive Block Timeline (queued / building / ready / bonus) */}
      <div
        aria-label="Progressive segment timeline"
        data-testid="block-timeline"
        className={`grid grid-flow-col auto-cols-fr gap-1.5 ${styles.segmentBar}`}
      >
        {queueState.blocks.map((blk, idx) => {
          const isCurrent = idx === activeBlockIdx && hasStarted;
          const isPast = idx < activeBlockIdx && hasStarted;
          const isReady = blk.status === "ready";
          const isBuilding = blk.status === "building";
          const isPreparedBonus = Boolean(
            blk.isBonus &&
              blk.bonusMeta?.partKey &&
              lesson?.parts.some(
                (p) =>
                  p.part_key === blk.bonusMeta?.partKey &&
                  Boolean(p.has_explainer)
              )
          );
          const isOnDemandDive = blk.isBonus && !isPreparedBonus;
          const bonusTitle = blk.bonusMeta?.title ?? blk.id;
          const label = isOnDemandDive
            ? isBuilding
              ? `Building your dive-in: ${bonusTitle}`
              : `Your dive-in: ${bonusTitle}`
            : blk.isBonus
              ? `Bonus: ${bonusTitle}`
              : `Block ${(blk.mainIdx ?? idx) + 1}: ${blk.status}`;

          return (
            <button
              key={blk.key}
              type="button"
              data-block-id={blk.id}
              data-block-status={blk.status}
              data-block-bonus={blk.isBonus ? "true" : "false"}
              data-block-on-demand={isOnDemandDive ? "true" : "false"}
              data-block-scene={blk.scene}
              style={{ order: (idx + 1) * 10 }}
              disabled={!isReady}
              onClick={() => {
                if (!isReady) return;
                engineRef.current.userPaused = false;
                engineRef.current.hoverPaused = false;
                armHoverSoon();
                void enterBlock(idx, {
                  skipTitleCard: false,
                  autoStatus: blk.isBonus ? "branch" : "playing",
                });
              }}
              title={label}
              aria-label={label}
              className={`group relative overflow-hidden transition focus-visible:outline-fg-forest disabled:cursor-default ${
                isOnDemandDive
                  ? isBuilding
                    ? styles.segmentOnDemandBuilding
                    : styles.segmentOnDemand
                  : blk.isBonus
                    ? "h-2.5 rounded-full bg-[#dde9dc] ring-1 ring-fg-forest/45"
                    : isReady
                      ? "h-2.5 rounded-full bg-[#e3e0ce]"
                      : "h-2.5 rounded-full bg-[#ebe6d4]"
              }`}
            >
              <span
                ref={(el) => {
                  if (el) {
                    barFillRefs.current.set(blk.key, el);
                  } else {
                    barFillRefs.current.delete(blk.key);
                  }
                }}
                style={{
                  width: isPast
                    ? "100%"
                    : isCurrent
                      ? "0%"
                      : isBuilding
                        ? isOnDemandDive
                          ? "0%"
                          : "65%"
                        : isReady
                          ? "100%"
                          : "0%",
                }}
                className={`block h-full transition-colors duration-200 ${
                  isOnDemandDive
                    ? isCurrent || isPast
                      ? styles.segmentOnDemandFillActive
                      : isReady
                        ? styles.segmentOnDemandFill
                        : "bg-transparent"
                    : blk.isBonus
                      ? isCurrent || isPast
                        ? "bg-fg-forest"
                        : "bg-[#60927b]"
                      : isCurrent || isPast
                        ? "bg-fg-forest"
                        : isReady
                          ? "bg-fg-forest/40"
                          : isBuilding
                            ? "bg-fg-ochre animate-pulse-block"
                            : "bg-transparent"
                }`}
              />
              {isOnDemandDive && (
                <span
                  aria-hidden="true"
                  data-testid="segment-on-demand-marker"
                  className={`${styles.segmentOnDemandStar} ${
                    isCurrent || isPast ? styles.segmentOnDemandStarActive : ""
                  }`}
                >
                  ✦
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Theatre Transport Controls */}
      {showControls && (
        <div
          data-testid="player-controls"
          className="flex flex-wrap items-center justify-between gap-2"
        >
          <div className="flex flex-wrap items-center gap-2">
            {status === "playing" || status === "branch" || status === "diving" ? (
              <button
                type="button"
                onClick={() => {
                  engineRef.current.userPaused = true;
                  usePlayerStore.getState().pause("user");
                }}
                className="btn-arcade px-4 py-2 text-sm"
              >
                ❚❚ Pause
              </button>
            ) : (
              <button
                type="button"
                disabled={!firstBlockReady}
                onClick={() => {
                  const eng = engineRef.current;
                  eng.userPaused = false;
                  eng.hoverPaused = false;
                  armHoverSoon();
                  if (!eng.started || eng.ended) {
                    eng.passedQuizIds.clear();
                    void enterBlock(0, { autoStatus: "playing" });
                  } else {
                    usePlayerStore.getState().play();
                  }
                }}
                className="btn-arcade px-4 py-2 text-sm"
              >
                ▶ {hasStarted ? "Resume" : "Play Lesson"}
              </button>
            )}

            <button
              type="button"
              disabled={!canDiveNext}
              onClick={() => {
                if (!canDiveNext) return;
                const eng = engineRef.current;
                eng.userPaused = false;
                eng.hoverPaused = false;
                armHoverSoon();
                const curr = queueRef.current.blocks[eng.queueIdx];
                const nxt = queueRef.current.blocks[nextPlayableIdx];
                const decision = shouldZoomDiveAfter(curr, nxt, eng.front);
                if (decision.dive && eng.front) {
                  startDiveTo(nextPlayableIdx);
                } else {
                  void enterBlock(nextPlayableIdx, {
                    transitionMode: decision.fallbackMode,
                  });
                }
              }}
              className="btn-console text-xs"
            >
              Dive Next Level ↓
            </button>

            {status === "branch" && (
              <button
                type="button"
                onClick={() => {
                  const eng = engineRef.current;
                  if (currentBlock?.bonusMeta) {
                    eng.watchedBonusJobIds.add(currentBlock.bonusMeta.jobId);
                    setWatchedBonusIds(Array.from(eng.watchedBonusJobIds));
                  }
                  if (eng.returnPoint) {
                    const rp = eng.returnPoint;
                    eng.returnPoint = null;
                    const returnIdx = queueRef.current.blocks.findIndex(
                      (b) => b.key === rp.blockKey
                    );
                    if (returnIdx !== -1) {
                      armHoverSoon();
                      void enterBlock(returnIdx, {
                        localOffsetSec: rp.localTimeSec,
                        skipTitleCard: true,
                        autoStatus: "playing",
                      });
                      return;
                    }
                  }
                  usePlayerStore.getState().endBranch();
                }}
                className="btn-console border-hud-mint text-xs text-hud-mint"
              >
                ↩ Return to Lesson
              </button>
            )}

            <button
              type="button"
              onClick={toggleMute}
              aria-pressed={!muted}
              className="btn-console text-xs"
            >
              {muted ? "🔇 Unmute" : "🔊 Audio On"}
            </button>
          </div>

          <p className="hidden text-xs text-ink-muted sm:block">
            Hover stage to pause &amp; inspect parts · <kbd>Space</kbd> play/pause ·{" "}
            <kbd>→</kbd> dive
          </p>
        </div>
      )}
    </div>
  );
}

export { usePlayerChapters, type PlayerChapter, type UsePlayerChaptersResult };
export default Player;
