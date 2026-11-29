"use client";

import {
  type ComponentType,
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Player, type PlayerProps } from "@/components/player/Player";
import {
  getActiveDiveBadges,
  resolveBadgeTarget,
  type ActiveDiveBadge,
} from "@/components/player/badges";
import { QuizLayer } from "@/components/quiz/QuizLayer";
import { requestAreaExplainer } from "@/components/voice/area-select";
import {
  ensureBonusReadyNotification,
  NotificationBellDock,
  resetLessonNotifications,
  useBonusReadySidebarHost,
} from "@/components/voice/BonusNotifications";
import {
  broadcastFixtureRealtimeEvent,
  buildFixtureExplainerReadyEvent,
  resolvePartDiveAction,
} from "@/components/voice/dive-choice";
import {
  extractNavigatePayload,
  parseLocalVoiceCommand,
} from "@/components/voice/voice-control";
import {
  getLesson,
  getMyPoints,
  requestPartExplainer,
} from "@/lib/api";
import { isFixtureMode } from "@/lib/env";
import { useFlags } from "@/lib/flags";
import { usePlayerStore, type SelectedArea } from "@/lib/player-store";
import {
  explainerStatusToEvent,
  fetchExplainerStatus,
  isAuthoritativeRealtimeEvent,
  subscribe,
  trackExplainerJob,
} from "@/lib/realtime";
import { useSessionStore } from "@/lib/session-store";
import type {
  ExplainerReadyEvent,
  LessonResponse,
  PlayerInfo,
  Scene,
} from "@/lib/types";
import "@/app/lesson/lesson-brand.css";
import {
  BONUS_FAILED_DISPLAY_MS,
  ChaptersStrip,
  type FailedBonusItem,
  type RenderingBonusItem,
} from "./ChaptersStrip";
import { readFixtureMultiplierOverride } from "./BuildProgress";
import {
  clearPendingConfirmCard,
  dispatchVoiceCommand,
  setPendingConfirmCard,
  triggerTalkToAI,
  useVoicePillActive,
  type ConfirmCardAction,
} from "./ConfirmCard";
import { ControlsPanel } from "./ControlsPanel";
import { EndScreen } from "./EndScreen";
import styles from "./LessonShell.module.css";
import { ListeningIndicator } from "./ListeningIndicator";
import { PlateHeader } from "./PlateHeader";
import { StartGate } from "./StartGate";
import { TopBar } from "./TopBar";
import { Tour } from "./Tour";

const ShellPlayer = Player as ComponentType<
  PlayerProps & { showControls?: boolean }
>;

/**
 * Tracks the last `lessonId` that had audio unlocked in an active `LessonShell`
 * so navigating from one lesson (e.g. `demo-volcano`) to a new lesson resets
 * `audioUnlocked` and shows `BuildProgress` without affecting standalone tests.
 */
let lastUnlockedShellLessonId: string | null = null;
let sessionUnlockWatcherRegistered = false;

function ensureSessionUnlockWatcher(): void {
  if (sessionUnlockWatcherRegistered) return;
  sessionUnlockWatcherRegistered = true;
  useSessionStore.subscribe((state) => {
    if (!state.audioUnlocked) {
      lastUnlockedShellLessonId = null;
    }
  });
}

export interface LessonShellProps {
  lessonId: string;
  mode?: "creator" | "player";
  player?: PlayerInfo | null;
  playerBadge?: string | null;
  /** Optional confirmation card payload rendered in ControlsPanel's confirm slot (#62). */
  confirmCard?: ConfirmCardAction | null;
  /** Optional custom confirmation slot node rendered in ControlsPanel (#62). */
  confirmSlot?: ReactNode;
  /** Optional override for the Controls panel 🎙 Talk to AI action (#62). */
  onTalkToAI?: () => void;
}

/**
 * Lesson page shell v2 (zero-scroll dark theatre):
 * - Minimal TopBar: logo, level/scale, XP/streak, tour (ⓘ), share menu (⋯)
 * - Compact horizontal ChaptersStrip right under the TopBar (chapters, Q1/Q2, ✦ bonuses)
 * - Full 16:9 vector theatre stage (StartGate, ListeningIndicator, QuizLayer, Finish CTA → EndScreen)
 * - Collapsible right ControlsPanel (play/pause, sound, mic, speed, 🎙 Talk to AI,
 *   confirmations slot, selected part actions, Finish button); bottom sheet on mobile.
 * - Leaderboard is NEVER shown until the learner clicks Finish at the end of the lesson.
 */
