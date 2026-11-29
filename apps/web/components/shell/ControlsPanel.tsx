"use client";

import { useEffect, useMemo, type ReactNode } from "react";
import { playUnmuteSound } from "@/components/hud/sfx";
import { BonusReadySidebarSlot } from "@/components/voice/BonusNotifications";
import { resolvePartDiveAction } from "@/components/voice/dive-choice";
import { usePlayerStore, type SelectedArea } from "@/lib/player-store";
import {
  isHandsFreeMicActive,
  useSessionStore,
} from "@/lib/session-store";
import type { ExplainerReadyEvent, Scene, ScenePart } from "@/lib/types";
import {
  ConfirmCardSlot,
  triggerTalkToAI,
  usePendingConfirmCard,
  type ConfirmCardAction,
} from "./ConfirmCard";
import styles from "./LessonShell.module.css";
import {
  registerBeforeInitialPlayHook,
  triggerSidebarInitialPlay,
  useStartGateReadiness,
} from "./StartGate";

export interface ControlsPanelProps {
  scenes: Scene[];
  allParts?: ScenePart[];
  insertedBonuses?: ExplainerReadyEvent[];
  readyExplainerParts?: ReadonlySet<string> | string[];
  creatingDivePart?: string | null;
  confirmCard?: ConfirmCardAction | null;
  confirmSlot?: ReactNode;
  canFinish?: boolean;
  mobileSheetOpen: boolean;
  onMobileSheetOpenChange: (open: boolean) => void;
  onTalkToAI?: () => void;
  onDiveInPart?: (partKey: string) => void;
  onCreateDiveInPart?: (partKey: string) => void;
  onCreateAreaDiveIn?: (area: SelectedArea) => void;
  onFinishLesson?: () => void;
}

function formatSlugLabel(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function isOpaqueBonusJobId(key: string): boolean {
  const trimmed = key.trim();
  return trimmed === "bonus" || /^job[-_]/i.test(trimmed);
}

const START_HOVER_DISARM_WINDOW_MS = 250;

/**
 * Belt-and-braces hover-to-pause guard (#165):
 * When Play starts while the pointer is over the stage (or enters during the
 * initial sidebar-Play start transition), disarms stage hover-to-pause until the
 * pointer leaves `[data-testid="player-stage"]` and re-enters, so starting
 * playback never self-pauses even if the cursor is resting on the video.
 */
function useDisarmStageHoverUntilReenter(): void {
  const events = usePlayerStore((s) => s.events);

  useEffect(() => {
    if (typeof document === "undefined") return;

    let pointerOverStage = false;
    let startWindowUntilMs = 0;

    const getStageEl = () =>
      document.querySelector<HTMLElement>('[data-testid="player-stage"]');

    const disarmStageHover = () => {
      const stageEl = getStageEl();
      if (!stageEl) return;
      stageEl.setAttribute("data-player-ui", "true");
      stageEl.setAttribute("data-hover-disarmed", "true");
    };

    const rearmStageHover = () => {
      const stageEl = getStageEl();
      if (!stageEl) return;
      if (stageEl.getAttribute("data-hover-disarmed") === "true") {
        stageEl.removeAttribute("data-player-ui");
        stageEl.removeAttribute("data-hover-disarmed");
      }
    };

    const markUserPlayClicked = () => {
      startWindowUntilMs = Date.now() + START_HOVER_DISARM_WINDOW_MS;
      if (pointerOverStage) {
        disarmStageHover();
      }
    };

    registerBeforeInitialPlayHook(markUserPlayClicked);

    const isInsideStageSurface = (node: EventTarget | null): boolean => {
      if (!(node instanceof Element)) return false;
      return Boolean(
        node.closest('[data-testid="player-stage"], [data-testid="start-gate"]')
      );
    };

    const onPointerEnterOrMoveCapture = (e: Event) => {
      if (!isInsideStageSurface(e.target)) return;
      pointerOverStage = true;
      if (Date.now() < startWindowUntilMs) {
        disarmStageHover();
      }
    };

    const onPointerLeaveCapture = (e: PointerEvent) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      const testId = target.getAttribute("data-testid");
      if (testId === "player-stage") {
        pointerOverStage = false;
        startWindowUntilMs = 0;
        rearmStageHover();
      } else if (testId === "start-gate" && document.contains(target)) {
        if (!isInsideStageSurface(e.relatedTarget)) {
          pointerOverStage = false;
        }
      }
    };

    const onPointerDownCapture = (e: Event) => {
      if (
        e.target instanceof Element &&
        e.target.closest('[data-testid="player-stage"]')
      ) {
        rearmStageHover();
      }
    };

    const offPlay = events.on("play", () => {
      if (pointerOverStage) {
        disarmStageHover();
      }
    });

    const offStageLeave = events.on("stagePointerLeave", () => {
      pointerOverStage = false;
      startWindowUntilMs = 0;
      rearmStageHover();
    });

    document.addEventListener("pointerenter", onPointerEnterOrMoveCapture, true);
    document.addEventListener("pointerover", onPointerEnterOrMoveCapture, true);
    document.addEventListener("pointermove", onPointerEnterOrMoveCapture, true);
    document.addEventListener("pointerleave", onPointerLeaveCapture, true);
    document.addEventListener("pointerdown", onPointerDownCapture, true);

    return () => {
      registerBeforeInitialPlayHook(undefined);
      offPlay();
      offStageLeave();
      document.removeEventListener(
        "pointerenter",
        onPointerEnterOrMoveCapture,
        true
      );
      document.removeEventListener(
        "pointerover",
        onPointerEnterOrMoveCapture,
        true
      );
      document.removeEventListener(
        "pointermove",
        onPointerEnterOrMoveCapture,
        true
      );
      document.removeEventListener("pointerleave", onPointerLeaveCapture, true);
      document.removeEventListener("pointerdown", onPointerDownCapture, true);
      rearmStageHover();
    };
  }, [events]);
}

