"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { unlockSharedAudioContext } from "@/components/hud/sfx";
import { unlockBrowserAudio } from "@/lib/audio-unlock";
import { probeMicrophonePermission } from "@/lib/gradium-mic";
import { usePlayerStore } from "@/lib/player-store";
import { useSessionStore } from "@/lib/session-store";
import { BuildProgress } from "./BuildProgress";
import type { BuildProgressState } from "./BuildProgress.model";

export interface StartGateProps {
  title: string;
  chapterCount: number;
  scaleSpan?: string | null;
  playerBadge?: string | null;
  onStarted?: () => void;
  /** Optional explicit lessonId (defaults to player-store or URL pathname). */
  lessonId?: string | null;
  /** Optional override to force/disable progressive build tracking. */
  trackBuildProgress?: boolean;
  /** Optional fixture realtime speed multiplier (defaults to 1). */
  realtimeSpeedMultiplier?: number;
  /** Optional controlled BuildProgress state (for deterministic unit tests). */
  buildState?: BuildProgressState;
}

export interface StartGateReadinessSnapshot {
  /** True while a BuildProgress / StartGate view is mounted on stage. */
  mounted: boolean;
  canPlay: boolean;
  canPlayNowAnyway: boolean;
  isFailed: boolean;
  justUnlocked: boolean;
  starting: boolean;
}

const DEFAULT_READINESS_SNAPSHOT: StartGateReadinessSnapshot = {
  mounted: false,
  canPlay: false,
  canPlayNowAnyway: false,
  isFailed: false,
  justUnlocked: false,
  starting: false,
};

let readinessSnapshot: StartGateReadinessSnapshot = DEFAULT_READINESS_SNAPSHOT;
const readinessListeners = new Set<() => void>();

let activeOnStartedCallback: (() => void) | undefined;
let activeCustomOnPlay: (() => void) | undefined;
let activeCustomOnPlayAnyway: (() => void) | undefined;
let beforeInitialPlayHook: (() => void) | undefined;
let startingInFlight = false;

function emitReadinessChange(): void {
  for (const listener of readinessListeners) {
    listener();
  }
}

export function updateStartGateReadiness(
  patch: Partial<StartGateReadinessSnapshot>
): void {
  const next: StartGateReadinessSnapshot = {
    ...readinessSnapshot,
    ...patch,
  };
  if (
    next.mounted === readinessSnapshot.mounted &&
    next.canPlay === readinessSnapshot.canPlay &&
    next.canPlayNowAnyway === readinessSnapshot.canPlayNowAnyway &&
    next.isFailed === readinessSnapshot.isFailed &&
    next.justUnlocked === readinessSnapshot.justUnlocked &&
    next.starting === readinessSnapshot.starting
  ) {
    return;
  }
  readinessSnapshot = next;
  emitReadinessChange();
}

export function resetStartGateReadiness(): void {
  activeCustomOnPlay = undefined;
  activeCustomOnPlayAnyway = undefined;
  updateStartGateReadiness({
    mounted: false,
    canPlay: false,
    canPlayNowAnyway: false,
    isFailed: false,
    justUnlocked: false,
  });
}

export function registerBuildPlayCallbacks(callbacks: {
  onPlay?: () => void;
  onPlayAnyway?: () => void;
}): void {
  activeCustomOnPlay = callbacks.onPlay;
  activeCustomOnPlayAnyway = callbacks.onPlayAnyway;
}

export function registerBeforeInitialPlayHook(
  hook: (() => void) | undefined
): void {
  beforeInitialPlayHook = hook;
}

function subscribeStartGateReadiness(listener: () => void): () => void {
  readinessListeners.add(listener);
  return () => {
    readinessListeners.delete(listener);
  };
}

function getStartGateReadinessSnapshot(): StartGateReadinessSnapshot {
  return readinessSnapshot;
}

function getServerStartGateReadinessSnapshot(): StartGateReadinessSnapshot {
  return DEFAULT_READINESS_SNAPSHOT;
}

export function useStartGateReadiness(): StartGateReadinessSnapshot {
  return useSyncExternalStore(
    subscribeStartGateReadiness,
    getStartGateReadinessSnapshot,
    getServerStartGateReadinessSnapshot
  );
}

const AUDIO_UNLOCK_TIMEOUT_MS = 800;

/**
 * Invoked directly inside the Controls sidebar Play / Play-now-anyway button click
 * gesture so Web Audio `resume()`, silent WAV `<audio>` priming, and single-shot
 * `getUserMedia` probing execute synchronously inside the user gesture across
 * Safari, Firefox, and Chrome (#97, #165).
 */