export function LessonShell({
  lessonId,
  mode = "creator",
  player = null,
  playerBadge = null,
  confirmCard = null,
  confirmSlot,
  onTalkToAI,
}: LessonShellProps) {
  const effectiveBadge = player?.display_name ?? playerBadge;
  const { flags } = useFlags();
  useBonusReadySidebarHost();

  ensureSessionUnlockWatcher();

  const status = usePlayerStore((s) => s.status);
  const storeLessonId = usePlayerStore((s) => s.lessonId);
  const sceneIndex = usePlayerStore((s) => s.sceneIndex);
  const events = usePlayerStore((s) => s.events);
  const seek = usePlayerStore((s) => s.seek);
  const play = usePlayerStore((s) => s.play);
  const pause = usePlayerStore((s) => s.pause);
  const setStatus = usePlayerStore((s) => s.setStatus);
  const setProgress = usePlayerStore((s) => s.setProgress);
  const enterQuiz = usePlayerStore((s) => s.enterQuiz);
  const startBranch = usePlayerStore((s) => s.startBranch);
  const selectArea = usePlayerStore((s) => s.selectArea);
  const setPointsAndStreak = usePlayerStore((s) => s.setPointsAndStreak);

  const audioUnlocked = useSessionStore((s) => s.audioUnlocked);
  const speed = useSessionStore((s) => s.speed);
  const hydrateTourDone = useSessionStore((s) => s.hydrateTourDone);

  const [lesson, setLesson] = useState<LessonResponse | null>(null);
  const [clearedQuizIds, setClearedQuizIds] = useState<string[]>([]);
  const [insertedBonuses, setInsertedBonuses] = useState<ExplainerReadyEvent[]>(
    []
  );
  const [renderingBonuses, setRenderingBonuses] = useState<
    RenderingBonusItem[]
  >([]);
  const [failedBonuses, setFailedBonuses] = useState<FailedBonusItem[]>([]);
  const [creatingDivePart, setCreatingDivePart] = useState<string | null>(null);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [endScreenOpen, setEndScreenOpen] = useState(false);

  const prevLessonIdRef = useRef<string | null>(null);
  const isSwitchingLesson =
    (prevLessonIdRef.current !== null &&
      prevLessonIdRef.current !== lessonId) ||
    (lastUnlockedShellLessonId !== null &&
      lastUnlockedShellLessonId !== lessonId);
  const effectiveAudioUnlocked = audioUnlocked && !isSwitchingLesson;

  const activeQuizIdRef = useRef<string | null>(null);
  const audioUnlockedRef = useRef(effectiveAudioUnlocked);
  audioUnlockedRef.current = effectiveAudioUnlocked;
  const fixtureJobTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map()
  );
  const failedJobTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map()
  );

  // Record which lesson unlocked audio so navigating to a different lesson resets StartGate
  useEffect(() => {
    if (audioUnlocked && !isSwitchingLesson) {
      lastUnlockedShellLessonId = lessonId;
    }
  }, [audioUnlocked, isSwitchingLesson, lessonId]);

  // Reset per-lesson state (selected part, area, info card, transcript, quiz, StartGate) on lesson change
  useEffect(() => {
    const prevId = prevLessonIdRef.current;
    const switchedInPlace = prevId !== null && prevId !== lessonId;
    const switchedAcrossMount =
      lastUnlockedShellLessonId !== null &&
      lastUnlockedShellLessonId !== lessonId;
    const st = usePlayerStore.getState();
    const storeHasForeignLesson =
      st.lessonId !== null && st.lessonId !== lessonId;

    prevLessonIdRef.current = lessonId;

    // Clear any pending fixture bonus or failed-row timers from the previous lesson
    for (const timer of fixtureJobTimersRef.current.values()) {
      clearTimeout(timer);
    }
    fixtureJobTimersRef.current.clear();
    for (const timer of failedJobTimersRef.current.values()) {
      clearTimeout(timer);
    }
    failedJobTimersRef.current.clear();

    if (switchedInPlace || switchedAcrossMount || storeHasForeignLesson) {
      activeQuizIdRef.current = null;
      clearPendingConfirmCard();
      resetLessonNotifications();
      // Emit selectPart(null) & selectArea(null) so sibling VoiceLayer clears InfoCard + greeting/transcript
      if (st.selectedPart !== null) {
        st.selectPart(null);
      }
      if (st.selectedArea !== null) {
        st.selectArea(null);
      }

      if (switchedInPlace || switchedAcrossMount) {
        lastUnlockedShellLessonId = null;
        useSessionStore.getState().setAudioUnlocked(false);
        usePlayerStore.getState().reset(lessonId);
      } else {
        // Fresh mount where store held a foreign lessonId (e.g. demo-volcano -> new lesson without prior unlock)
        if (st.activeQuizId !== null) {
          st.exitQuiz({ correct: false, pointsDelta: 0 });
        }
        usePlayerStore.getState().reset(lessonId);
      }

      setLesson(null);
      setClearedQuizIds([]);
      setInsertedBonuses([]);
      setRenderingBonuses([]);
      setFailedBonuses([]);
      setCreatingDivePart(null);
      setMobileSheetOpen(false);
      setEndScreenOpen(false);
    } else if (st.lessonId === null) {
      if (st.selectedPart !== null) st.selectPart(null);
      if (st.selectedArea !== null) st.selectArea(null);
      st.setProgress({ lessonId });
    }
  }, [lessonId]);

  // Clean up any scheduled fixture explainer or failed-row timers on unmount
  useEffect(() => {
    const timers = fixtureJobTimersRef.current;
    const failedTimers = failedJobTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
      for (const timer of failedTimers.values()) {
        clearTimeout(timer);
      }
      failedTimers.clear();
    };
  }, []);

  // Hydrate first-visit tour state on lesson/mode entry (shows Tour once per browser)
  useEffect(() => {
    hydrateTourDone();
  }, [hydrateTourDone, lessonId, mode]);

  // Load lesson metadata (scenes, segments, checkpoints, outro)
  useEffect(() => {
    let active = true;
    void getLesson(lessonId)
      .then((loaded) => {
        if (!active) return;
        setLesson(loaded);
      })
      .catch(() => {
        // Player handles offline/error gracefully
      });
    return () => {
      active = false;
    };
  }, [lessonId]);

  // Hydrate server points in live mode (skipped in joined player mode where lesson-scoped points come from join)
  useEffect(() => {
    if (isFixtureMode() || mode === "player" || player !== null) return;
    let active = true;
    void getMyPoints()
      .then((res) => {
        if (!active) return;
        const st = usePlayerStore.getState();
        if (
          st.points === 0 &&
          st.streak === 0 &&
          (res.total > 0 || res.streak > 0)
        ) {
          setPointsAndStreak(res.total, res.streak);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [lessonId, mode, player, setPointsAndStreak]);

  // Subscribe to realtime updates for chapters, inserted bonuses, and failed jobs.
  // In live mode, untrusted realtime events are treated as hints only and refetched
  // from the authoritative API before updating UI state.
  useEffect(() => {
    let active = true;

    const applyTrustedEvent = (ev: Parameters<Parameters<typeof subscribe>[1]>[0]) => {
      if (!active) return;
      if (ev.type === "scene.ready" && ev.scene) {
        const incoming = ev.scene;
        setLesson((prev) => {
          if (!prev) return prev;
          const exists = prev.scenes.some((s) => s.idx === incoming.idx);
          const nextScenes = exists
            ? prev.scenes.map((s) => (s.idx === incoming.idx ? incoming : s))
            : [...prev.scenes, incoming].sort((a, b) => a.idx - b.idx);
          return { ...prev, scenes: nextScenes };
        });
        return;
      }

      if (ev.type === "explainer.ready") {
        const prevFailedTimer = failedJobTimersRef.current.get(ev.job_id);
        if (prevFailedTimer) {
          clearTimeout(prevFailedTimer);
          failedJobTimersRef.current.delete(ev.job_id);
        }
        setFailedBonuses((prev) =>
          prev.some((f) => f.jobId === ev.job_id)
            ? prev.filter((f) => f.jobId !== ev.job_id)
            : prev
        );
        setRenderingBonuses((prev) =>
          prev.filter((job) => job.jobId !== ev.job_id)
        );
        setInsertedBonuses((prev) =>
          prev.some((b) => b.job_id === ev.job_id) ? prev : [...prev, ev]
        );
        ensureBonusReadyNotification(ev);
        return;
      }

      if (ev.type === "explainer.failed") {
        setRenderingBonuses((prev) =>
          prev.filter((job) => job.jobId !== ev.job_id)
        );
        setFailedBonuses((prev) =>
          prev.some((item) => item.jobId === ev.job_id)
            ? prev
            : [...prev, { jobId: ev.job_id }]
        );
        const prevTimer = failedJobTimersRef.current.get(ev.job_id);
        if (prevTimer) clearTimeout(prevTimer);
        const timer = setTimeout(() => {
          failedJobTimersRef.current.delete(ev.job_id);
          if (!active) return;
          setFailedBonuses((prev) =>
            prev.filter((item) => item.jobId !== ev.job_id)
          );
        }, BONUS_FAILED_DISPLAY_MS);
        failedJobTimersRef.current.set(ev.job_id, timer);
      }
    };

    const speedOverride = readFixtureMultiplierOverride();
    const unsubscribe = subscribe(
      lessonId,
      (ev) => {
        if (!active) return;
        if (isFixtureMode() || isAuthoritativeRealtimeEvent(ev)) {
          applyTrustedEvent(ev);
          return;
        }

        // Untrusted live broadcast hint -> refetch authoritative API data
        if (ev.type === "explainer.ready" || ev.type === "explainer.failed") {
          void fetchExplainerStatus(lessonId, ev.job_id).then((statusRes) => {
            if (!active || !statusRes) return;
            const authEv = explainerStatusToEvent(lessonId, statusRes);
            if (authEv) applyTrustedEvent(authEv);
          });
          return;
        }

        if (
          ev.type === "scene.ready" ||
          ev.type === "segment.ready" ||
          ev.type === "lesson.ready" ||
          ev.type === "story.ready"
        ) {
          void getLesson(lessonId)
            .then((loaded) => {
              if (!active) return;
              setLesson(loaded);
            })
            .catch(() => {});
        }
      },
      speedOverride !== undefined ? { speedMultiplier: speedOverride } : undefined
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [lessonId]);

  // Hold playback paused until the learner clicks ▶ Play on StartGate,
  // clear stale bonus job IDs from selectedPart when leaving a bonus branch,
  // and track cleared checkpoints via playerEvents
  useEffect(() => {
    const clearStaleBonusSelection = (endedKey?: string | null) => {
      const st = usePlayerStore.getState();
      const sel = st.selectedPart;
      if (!sel) return;
      const isJobId = sel === "bonus" || /^job[-_]/i.test(sel);
      const isScenePart = Boolean(
        lesson?.scenes
          .find((sc) => sc.idx === st.sceneIndex)
          ?.parts.some((p) => p.part_key === sel)
      );
      if (isJobId || (endedKey && sel === endedKey && !isScenePart)) {
        st.selectPart(null);
      }
    };

    const offState = events.on("stateChange", ({ prev, next }) => {
      if (!audioUnlockedRef.current && next === "playing") {
        usePlayerStore.getState().pause("user");
      }
      if (next !== "ended") {
        setEndScreenOpen(false);
      }
      if (prev === "branch" && next !== "branch") {
        clearStaleBonusSelection(usePlayerStore.getState().activeBranchPart);
      }
    });

    const offEndBranch = events.on("endBranch", ({ partKey }) => {
      clearStaleBonusSelection(partKey);
    });

    const offEnterQuiz = events.on("enterQuiz", ({ quizId }) => {
      activeQuizIdRef.current = quizId;
    });

    const offExitQuiz = events.on("exitQuiz", (result) => {
      const qid = activeQuizIdRef.current;
      activeQuizIdRef.current = null;
      if (result.correct && qid) {
        setClearedQuizIds((prev) =>
          prev.includes(qid) ? prev : [...prev, qid]
        );
      }
    });

    const offSeek = events.on("seek", ({ segmentIndex }) => {
      if (!lesson) return;
      const seg =
        lesson.segments.find((s) => s.idx === segmentIndex) ??
        lesson.segments[segmentIndex];
      const nextScene = lesson.scenes[seg ? seg.scene : segmentIndex];
      if (nextScene) {
        const cur = usePlayerStore.getState();
        const nextScale = nextScene.scale ?? cur.scaleLabel;
        if (cur.sceneIndex !== nextScene.idx || cur.scaleLabel !== nextScale) {
          setProgress({ sceneIndex: nextScene.idx, scaleLabel: nextScale });
        }
      }
    });

    return () => {
      offState();
      offEndBranch();
      offEnterQuiz();
      offExitQuiz();
      offSeek();
    };
  }, [events, lesson, setProgress]);

  const scenes = useMemo(() => lesson?.scenes ?? [], [lesson?.scenes]);
  const segments = lesson?.segments ?? [];
  const checkpoints = lesson?.checkpoints ?? [];

  const readyExplainerParts = useMemo(() => {
    const set = new Set<string>();
    for (const bonus of insertedBonuses) {
      if (bonus.part_key) set.add(bonus.part_key);
    }
    return set;
  }, [insertedBonuses]);

  const handleJumpToChapter = useCallback(
    (scene: Scene) => {
      setEndScreenOpen(false);
      const firstSeg = lesson?.segments.find((s) => s.scene === scene.idx);
      const startSec = firstSeg ? firstSeg.start_ms / 1000 : scene.idx * 8;
      const segIdx = firstSeg ? firstSeg.idx : scene.idx;
      setProgress({
        sceneIndex: scene.idx,
        ...(scene.scale ? { scaleLabel: scene.scale } : {}),
      });
      seek(startSec, segIdx);
      if (audioUnlockedRef.current) {
        play();
      }
    },
    [lesson?.segments, play, seek, setProgress]
  );

  const handleReplay = useCallback(() => {
    setEndScreenOpen(false);
    setClearedQuizIds([]);
    const firstScene = lesson?.scenes[0];
    setProgress({
      sceneIndex: 0,
      segmentIndex: 0,
      currentTime: 0,
      ...(firstScene?.scale ? { scaleLabel: firstScene.scale } : {}),
    });
    seek(0, 0);
    play();
  }, [lesson?.scenes, play, seek, setProgress]);

  const handleFinishLesson = useCallback(() => {
    if (usePlayerStore.getState().status !== "ended") {
      setStatus("ended");
    }
    setEndScreenOpen(true);
  }, [setStatus]);

  const handleRenderOfferJob = useCallback((job: RenderingBonusItem) => {
    const fallbackSceneIdx =
      typeof job.sceneIdx === "number"
        ? job.sceneIdx
        : usePlayerStore.getState().sceneIndex;
    setRenderingBonuses((prev) =>
      prev.some((item) => item.jobId === job.jobId)
        ? prev
        : [...prev, { ...job, sceneIdx: fallbackSceneIdx }]
    );
  }, []);

  const handleTalkToAI = useCallback(() => {
    if (onTalkToAI) {
      onTalkToAI();
      return;
    }
    const st = usePlayerStore.getState().status;
    if (st === "paused" || st === "listening" || st === "answering") {
      play();
    } else {
      const session = useSessionStore.getState();
      const needsTyping =
        session.micMuted ||
        session.micPermission === "denied" ||
        session.micPermission === "unavailable";
      pause("voice");
      triggerTalkToAI({ focusTyping: needsTyping });
    }
  }, [onTalkToAI, pause, play]);

  const handleDiveInPart = useCallback(
    (partKey: string) => {
      setEndScreenOpen(false);
      const currentScene =
        scenes.find((sc) => sc.idx === sceneIndex) ?? scenes[sceneIndex] ?? null;
      const partMeta =
        currentScene?.parts.find((p) => p.part_key === partKey) ??
        lesson?.parts.find((p) => p.part_key === partKey) ??
        null;
      const hasBonusExplainer =
        Boolean(partMeta?.has_explainer) || readyExplainerParts.has(partKey);

      if (hasBonusExplainer) {
        startBranch(partKey);
        return;
      }

      if (currentScene?.dive_into === partKey) {
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new KeyboardEvent("keydown", {
              code: "ArrowRight",
              key: "ArrowRight",
              bubbles: true,
            })
          );
        }
        const afterStatus = usePlayerStore.getState().status;
        if (afterStatus === "diving" || afterStatus === "playing") {
          return;
        }
        const nextScene = scenes.find((sc) => sc.idx === currentScene.idx + 1);
        if (nextScene) {
          handleJumpToChapter(nextScene);
          return;
        }
      }

      startBranch(partKey);
    },
    [
      handleJumpToChapter,
      lesson?.parts,
      readyExplainerParts,
      sceneIndex,
      scenes,
      startBranch,
    ]
  );

  const scheduleFixtureBonusReady = useCallback(
    (options: {
      jobId: string;
      partKey?: string | null;
      partName?: string | null;
      isArea?: boolean;
    }) => {
      if (!isFixtureMode()) return;
      const prevTimer = fixtureJobTimersRef.current.get(options.jobId);
      if (prevTimer) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        fixtureJobTimersRef.current.delete(options.jobId);
        const event = buildFixtureExplainerReadyEvent({
          lessonId,
          jobId: options.jobId,
          partKey: options.partKey,
          partName: options.partName,
          isArea: options.isArea,
          lesson,
          sceneIndex,
        });
        const delivered = broadcastFixtureRealtimeEvent(event);
        if (!delivered) {
          setRenderingBonuses((prev) =>
            prev.filter((job) => job.jobId !== event.job_id)
          );
          setInsertedBonuses((prev) =>
            prev.some((b) => b.job_id === event.job_id) ? prev : [...prev, event]
          );
        }
      }, 1500);
      fixtureJobTimersRef.current.set(options.jobId, timer);
    },
    [lesson, lessonId, sceneIndex]
  );

  const handleCreateDiveInPart = useCallback(
    async (partKey: string) => {
      if (creatingDivePart) return;
      setCreatingDivePart(partKey);
      try {
        const currentScene =
          scenes.find((sc) => sc.idx === sceneIndex) ??
          scenes[sceneIndex] ??
          null;
        const partMeta =
          currentScene?.parts.find((p) => p.part_key === partKey) ??
          lesson?.parts.find((p) => p.part_key === partKey) ??
          null;
        const displayName =
          partMeta?.name ??
          partKey
            .split(/[-_]+/)
            .filter(Boolean)
            .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
            .join(" ");

        const created = await requestPartExplainer(lessonId, partKey, {
          question: `Dive deeper into ${displayName}`,
        });
        handleRenderOfferJob({
          jobId: created.job_id,
          label: displayName,
          etaSeconds: 20,
          partKey,
          sceneIdx: currentScene?.idx ?? sceneIndex,
        });
        if (!isFixtureMode() && created.job_id) {
          trackExplainerJob(lessonId, created.job_id);
        }
        scheduleFixtureBonusReady({
          jobId: created.job_id,
          partKey,
          partName: displayName,
          isArea: false,
        });
        play();
      } catch {
        // Ignore transient request failures; learner stays in control
      } finally {
        setCreatingDivePart(null);
      }
    },
    [
      creatingDivePart,
      handleRenderOfferJob,
      lesson?.parts,
      lessonId,
      play,
      sceneIndex,
      scenes,
      scheduleFixtureBonusReady,
    ]
  );

  const handleCreateAreaDiveIn = useCallback(
    async (area: SelectedArea) => {
      if (creatingDivePart) return;
      setCreatingDivePart("__area__");
      try {
        const created = await requestAreaExplainer(lessonId, area);
        selectArea(null);
        handleRenderOfferJob({
          jobId: created.job_id,
          label: "Selected area",
          etaSeconds: 20,
          sceneIdx: sceneIndex,
        });
        if (!isFixtureMode() && created.job_id) {
          trackExplainerJob(lessonId, created.job_id);
        }
        scheduleFixtureBonusReady({
          jobId: created.job_id,
          partKey: null,
          isArea: true,
        });
        play();
      } catch {
        // Ignore transient request failures
      } finally {
        setCreatingDivePart(null);
      }
    },
    [
      creatingDivePart,
      handleRenderOfferJob,
      lessonId,
      play,
      sceneIndex,
      scheduleFixtureBonusReady,
      selectArea,
    ]
  );

  const voicePillActive = useVoicePillActive();

  const handleListeningFormSubmitCapture = useCallback(
    (e: FormEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      const input = target?.querySelector?.<HTMLInputElement>(
        '[data-testid="listening-type-input"]'
      );
      const q = input?.value.trim() ?? "";
      if (!q) return;

      const currentScene =
        scenes.find((sc) => sc.idx === sceneIndex) ??
        scenes[sceneIndex] ??
        scenes[0] ??
        null;

      const liveBadges = getActiveDiveBadges();
      const activeBadges: ActiveDiveBadge[] =
        liveBadges.badges.length > 0 && liveBadges.sceneIndex === sceneIndex
          ? liveBadges.badges
          : (currentScene?.parts ?? []).map((p, idx) => ({
              label: `D${idx + 1}`,
              index: idx + 1,
              partKey: p.part_key,
              name: p.name,
              hasDive:
                currentScene?.dive_into === p.part_key ||
                Boolean(p.has_explainer) ||
                readyExplainerParts.has(p.part_key),
              isSceneDiveDoor: currentScene?.dive_into === p.part_key,
            }));

      const localNavRes = parseLocalVoiceCommand(q, activeBadges, currentScene);
      const nav = localNavRes ? extractNavigatePayload(localNavRes) : null;
      if (!nav) return;

      // Intercept local voice commands before ListeningIndicator sends them to plain /ask
      e.preventDefault();
      e.stopPropagation();

      if (dispatchVoiceCommand(q)) {
        return;
      }

      // Standalone fallback when LessonShell is rendered without a sibling VoiceLayer
      if (nav.action === "dive") {
        const matchedBadge =
          (nav.label ? resolveBadgeTarget(nav.label, activeBadges) : null) ??
          (nav.target ? resolveBadgeTarget(nav.target, activeBadges) : null) ??
          resolveBadgeTarget(q, activeBadges) ??
          (currentScene?.dive_into
            ? activeBadges.find((b) => b.partKey === currentScene.dive_into) ??
              null
            : null);

        const resolvedPartKey =
          matchedBadge?.partKey ??
          nav.target ??
          currentScene?.dive_into ??
          null;
        const resolvedLabel = matchedBadge?.label ?? nav.label ?? null;
        const partMeta = resolvedPartKey
          ? (currentScene?.parts.find((p) => p.part_key === resolvedPartKey) ??
            lesson?.parts.find((p) => p.part_key === resolvedPartKey) ??
            null)
          : null;
        const displayName =
          matchedBadge?.name ??
          partMeta?.name ??
          (resolvedPartKey
            ? resolvedPartKey
                .split(/[-_]+/)
                .filter(Boolean)
                .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
                .join(" ")
            : "this part");

        const diveChoice = resolvePartDiveAction({
          partKey: resolvedPartKey,
          scene: currentScene,
          scenePart: partMeta,
          readyExplainerParts,
        });
        const hasPreparedDive =
          Boolean(matchedBadge?.hasDive) || diveChoice?.mode === "dive_in";

        pause("voice");
        if (resolvedPartKey) {
          usePlayerStore.getState().selectPart(resolvedPartKey);
        }

        const cardTitle = resolvedLabel
          ? `Dive into ${resolvedLabel} · ${displayName}?`
          : `Dive into ${displayName}?`;

        setPendingConfirmCard({
          id: `dive-${resolvedPartKey ?? resolvedLabel ?? Date.now()}`,
          badge: resolvedLabel,
          title: cardTitle,
          subtitle: hasPreparedDive
            ? "Prepared dive-in ready"
            : "No dive-in yet — render while you keep watching",
          confirmLabel: hasPreparedDive ? "▶ Start dive" : "✨ Create dive-in",
          cancelLabel: "Not now",
          variant: hasPreparedDive ? "dive" : "create",
          onConfirm: () => {
            clearPendingConfirmCard();
            if (!resolvedPartKey) {
              play();
              return;
            }
            if (hasPreparedDive) {
              handleDiveInPart(resolvedPartKey);
            } else {
              void handleCreateDiveInPart(resolvedPartKey);
            }
          },
          onCancel: () => {
            clearPendingConfirmCard();
          },
        });
        return;
      }

      if (nav.action === "continue") {
        clearPendingConfirmCard();
        play();
        return;
      }

      if (nav.action === "pause") {
        pause("voice");
        return;
      }

      if (nav.action === "back") {
        clearPendingConfirmCard();
        const prevScene = scenes.find((sc) => sc.idx === Math.max(0, sceneIndex - 1));
        if (prevScene) handleJumpToChapter(prevScene);
        return;
      }

      if (nav.action === "next") {
        clearPendingConfirmCard();
        const nextScene = scenes.find((sc) => sc.idx === sceneIndex + 1);
        if (nextScene) handleJumpToChapter(nextScene);
        return;
      }

      if (nav.action === "replay") {
        clearPendingConfirmCard();
        if (currentScene) handleJumpToChapter(currentScene);
        return;
      }

      if (nav.action === "open" && nav.target) {
        clearPendingConfirmCard();
        pause("voice");
        usePlayerStore.getState().selectPart(nav.target);
      }
    },
    [
      handleCreateDiveInPart,
      handleDiveInPart,
      handleJumpToChapter,
      lesson?.parts,
      pause,
      play,
      readyExplainerParts,
      sceneIndex,
      scenes,
    ]
  );

  const scaleSpan = useMemo(() => {
    if (scenes.length < 2) return scenes[0]?.scale ?? null;
    const first = scenes[0]?.scale;
    const last = scenes[scenes.length - 1]?.scale;
    if (first && last && first !== last) return `${first} → ${last}`;
    return first ?? last ?? null;
  }, [scenes]);

  const currentSceneMeta =
    scenes.find((sc) => sc.idx === sceneIndex) ?? scenes[sceneIndex] ?? null;
  const plateNumberLabel = `Plate ${String(Math.max(1, sceneIndex + 1)).padStart(2, "0")}`;

  const isLessonStillBuilding = Boolean(
    lesson && (lesson.status === "queued" || lesson.status === "building")
  );
  const isEndedForThisLesson =
    !isSwitchingLesson &&
    !isLessonStillBuilding &&
    status === "ended" &&
    (storeLessonId === null || storeLessonId === lessonId);
  const isOnFinalChapter =
    effectiveAudioUnlocked &&
    !isLessonStillBuilding &&
    scenes.length > 0 &&
    sceneIndex >= scenes.length - 1;
  const canFinish =
    !endScreenOpen && (isEndedForThisLesson || isOnFinalChapter);

  return (
    <div
      data-testid="lesson-shell"
      data-shell-mode={mode}
      data-playback-speed={speed}
      className="lesson-field-guide flex min-h-dvh w-full flex-col overflow-x-hidden lg:h-dvh lg:overflow-hidden"
    >
      {/* 1. Field Guide TopBar: Wonderdive wordmark, level/scale, XP/streak paper tags, tour (i), menu (⋯) */}
      <TopBar
        lessonId={lessonId}
        mode={mode}
        player={player}
        playerBadge={effectiveBadge}
      />

      {/* 2. Notebook-tab ChaptersStrip right under the TopBar */}
      <ChaptersStrip
        lessonId={lessonId}
        scenes={scenes}
        segments={segments}
        checkpoints={checkpoints}
        clearedQuizIds={clearedQuizIds}
        insertedBonuses={insertedBonuses}
        renderingBonuses={renderingBonuses}
        failedBonuses={failedBonuses}
        onJumpToChapter={handleJumpToChapter}
        onTriggerCheckpoint={(quizId) => {
          setEndScreenOpen(false);
          enterQuiz(quizId);
        }}
        onStartBonus={(partKeyOrJobId) => {
          setEndScreenOpen(false);
          startBranch(partKeyOrJobId);
        }}
      />

      {/* 3. Main Field Guide workspace: Stage Plate + collapsible right Controls card */}
      <div className={`${styles.workspaceRow} flex min-h-0 flex-1 flex-col lg:flex-row`}>
        <main
          className={`${styles.stageColumn} flex-1 px-3 pt-2.5 sm:px-4 lg:p-3`}
        >
          <div
            data-testid="stage-plate"
            className={`${styles.stagePlate} ${
              !effectiveAudioUnlocked ? styles.gateActive : ""
            }`}
          >
            {/* Field Guide plate header: plate number, active chapter title, proof chip, scale */}
            <PlateHeader
              lesson={lesson}
              scenes={scenes}
              scene={currentSceneMeta}
              plateNumberLabel={plateNumberLabel}
            />

            <div
              className={`${styles.stageFrame} ${styles.playerHost} ${
                !effectiveAudioUnlocked ? styles.gateActive : ""
              }`}
            >
              {/* Vector stage (controls row hidden; keyboard shortcuts active; F13 art unchanged) */}
              <ShellPlayer
                key={`player:${lessonId}`}
                lessonId={lessonId}
                showControls={false}
                realtimeSpeedMultiplier={readFixtureMultiplierOverride()}
              />

              {/* First-open Start Gate (unlocks AudioContext + prompts mic once) */}
              {!effectiveAudioUnlocked && (
                <StartGate
                  key={`gate:${lessonId}`}
                  lessonId={lessonId}
                  title={lesson?.title ?? "Interactive Lesson"}
                  chapterCount={scenes.length || 6}
                  scaleSpan={scaleSpan}
                  realtimeSpeedMultiplier={readFixtureMultiplierOverride()}
                />
              )}

              {/* Hands-free listening indicator / typing fallback (ONLY while paused and no VoiceLayer pill is active) */}
              {flags.FLAG_VOICE_AGENT && !voicePillActive && (
                <div
                  className="contents"
                  onSubmitCapture={handleListeningFormSubmitCapture}
                >
                  <ListeningIndicator
                    key={`listen:${lessonId}`}
                    lessonId={lessonId}
                    onRenderOfferJob={handleRenderOfferJob}
                  />
                </div>
              )}

              {/* Boss Checkpoint overlay (portals onto stage; zero bottom bar) */}
              {flags.FLAG_QUIZ && (
                <QuizLayer key={`quiz:${lessonId}`} lessonId={lessonId} />
              )}

              {/* End-of-lesson Finish CTA (leaderboard NEVER shown until learner clicks Finish) */}
              {isEndedForThisLesson && !endScreenOpen && (
                <div
                  data-testid="lesson-finish-gate"
                  data-player-ui="true"
                  onClick={(e) => e.stopPropagation()}
                  onPointerMove={(e) => e.stopPropagation()}
                  className="fixed inset-x-2.5 bottom-[calc(4.75rem+env(safe-area-inset-bottom,0px))] top-[6.75rem] z-30 flex flex-col items-center justify-center overflow-y-auto rounded-xl bg-fg-paper/92 p-4 text-center text-fg-ink backdrop-blur-sm sm:p-5 lg:absolute lg:inset-0"
                >
                  <div className="fg-tape-card my-auto flex w-full max-w-md flex-col items-center gap-3.5 rounded-xl border border-fg-line bg-fg-sheet p-5 shadow-[4px_6px_0_rgba(36,86,66,0.10)] sm:p-6">
                    <span className="inline-flex items-center gap-1 rounded-[4px] border border-fg-forest/25 bg-[#f2cf83]/90 px-3 py-0.5 font-label text-[11px] font-bold uppercase tracking-wider text-fg-forest">
                      ★ All Chapters Complete
                    </span>
                    <h2 className="font-heading text-xl font-bold tracking-tight text-fg-ink sm:text-2xl">
                      {lesson?.title ?? "Lesson Complete"}
                    </h2>
                    <p className="text-xs leading-relaxed text-fg-muted sm:text-sm">
                      {lesson?.outro ||
                        "Ready to see your final score and leaderboard standing?"}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center justify-center gap-2.5">
                      <button
                        type="button"
                        data-testid="finish-lesson-btn"
                        onClick={handleFinishLesson}
                        className="btn-arcade min-h-[44px] min-w-[160px] px-6 py-2.5 text-sm"
                      >
                        ★ Finish
                      </button>
                      <button
                        type="button"
                        data-testid="finish-gate-replay-btn"
                        onClick={handleReplay}
                        className="btn-console min-h-[44px] px-4 py-2.5 text-xs sm:text-sm"
                      >
                        ↺ Replay
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* End screen with score, streak, live leaderboard, share, replay (ONLY after Finish) */}
              {endScreenOpen && (
                <EndScreen
                  lessonId={lessonId}
                  title={lesson?.title ?? "Lesson Complete"}
                  outro={lesson?.outro}
                  player={player}
                  playerBadge={effectiveBadge}
                  onReplay={handleReplay}
                />
              )}
            </div>
          </div>
        </main>

        {/* Notification bell dock in the gutter next to the stage (never over the video) */}
        <NotificationBellDock />

        {/* Collapsible right Controls panel (desktop) / bottom sheet (phone) */}
        <ControlsPanel
          scenes={scenes}
          allParts={lesson?.parts ?? []}
          insertedBonuses={insertedBonuses}
          readyExplainerParts={readyExplainerParts}
          creatingDivePart={creatingDivePart}
          confirmCard={confirmCard}
          confirmSlot={confirmSlot}
          canFinish={canFinish}
          mobileSheetOpen={mobileSheetOpen}
          onMobileSheetOpenChange={setMobileSheetOpen}
          onTalkToAI={handleTalkToAI}
          onDiveInPart={handleDiveInPart}
          onCreateDiveInPart={(partKey) => void handleCreateDiveInPart(partKey)}
          onCreateAreaDiveIn={(area) => void handleCreateAreaDiveIn(area)}
          onFinishLesson={handleFinishLesson}
        />
      </div>

      {/* 4-step first-visit tour (skippable, replayable from TopBar ⓘ) */}
      <Tour />
    </div>
  );
}

export default LessonShell;