/**
 * Right-hand collapsible Controls panel (desktop) + bottom sheet (phone).
 * Owns lesson transport & voice controls:
 * - Play / Pause, Sound (M), Mic (on/muted), Speed (0.75×–1.5×)
 * - 🎙 Talk to AI (pauses + listens via #53 voice logic; typing fallback when muted/denied)
 * - Confirmations slot (for #62's "Dive into D2?" card)
 * - Selected part card actions (Dive in ↓ / ✨ Create dive-in)
 * - Finish button at the end of the lesson → opens EndScreen with leaderboard
 */
export function ControlsPanel({
  scenes,
  allParts = [],
  insertedBonuses = [],
  readyExplainerParts,
  creatingDivePart = null,
  confirmCard = null,
  confirmSlot,
  canFinish = false,
  mobileSheetOpen,
  onMobileSheetOpenChange,
  onTalkToAI,
  onDiveInPart,
  onCreateDiveInPart,
  onCreateAreaDiveIn,
  onFinishLesson,
}: ControlsPanelProps) {
  const status = usePlayerStore((s) => s.status);
  const sceneIndex = usePlayerStore((s) => s.sceneIndex);
  const muted = usePlayerStore((s) => s.muted);
  const selectedPart = usePlayerStore((s) => s.selectedPart);
  const selectedArea = usePlayerStore((s) => s.selectedArea);
  const toggleMute = usePlayerStore((s) => s.toggleMute);
  const play = usePlayerStore((s) => s.play);
  const pause = usePlayerStore((s) => s.pause);
  const selectPart = usePlayerStore((s) => s.selectPart);
  const selectArea = usePlayerStore((s) => s.selectArea);

  const audioUnlocked = useSessionStore((s) => s.audioUnlocked);
  const micPermission = useSessionStore((s) => s.micPermission);
  const micMuted = useSessionStore((s) => s.micMuted);
  const speed = useSessionStore((s) => s.speed);
  const panelOpen = useSessionStore((s) => s.panelOpen);
  const toggleMicMuted = useSessionStore((s) => s.toggleMicMuted);
  const cycleSpeed = useSessionStore((s) => s.cycleSpeed);
  const togglePanelOpen = useSessionStore((s) => s.togglePanelOpen);
  const gateReadiness = useStartGateReadiness();

  useDisarmStageHoverUntilReenter();

  // Keyboard shortcut `M` toggles audio mute when not focused in a form field
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "m" || e.key === "M") {
        const wasMuted = usePlayerStore.getState().muted;
        toggleMute();
        if (wasMuted) playUnmuteSound();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleMute]);

  const isPlaying =
    status === "playing" || status === "diving" || status === "branch";
  const isVoicePaused =
    audioUnlocked &&
    (status === "paused" || status === "listening" || status === "answering");

  const micActiveNow = isHandsFreeMicActive(
    { audioUnlocked, micPermission, micMuted },
    status
  );
  const micUnavailable =
    micPermission === "denied" || micPermission === "unavailable";
  const effectiveMicMuted = micMuted || micUnavailable;

  const currentScene = useMemo(
    () => scenes.find((sc) => sc.idx === sceneIndex) ?? scenes[sceneIndex] ?? null,
    [sceneIndex, scenes]
  );

  const selectedScenePart = useMemo<ScenePart | null>(() => {
    if (!selectedPart) return null;
    const inCurrent = currentScene?.parts.find(
      (p) => p.part_key === selectedPart
    );
    if (inCurrent) return inCurrent;
    return (
      allParts.find(
        (p) => p.part_key === selectedPart && p.scene_idx === sceneIndex
      ) ??
      allParts.find((p) => p.part_key === selectedPart) ??
      null
    );
  }, [allParts, currentScene?.parts, sceneIndex, selectedPart]);

  const matchedBonus = useMemo<ExplainerReadyEvent | null>(() => {
    if (!selectedPart) return null;
    return (
      insertedBonuses.find(
        (b) => b.job_id === selectedPart || b.part_key === selectedPart
      ) ?? null
    );
  }, [insertedBonuses, selectedPart]);

  // Never render an internal bonus job ID (e.g. "job-exp-rbc" -> "Job Exp Rbc") as a part name.
  const isBonusJobSelection = Boolean(
    selectedPart &&
      !selectedScenePart &&
      (isOpaqueBonusJobId(selectedPart) ||
        matchedBonus?.job_id === selectedPart)
  );
  const showActiveBonusCard = Boolean(
    audioUnlocked && status === "branch" && matchedBonus
  );
  const effectiveSelectedPart =
    audioUnlocked &&
    selectedPart &&
    !isBonusJobSelection &&
    !showActiveBonusCard
      ? selectedPart
      : null;
  const effectiveSelectedArea = audioUnlocked ? selectedArea : null;

  const diveChoice = useMemo(
    () =>
      resolvePartDiveAction({
        partKey: effectiveSelectedPart,
        scene: currentScene,
        scenePart: selectedScenePart,
        readyExplainerParts,
      }),
    [currentScene, effectiveSelectedPart, readyExplainerParts, selectedScenePart]
  );

  const bridgedConfirmCard = usePendingConfirmCard();
  const activeConfirmCard = confirmCard ?? bridgedConfirmCard;

  // Open the mobile Controls bottom sheet automatically when a voice confirm card arrives
  useEffect(() => {
    if (activeConfirmCard && !mobileSheetOpen) {
      if (typeof window !== "undefined" && window.innerWidth < 1024) {
        onMobileSheetOpenChange(true);
      }
    }
  }, [activeConfirmCard, mobileSheetOpen, onMobileSheetOpenChange]);

  const hasBuildGate =
    !audioUnlocked &&
    (typeof window === "undefined"
      ? true
      : gateReadiness.mounted ||
        Boolean(document.querySelector('[data-testid="build-progress"]')));
  const initialCanPlay = hasBuildGate ? gateReadiness.canPlay : true;
  const playDisabled =
    !audioUnlocked && (!initialCanPlay || gateReadiness.starting);
  const showPlayAnyway =
    !audioUnlocked &&
    gateReadiness.mounted &&
    !gateReadiness.canPlay &&
    !gateReadiness.isFailed;
  const playAnywayDisabled =
    !gateReadiness.canPlayNowAnyway || gateReadiness.starting;
  const playButtonLabel =
    !audioUnlocked && gateReadiness.starting
      ? "Starting…"
      : isPlaying
        ? "Pause"
        : !audioUnlocked && gateReadiness.isFailed
          ? "Unavailable"
          : "Play";
  const playButtonIcon = isPlaying
    ? "❚❚"
    : !audioUnlocked && !initialCanPlay
      ? "◌"
      : "▶";

  function handlePlayPause() {
    if (!audioUnlocked) {
      if (playDisabled) return;
      void triggerSidebarInitialPlay("play");
      return;
    }
    if (isPlaying) {
      pause("user");
    } else {
      play();
    }
  }

  function handlePlayAnyway() {
    if (audioUnlocked || playAnywayDisabled) return;
    void triggerSidebarInitialPlay("playAnyway");
  }

  function handleSoundToggle() {
    const wasMuted = muted;
    toggleMute();
    if (wasMuted) playUnmuteSound();
  }

  function handleTalkToAIClick() {
    if (!audioUnlocked) return;
    if (onTalkToAI) {
      onTalkToAI();
      return;
    }
    if (isVoicePaused) {
      play();
    } else {
      pause("voice");
      triggerTalkToAI({ focusTyping: effectiveMicMuted });
    }
  }

  const controlsBody = (
    <div className="flex flex-col gap-3">
      {/* 1. Primary Playback + Sound / Mic / Speed (sticky at top of mobile sheet so Play is never covered/scrolled off) */}
      <section
        aria-label="Playback controls"
        className="sticky top-0 z-10 -mx-1 space-y-2 bg-fg-sheet/98 px-1 pb-2 pt-0.5 lg:static lg:mx-0 lg:bg-transparent lg:p-0"
      >
        <button
          type="button"
          data-testid="controls-play-pause"
          data-tour="controls-play"
          data-play-state={audioUnlocked || initialCanPlay ? "on" : "off"}
          data-just-unlocked={
            !audioUnlocked && gateReadiness.justUnlocked ? "true" : "false"
          }
          disabled={playDisabled}
          aria-disabled={playDisabled}
          onClick={handlePlayPause}
          aria-label={isPlaying ? "Pause lesson" : "Play lesson"}
          title={isPlaying ? "Pause (Space)" : "Play (Space)"}
          className={`flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg border font-body text-sm font-bold transition disabled:cursor-not-allowed disabled:opacity-45 lg:h-10 lg:min-h-0 ${
            isPlaying
              ? "border-fg-forest/65 bg-fg-ochre/35 text-fg-forest shadow-[0_1px_0_rgba(36,86,66,0.12)] hover:bg-fg-ochre/55"
              : "border-fg-forest bg-fg-forest text-fg-sheet shadow-[0_2px_0_#183a2c] hover:bg-[#1c4434]"
          }`}
        >
          <span aria-hidden="true">{playButtonIcon}</span>
          <span>{playButtonLabel}</span>
        </button>

        {showPlayAnyway && (
          <button
            type="button"
            data-testid="controls-play-anyway"
            disabled={playAnywayDisabled}
            onClick={handlePlayAnyway}
            title={
              gateReadiness.canPlayNowAnyway
                ? "Start playing now before the full buffer is ready"
                : "Available as soon as unit 1 finishes drawing"
            }
            className="flex min-h-[44px] w-full items-center justify-center rounded-lg border border-[#8c9a8b] bg-fg-sheet px-2.5 font-label text-[11px] font-semibold text-fg-forest transition hover:border-fg-forest hover:bg-fg-ochre/25 disabled:cursor-not-allowed disabled:opacity-45 lg:h-8 lg:min-h-0"
          >
            Play now anyway
          </button>
        )}

        <div className="grid grid-cols-3 gap-1.5">
          {/* Sound */}
          <button
            type="button"
            data-testid="controls-sound"
            onClick={handleSoundToggle}
            aria-pressed={!muted}
            aria-label={muted ? "Unmute sound" : "Mute sound"}
            title={muted ? "Unmute sound (M)" : "Mute sound (M)"}
            className={`inline-flex min-h-[44px] items-center justify-center gap-1 rounded-lg border px-2 text-xs font-semibold transition lg:h-9 lg:min-h-0 ${
              !muted
                ? "border-fg-forest/55 bg-[#e6f0e5] text-fg-forest hover:border-fg-forest"
                : "border-[#b7baaa] bg-fg-sheet text-fg-muted hover:border-fg-forest hover:bg-fg-ochre/20 hover:text-fg-forest"
            }`}
          >
            <span aria-hidden="true">{muted ? "🔇" : "🔊"}</span>
            <span>{muted ? "Muted" : "Sound"}</span>
          </button>

          {/* Mic (on / muted) */}
          <button
            type="button"
            data-testid="controls-mic"
            data-mic-active={micActiveNow ? "true" : "false"}
            onClick={toggleMicMuted}
            aria-pressed={!effectiveMicMuted}
            aria-label={
              micUnavailable
                ? "Microphone unavailable — typing fallback active"
                : effectiveMicMuted
                  ? "Unmute hands-free microphone"
                  : "Mute hands-free microphone"
            }
            title={
              micUnavailable
                ? "Mic blocked — typing fallback active"
                : effectiveMicMuted
                  ? "Mic muted — tap to enable hands-free voice when paused"
                  : micActiveNow
                    ? "Listening now — tap to mute mic"
                    : "Mic armed (opens only while paused) — tap to mute"
            }
            className={`relative inline-flex min-h-[44px] items-center justify-center gap-1 rounded-lg border px-2 text-xs font-semibold transition lg:h-9 lg:min-h-0 ${
              micActiveNow
                ? "border-fg-russet bg-fg-russet/12 text-fg-russet"
                : !effectiveMicMuted
                  ? "border-fg-forest/55 bg-[#e6f0e5] text-fg-forest hover:border-fg-forest"
                  : "border-[#b7baaa] bg-fg-sheet text-fg-muted hover:border-fg-forest hover:bg-fg-ochre/20 hover:text-fg-forest"
            }`}
          >
            <span aria-hidden="true">{effectiveMicMuted ? "🎙✕" : "🎙"}</span>
            <span>{effectiveMicMuted ? "Off" : "Mic"}</span>
            {micActiveNow && (
              <span
                data-testid="controls-mic-pulse"
                className="h-1.5 w-1.5 rounded-full bg-fg-russet animate-ping"
              />
            )}
          </button>

          {/* Speed */}
          <button
            type="button"
            data-testid="controls-speed"
            onClick={cycleSpeed}
            aria-label={`Playback speed ${speed}x`}
            title="Change playback speed"
            className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-[#b7baaa] bg-fg-sheet px-2 font-label text-xs font-bold tabular-nums text-fg-forest transition hover:border-fg-forest hover:bg-fg-ochre/20 lg:h-9 lg:min-h-0"
          >
            {speed}×
          </button>
        </div>
      </section>

      {/* 2. 🎙 Talk to AI (pauses + listens via #53) */}
      <section aria-label="Voice assistant" className="border-t border-fg-line/80 pt-3">
        <button
          type="button"
          data-testid="controls-talk-to-ai"
          data-listening={isVoicePaused ? "true" : "false"}
          disabled={!audioUnlocked}
          onClick={() => {
            handleTalkToAIClick();
            onMobileSheetOpenChange(false);
          }}
          className={`flex min-h-[44px] w-full items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-left transition disabled:opacity-45 ${
            micActiveNow
              ? "border-fg-russet bg-fg-russet/10 text-fg-ink"
              : isVoicePaused
                ? "border-fg-forest bg-[#e6f0e5] text-fg-ink"
                : "border-[#8c9a8b] bg-fg-sheet text-fg-ink hover:border-fg-forest hover:bg-fg-ochre/20"
          }`}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span aria-hidden="true" className="text-base leading-none">
              🎙
            </span>
            <div className="min-w-0">
              <span className="block font-heading text-sm font-bold leading-tight text-fg-ink">
                {micActiveNow
                  ? "Listening…"
                  : isVoicePaused
                    ? "Assistant Ready"
                    : "Talk to AI"}
              </span>
              <span className="block truncate font-label text-[10px] text-fg-muted">
                {micActiveNow
                  ? "Ask out loud · tap to resume"
                  : isVoicePaused
                    ? "Type on stage · tap to resume"
                    : effectiveMicMuted
                      ? "Pauses · typing fallback"
                      : "Pauses & listens"}
              </span>
            </div>
          </div>

          {micActiveNow ? (
            <span className="relative flex h-2.5 w-2.5 shrink-0">
              <span className="absolute inline-flex h-full w-full rounded-full bg-fg-russet opacity-75 animate-ping" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-fg-russet" />
            </span>
          ) : (
            <span className="shrink-0 rounded-md border border-fg-forest/25 bg-fg-paper px-1.5 py-0.5 font-label text-[10px] font-bold text-fg-forest">
              {isVoicePaused ? "▶" : "Ask"}
            </span>
          )}
        </button>
      </section>

      {/* 3. Confirmations slot (#62's "Dive into D2?" card mounts here) */}
      <ConfirmCardSlot action={confirmCard}>{confirmSlot}</ConfirmCardSlot>

      {/* 4. Current part card actions (when a part or area is selected) */}
      <section
        data-testid="controls-part-section"
        data-tour="dive-section"
        aria-label="Selected part actions"
        className="border-t border-fg-line/80 pt-3"
      >
        <div className="mb-1.5 flex items-center justify-between">
          <span className="font-label text-[10px] font-bold uppercase tracking-[0.08em] text-fg-forest">
            Selected Part
          </span>
          {(effectiveSelectedPart || effectiveSelectedArea) && (
            <button
              type="button"
              data-testid="controls-part-clear"
              onClick={() => {
                if (selectedPart) selectPart(null);
                if (selectedArea) selectArea(null);
              }}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md px-2 py-0.5 font-label text-[10px] font-semibold text-fg-muted transition hover:bg-fg-paper hover:text-fg-ink lg:min-h-0 lg:min-w-0 lg:px-1.5"
            >
              Clear ×
            </button>
          )}
        </div>

        {showActiveBonusCard && matchedBonus ? (
          <div
            data-testid="controls-part-actions"
            className="space-y-1 rounded-lg border border-[#9fb9a9] bg-[#e6f0e5]/75 p-3"
          >
            <span className="inline-flex items-center gap-1 font-label text-[10px] font-bold uppercase tracking-wider text-fg-forest">
              <span aria-hidden="true">✦</span>
              <span>Bonus Dive-in</span>
            </span>
            <p className="font-heading text-sm font-bold text-fg-ink">
              {matchedBonus.title}
            </p>
          </div>
        ) : effectiveSelectedPart && diveChoice ? (
          <div
            data-testid="controls-part-actions"
            className="space-y-2.5 rounded-lg border border-[#c6c9b8] bg-[#faf7eb] p-3 shadow-[0_1px_0_rgba(35,54,45,0.06)]"
          >
            <div>
              <p className="font-heading text-sm font-bold text-fg-forest">
                {selectedScenePart?.name ??
                  matchedBonus?.title ??
                  formatSlugLabel(effectiveSelectedPart)}
              </p>
              {selectedScenePart?.note && (
                <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-fg-muted">
                  {selectedScenePart.note}
                </p>
              )}
            </div>

            {diveChoice.mode === "dive_in" ? (
              <button
                type="button"
                data-testid="controls-part-dive-in"
                data-tour="controls-dive"
                onClick={() => {
                  onDiveInPart?.(effectiveSelectedPart);
                  onMobileSheetOpenChange(false);
                }}
                className="flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-lg border border-fg-forest bg-fg-forest px-3 py-1.5 font-body text-xs font-bold text-fg-sheet shadow-[0_2px_0_#183a2c] transition hover:bg-[#1c4434] lg:min-h-0"
              >
                <span>{diveChoice.label}</span>
              </button>
            ) : (
              <button
                type="button"
                data-testid="controls-part-create-dive"
                data-tour="controls-dive"
                disabled={creatingDivePart === effectiveSelectedPart}
                onClick={() => {
                  onCreateDiveInPart?.(effectiveSelectedPart);
                  onMobileSheetOpenChange(false);
                }}
                className="flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-lg border border-fg-forest bg-fg-sheet px-3 py-1.5 font-body text-xs font-bold text-fg-forest transition hover:bg-fg-ochre/25 disabled:opacity-50 lg:min-h-0"
              >
                <span>
                  {creatingDivePart === effectiveSelectedPart
                    ? "Creating dive-in…"
                    : diveChoice.label}
                </span>
              </button>
            )}
          </div>
        ) : effectiveSelectedArea ? (
          <div
            data-testid="controls-part-actions"
            className="space-y-2.5 rounded-lg border border-[#c6c9b8] bg-[#faf7eb] p-3 shadow-[0_1px_0_rgba(35,54,45,0.06)]"
          >
            <div>
              <p className="font-heading text-sm font-bold text-fg-forest">
                Selected Area
              </p>
              <p className="mt-0.5 font-label text-[10px] text-fg-muted">
                {Math.round(effectiveSelectedArea.bbox.width)} ×{" "}
                {Math.round(effectiveSelectedArea.bbox.height)} px region
              </p>
            </div>
            <button
              type="button"
              data-testid="controls-part-create-dive"
              data-tour="controls-dive"
              disabled={creatingDivePart === "__area__"}
              onClick={() => {
                onCreateAreaDiveIn?.(effectiveSelectedArea);
                onMobileSheetOpenChange(false);
              }}
              className="flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-lg border border-fg-forest bg-fg-sheet px-3 py-1.5 font-body text-xs font-bold text-fg-forest transition hover:bg-fg-ochre/25 disabled:opacity-50 lg:min-h-0"
            >
              <span>
                {creatingDivePart === "__area__"
                  ? "Creating dive-in…"
                  : "✨ Create dive-in"}
              </span>
            </button>
          </div>
        ) : (
          <p className="rounded-lg border border-dashed border-fg-line bg-[#faf7eb]/80 px-3 py-2.5 text-[11px] leading-relaxed text-fg-muted">
            Click any labelled part on the stage to dive in or create a custom
            dive-in.
          </p>
        )}
      </section>

      {/* 4b. Bonus Level Ready card slot (below Selected Part, never over the video stage) */}
      <BonusReadySidebarSlot
        onAfterAction={() => onMobileSheetOpenChange(false)}
      />

      {/* 5. Finish button (appears at end of lesson → opens EndScreen + leaderboard) */}
      {canFinish && onFinishLesson && (
        <section
          aria-label="Finish lesson"
          className="border-t border-fg-line/80 pt-3"
        >
          <button
            type="button"
            data-testid="controls-finish-btn"
            onClick={() => {
              onFinishLesson();
              onMobileSheetOpenChange(false);
            }}
            className="flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-lg border border-fg-forest bg-fg-forest py-2 font-body text-xs font-bold text-fg-sheet shadow-[0_2px_0_#183a2c] transition hover:bg-[#1c4434] lg:min-h-0"
          >
            <span aria-hidden="true">★</span>
            <span>Finish Lesson</span>
          </button>
        </section>
      )}
    </div>
  );

  return (
    <>
      {/* Desktop right-hand Field-note Controls card: starts open (w-72), collapses to thin rail (w-12) */}
      <aside
        data-testid="controls-panel"
        data-open={panelOpen ? "true" : "false"}
        aria-label="Lesson controls"
        className={`hidden shrink-0 border-l border-fg-line bg-fg-sheet/95 transition-[width] duration-200 lg:flex lg:h-full lg:flex-col ${
          panelOpen ? "w-72" : "w-12"
        }`}
      >
        {panelOpen ? (
          <>
            <div className="flex items-center justify-between gap-2 border-b border-fg-line bg-[#faf6e8] px-3.5 py-2.5">
              <div className="min-w-0">
                <span className="block font-label text-[9px] font-bold uppercase tracking-[0.09em] text-fg-forest">
                  Field Notes
                </span>
                <h2 className="font-heading text-base font-bold leading-tight tracking-tight text-fg-ink">
                  Controls
                </h2>
              </div>
              <button
                type="button"
                data-testid="controls-panel-toggle"
                aria-expanded={true}
                aria-label="Collapse controls panel"
                title="Collapse controls"
                onClick={togglePanelOpen}
                className="grid h-7 w-7 place-items-center rounded-lg border border-[#b7baaa] bg-fg-sheet text-xs text-fg-forest transition hover:border-fg-forest hover:bg-fg-ochre/25"
              >
                ⇥
              </button>
            </div>

            <div
              className={`min-h-0 flex-1 overflow-y-auto p-3 ${styles.slimScroll}`}
            >
              {controlsBody}
            </div>
          </>
        ) : (
          <div className="flex h-full flex-col items-center gap-2 bg-[#faf6e8] py-2.5">
            <button
              type="button"
              data-testid="controls-panel-toggle"
              aria-expanded={false}
              aria-label="Expand controls panel"
              title="Expand controls"
              onClick={togglePanelOpen}
              className="grid h-8 w-8 place-items-center rounded-lg border border-[#b7baaa] bg-fg-sheet text-xs text-fg-forest transition hover:border-fg-forest hover:bg-fg-ochre/25"
            >
              ⇤
            </button>

            <button
              type="button"
              data-testid="controls-rail-play-pause"
              data-tour="controls-play"
              disabled={playDisabled}
              onClick={handlePlayPause}
              aria-label={isPlaying ? "Pause lesson" : "Play lesson"}
              title={isPlaying ? "Pause (Space)" : "Play (Space)"}
              className={`grid h-8 w-8 place-items-center rounded-lg border text-xs font-bold transition disabled:opacity-40 ${
                isPlaying
                  ? "border-fg-forest/65 bg-fg-ochre/35 text-fg-forest"
                  : "border-fg-forest bg-fg-forest text-fg-sheet"
              }`}
            >
              {playButtonIcon}
            </button>

            <button
              type="button"
              onClick={handleSoundToggle}
              aria-label={muted ? "Unmute sound" : "Mute sound"}
              title={muted ? "Unmute sound (M)" : "Mute sound (M)"}
              className={`grid h-8 w-8 place-items-center rounded-lg border text-xs transition ${
                !muted
                  ? "border-fg-forest/55 bg-[#e6f0e5] text-fg-forest"
                  : "border-[#b7baaa] bg-fg-sheet text-fg-muted"
              }`}
            >
              {muted ? "🔇" : "🔊"}
            </button>

            <button
              type="button"
              onClick={toggleMicMuted}
              aria-label={effectiveMicMuted ? "Unmute microphone" : "Mute microphone"}
              title={effectiveMicMuted ? "Unmute mic" : "Mute mic"}
              className={`grid h-8 w-8 place-items-center rounded-lg border text-xs transition ${
                micActiveNow
                  ? "border-fg-russet bg-fg-russet/12 text-fg-russet"
                  : !effectiveMicMuted
                    ? "border-fg-forest/55 bg-[#e6f0e5] text-fg-forest"
                    : "border-[#b7baaa] bg-fg-sheet text-fg-muted"
              }`}
            >
              {effectiveMicMuted ? "🎙✕" : "🎙"}
            </button>

            <button
              type="button"
              disabled={!audioUnlocked}
              onClick={handleTalkToAIClick}
              aria-label="Talk to AI"
              title="Talk to AI (pauses & listens)"
              className={`grid h-8 w-8 place-items-center rounded-lg border text-xs transition disabled:opacity-40 ${
                isVoicePaused
                  ? "border-fg-forest bg-[#e6f0e5] text-fg-forest"
                  : "border-[#b7baaa] bg-fg-sheet text-fg-forest hover:border-fg-forest hover:bg-fg-ochre/25"
              }`}
            >
              💬
            </button>

            {canFinish && onFinishLesson && (
              <button
                type="button"
                onClick={onFinishLesson}
                aria-label="Finish lesson"
                title="Finish lesson"
                className="mt-auto grid h-8 w-8 place-items-center rounded-lg border border-fg-forest bg-fg-forest text-xs font-bold text-fg-sheet"
              >
                ★
              </button>
            )}
          </div>
        )}
      </aside>

      {/* Mobile bottom sheet (< lg): chapters strip on top, controls as a bottom sheet */}
      <div
        data-testid="controls-bottom-sheet"
        data-open={mobileSheetOpen ? "true" : "false"}
        className="fixed inset-x-0 bottom-0 z-[42] lg:hidden"
      >
        {mobileSheetOpen && (
          <div
            aria-hidden="true"
            onClick={() => onMobileSheetOpenChange(false)}
            className="fixed inset-0 bg-fg-ink/30 backdrop-blur-[2px]"
          />
        )}

        <section
          aria-label="Controls bottom sheet"
          className="relative rounded-t-2xl border-t border-fg-line bg-fg-sheet/98 pb-[env(safe-area-inset-bottom,0px)] shadow-[0_-6px_24px_-8px_rgba(35,54,45,0.22)] backdrop-blur-md"
        >
          <div className="flex items-center justify-between gap-1.5 px-2.5 py-2 sm:gap-2 sm:px-3">
            {mobileSheetOpen ? (
              <span className="font-heading text-base font-bold tracking-tight text-fg-ink">
                Controls
              </span>
            ) : (
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-testid="controls-mobile-play-pause"
                  data-tour="controls-play"
                  disabled={playDisabled}
                  onClick={handlePlayPause}
                  aria-label={isPlaying ? "Pause lesson" : "Play lesson"}
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-fg-forest bg-fg-forest px-2.5 font-body text-xs font-bold text-fg-sheet disabled:opacity-45 sm:px-3.5"
                >
                  <span aria-hidden="true">{playButtonIcon}</span>
                  <span>{playButtonLabel}</span>
                </button>

                <button
                  type="button"
                  disabled={!audioUnlocked}
                  onClick={handleTalkToAIClick}
                  aria-label="Talk to AI"
                  className={`inline-flex min-h-[44px] items-center gap-1 rounded-lg border px-2.5 text-xs font-semibold disabled:opacity-45 sm:px-3 ${
                    micActiveNow
                      ? "border-fg-russet bg-fg-russet/12 text-fg-russet"
                      : "border-[#8c9a8b] bg-fg-sheet text-fg-forest"
                  }`}
                >
                  <span aria-hidden="true">🎙</span>
                  <span>{micActiveNow ? "Listening" : "Talk to AI"}</span>
                </button>

                {canFinish && onFinishLesson && (
                  <button
                    type="button"
                    onClick={onFinishLesson}
                    className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-fg-forest bg-fg-ochre/45 px-2.5 font-body text-xs font-bold text-fg-forest"
                  >
                    ★ Finish
                  </button>
                )}
              </div>
            )}

            <button
              type="button"
              data-testid="controls-sheet-handle"
              aria-expanded={mobileSheetOpen}
              onClick={() => onMobileSheetOpenChange(!mobileSheetOpen)}
              className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-lg border border-[#b7baaa] bg-fg-paper px-2.5 py-2 font-label text-[11px] font-semibold text-fg-forest sm:px-3"
            >
              {mobileSheetOpen ? "Close ▼" : "Controls ▲"}
            </button>
          </div>

          {mobileSheetOpen && (
            <div
              className={`max-h-[45dvh] overflow-y-auto border-t border-fg-line px-3.5 pb-4 pt-2.5 ${styles.slimScroll}`}
            >
              {controlsBody}
            </div>
          )}
        </section>
      </div>
    </>
  );
}

export default ControlsPanel;