export async function triggerSidebarInitialPlay(
  mode: "play" | "playAnyway" = "play"
): Promise<void> {
  if (startingInFlight) return;

  if (mode === "playAnyway" && activeCustomOnPlayAnyway) {
    activeCustomOnPlayAnyway();
    return;
  }
  if (mode === "play" && activeCustomOnPlay) {
    activeCustomOnPlay();
    return;
  }
  if (mode === "playAnyway" && activeCustomOnPlay) {
    activeCustomOnPlay();
    return;
  }

  // 1. Trigger Web Audio resume() + <audio> priming + getUserMedia() SYNCHRONOUSLY
  //    inside the click user gesture BEFORE any `await` (Safari / Firefox requirement).
  const player = usePlayerStore.getState();
  if (player.muted) {
    player.toggleMute();
  }

  const browserUnlockPromise = unlockBrowserAudio();
  const sfxUnlockPromise = unlockSharedAudioContext();

  // Run the mic permission prompt in the background (invoked synchronously inside the
  // click gesture for Safari/Firefox, but NEVER awaited before starting playback so an
  // unanswered or open browser mic prompt never holds the lesson on "Starting…").
  if (useSessionStore.getState().micPermission === "prompt") {
    void probeMicrophonePermission()
      .then((perm) => {
        useSessionStore.getState().setMicPermission(perm);
      })
      .catch(() => {
        useSessionStore.getState().setMicPermission("denied");
      });
  }

  startingInFlight = true;
  updateStartGateReadiness({ starting: true });
  try {
    let unlockTimeoutId: ReturnType<typeof setTimeout> | null = null;
    const unlockTimeoutPromise = new Promise<void>((resolve) => {
      unlockTimeoutId = setTimeout(resolve, AUDIO_UNLOCK_TIMEOUT_MS);
    });
    try {
      await Promise.race([
        Promise.allSettled([browserUnlockPromise, sfxUnlockPromise]),
        unlockTimeoutPromise,
      ]);
    } finally {
      if (unlockTimeoutId !== null) {
        clearTimeout(unlockTimeoutId);
      }
    }

    beforeInitialPlayHook?.();
    useSessionStore.getState().setAudioUnlocked(true);
    activeOnStartedCallback?.();
    // Let LessonShell commit `audioUnlockedRef.current = true` before `play()` emits `stateChange`
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    beforeInitialPlayHook?.();
    usePlayerStore.getState().play();
  } finally {
    startingInFlight = false;
    updateStartGateReadiness({ starting: false });
  }
}

function resolvePathnameLessonId(): string | null {
  if (typeof window === "undefined") return null;
  const match = window.location.pathname.match(/^\/lesson\/([^/?#]+)/);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function hasLessonShellInDom(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector(
      '[data-testid="lesson-shell"], [data-testid="player-stage"]'
    )
  );
}

/**
 * First-open build view overlaid directly on the stage before audio is unlocked.
 *
 * Renders the calm Field Guide `BuildProgress` flow (Researching → Checking your
 * content → Building units) with zero Play buttons on the stage (#165): Play lives
 * exclusively in the right-hand Controls sidebar so starting never leaves the
 * pointer over the video stage.
 */
export function StartGate({
  title,
  chapterCount,
  scaleSpan = null,
  playerBadge = null,
  onStarted,
  lessonId: lessonIdProp,
  trackBuildProgress,
  realtimeSpeedMultiplier,
  buildState,
}: StartGateProps) {
  const audioUnlocked = useSessionStore((s) => s.audioUnlocked);
  const storeLessonId = usePlayerStore((s) => s.lessonId);
  const readiness = useStartGateReadiness();

  const gateRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    activeOnStartedCallback = onStarted;
    return () => {
      if (activeOnStartedCallback === onStarted) {
        activeOnStartedCallback = undefined;
      }
    };
  }, [onStarted]);

  // Detect whether StartGate is mounted inside LessonShell/Player or explicitly tracking a build.
  // SSR defaults to true (prevents unlocked Play flash on /lesson/<id>); standalone unit renders
  // in jsdom without a shell or explicit lessonId keep Play immediately unlocked in Controls.
  const [mountedInShell, setMountedInShell] = useState<boolean>(() =>
    typeof window === "undefined" ? true : hasLessonShellInDom()
  );

  useEffect(() => {
    if (
      !mountedInShell &&
      (Boolean(gateRef.current?.closest('[data-testid="lesson-shell"]')) ||
        hasLessonShellInDom())
    ) {
      setMountedInShell(true);
    }
  }, [mountedInShell]);

  const resolvedLessonId =
    lessonIdProp ?? storeLessonId ?? resolvePathnameLessonId();

  const shouldTrackBuild =
    trackBuildProgress ??
    Boolean(buildState || lessonIdProp || mountedInShell);

  if (audioUnlocked) {
    return null;
  }

  return (
    <div
      ref={gateRef}
      data-testid="start-gate"
      data-player-ui="true"
      onClick={(e) => e.stopPropagation()}
      onPointerMove={(e) => e.stopPropagation()}
      className="absolute inset-0 z-30 rounded-2xl"
    >
      <BuildProgress
        lessonId={resolvedLessonId}
        title={title}
        chapterCount={chapterCount}
        scaleSpan={scaleSpan}
        playerBadge={playerBadge}
        starting={readiness.starting}
        trackBuildProgress={shouldTrackBuild}
        realtimeSpeedMultiplier={realtimeSpeedMultiplier}
        controlledState={buildState}
      />
    </div>
  );
}

export default StartGate;
