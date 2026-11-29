"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { playAttentionCue } from "@/components/hud/sfx";
import {
  getLesson,
  requestPartExplainer,
  synthesizeSpeech,
} from "@/lib/api";
import { isFixtureMode } from "@/lib/env";
import { useFlags } from "@/lib/flags";
import {
  createGradiumMic,
  type GradiumMicOptions,
  type GradiumMicSession,
  type MicSessionState,
} from "@/lib/gradium-mic";
import {
  computeDiveBadgeLayout,
  getActiveDiveBadges,
  resolveBadgeForPart,
  resolveBadgeTarget,
  useActiveDiveBadges,
  type ActiveDiveBadge,
} from "@/components/player/badges";
import {
  clearPendingConfirmCard,
  setPendingConfirmCard,
  setVoicePillActive,
  subscribeTalkToAI,
  subscribeVoiceCommand,
  usePendingConfirmCard,
} from "@/components/shell/ConfirmCard";
import {
  HOVER_OUT_COUNTDOWN_WINDOW_MS,
  usePlayerStore,
  type SelectedArea,
  type VoiceEngagement,
} from "@/lib/player-store";
import {
  explainerStatusToEvent,
  fetchExplainerStatus,
  isAuthoritativeRealtimeEvent,
  subscribe,
  trackExplainerJob,
} from "@/lib/realtime";
import { useSessionStore } from "@/lib/session-store";
import {
  RENDER_OFFER_TEXT,
  type AskResponse,
  type Audience,
  type ExplainerReadyEvent,
  type LessonResponse,
  type ScenePart,
} from "@/lib/types";
import { AreaSelectOverlay, wasRecentAreaDrag } from "./AreaSelectOverlay";
import {
  computeStageCardPosition,
  findStageContainer,
  findStageSvg,
  requestAreaExplainer,
  type ClientPoint,
} from "./area-select";
import {
  NotificationBellDock,
  pushLessonNotification,
  registerNotificationWatchHandler,
  resetLessonNotifications,
  setNotificationResearchEnabled,
  syncNotificationRenderingJobs,
  useLessonNotifications,
  type RenderingJob,
} from "./BonusNotifications";
import {
  broadcastFixtureRealtimeEvent,
  buildFixtureExplainerReadyEvent,
  resolvePartDiveAction,
} from "./dive-choice";
import {
  buildAreaGreeting,
  buildCreateDiveOfferLine,
  buildPartGreeting,
  resolvePartGreeting,
  type GreetingCache,
} from "./greeting";
import { InfoCard } from "./InfoCard";
import { FALLBACK_HEART_PARTS, useStagePartPicker } from "./PartPicker";
import { formatPartLabel } from "./safe-url";
import {
  playThroughSharedVoiceAudio,
  stopSharedVoiceAudio,
} from "./shared-audio";
import {
  askVoiceAgent,
  extractConfirmationRequired,
  extractNavigatePayload,
  submitAgentConfirmation,
  type VoiceAskResponse,
} from "./voice-control";

export const RENDER_OFFER_SPOKEN_LINE =
  "That's an interesting question! Let me draw that for you. Let's keep watching meanwhile.";

const HOVER_PART_SETTLE_MS = 110;
const DEFAULT_FIXTURE_EXPLAINER_DELAY_MS = 1800;
const CLICK_ANCHOR_RECENT_WINDOW_MS = 320;
const SPOKEN_REPLY_MAX_WAIT_MS = 12_000;

export interface VoiceLayerProps {
  lessonId?: string;
  className?: string;
  /** Optional dependency injection overrides for deterministic testing of Gradium mic. */
  micOverrides?: Partial<GradiumMicOptions>;
  /** Optional greeting cache override for unit tests. */
  greetingCache?: GreetingCache;
  /** Delay before emitting a canned `explainer.ready` event in fixture mode (default 1800 ms). */
  fixtureExplainerDelayMs?: number;
  /** Notification preview duration before collapsing into the bell button (default 1500 ms). */
  notificationPreviewMs?: number;
}

function dismissUnderlyingPlayerToast(): void {
  if (typeof document === "undefined") return;
  const clickDismiss = () => {
    document
      .querySelector<HTMLButtonElement>(
        '[data-stub="Player"] [aria-label="Dismiss bonus notification"]'
      )
      ?.click();
  };
  clickDismiss();
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(clickDismiss);
  }
  setTimeout(clickDismiss, 32);
}

export function VoiceLayer({
  lessonId = "heart",
  className = "",
  micOverrides,
  greetingCache,
  fixtureExplainerDelayMs = DEFAULT_FIXTURE_EXPLAINER_DELAY_MS,
  notificationPreviewMs,
}: VoiceLayerProps) {
  const { flags } = useFlags();
  const fixtureMode = isFixtureMode();
  const { dockHostCount, items: notificationItems } = useLessonNotifications();
  const activeBadgeSnapshot = useActiveDiveBadges();

  const status = usePlayerStore((s) => s.status);
  const playerMuted = usePlayerStore((s) => s.muted);
  const selectedPart = usePlayerStore((s) => s.selectedPart);
  const selectedArea = usePlayerStore((s) => s.selectedArea);
  const activeBranchPart = usePlayerStore((s) => s.activeBranchPart);
  const sceneIndex = usePlayerStore((s) => s.sceneIndex);
  const segmentIndex = usePlayerStore((s) => s.segmentIndex);
  const currentTime = usePlayerStore((s) => s.currentTime);
  const pause = usePlayerStore((s) => s.pause);
  const play = usePlayerStore((s) => s.play);
  const seek = usePlayerStore((s) => s.seek);
  const selectPart = usePlayerStore((s) => s.selectPart);
  const selectArea = usePlayerStore((s) => s.selectArea);
  const setStatus = usePlayerStore((s) => s.setStatus);
  const setProgress = usePlayerStore((s) => s.setProgress);
  const startBranch = usePlayerStore((s) => s.startBranch);
  const endBranch = usePlayerStore((s) => s.endBranch);
  const hoverListenGraceMs = usePlayerStore((s) => s.hoverListenGraceMs);
  const voiceTypingFocused = usePlayerStore((s) => s.voiceTypingFocused);
  const keepListeningPinned = usePlayerStore((s) => s.keepListeningPinned);
  const setVoiceEngagement = usePlayerStore((s) => s.setVoiceEngagement);
  const setVoiceTypingFocused = usePlayerStore((s) => s.setVoiceTypingFocused);
  const keepListening = usePlayerStore((s) => s.keepListening);

  const pendingConfirmCard = usePendingConfirmCard();

  const audioUnlocked = useSessionStore((s) => s.audioUnlocked);
  const micPermission = useSessionStore((s) => s.micPermission);
  const micMuted = useSessionStore((s) => s.micMuted);

  const [lesson, setLesson] = useState<LessonResponse | null>(null);
  const [stageRect, setStageRect] = useState<DOMRect | null>(null);
  const [hasLessonShell, setHasLessonShell] = useState(false);
  const [hasStartGateOverlay, setHasStartGateOverlay] = useState(false);

  // Explicit cursor click anchor for part/badge clicks (null on keyboard/voice -> anchors to badge)
  const [partClickAnchor, setPartClickAnchor] = useState<{
    partKey: string;
    point: ClientPoint;
  } | null>(null);
  const [measuredCardSize, setMeasuredCardSize] = useState<{
    width: number;
    height: number;
  } | null>(null);

  const [micState, setMicState] = useState<MicSessionState>("idle");
  const [liveTranscript, setLiveTranscript] = useState("");
  const [speechHeard, setSpeechHeard] = useState(false);
  const [activeConversationPart, setActiveConversationPart] = useState<
    string | null
  >(null);
  const [micError, setMicError] = useState<string | null>(null);
  const [isFixtureHandsFree, setIsFixtureHandsFree] = useState(false);
  const [pillTypedQuestion, setPillTypedQuestion] = useState("");
  const [voiceAssistantOpen, setVoiceAssistantOpen] = useState(false);
  const [pillTypingToggled, setPillTypingToggled] = useState(false);
  const [voiceSpokenReply, setVoiceSpokenReply] = useState<string | null>(null);
  const [clarifyOptions, setClarifyOptions] = useState<string[]>([]);
  const [isAgentSpeaking, setIsAgentSpeaking] = useState(false);
  const [isPendingSpokenResume, setIsPendingSpokenResume] = useState(false);
  const pillInputRef = useRef<HTMLInputElement | null>(null);

  const [greetingText, setGreetingText] = useState<string | null>(null);
  const [isGreetingSpeaking, setIsGreetingSpeaking] = useState(false);
  const [greetingTextOnly, setGreetingTextOnly] = useState(false);

  const [isAsking, setIsAsking] = useState(false);
  const [reply, setReply] = useState<AskResponse | null>(null);
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const [selectPartPromptText, setSelectPartPromptText] = useState<string | null>(
    null
  );
  const [diveLoading, setDiveLoading] = useState(false);
  const [readyExplainerParts, setReadyExplainerParts] = useState<Set<string>>(
    () => new Set()
  );
  const [readyExplainers, setReadyExplainers] = useState<ExplainerReadyEvent[]>(
    []
  );
  const [renderingJobs, setRenderingJobs] = useState<RenderingJob[]>([]);

  const micSessionRef = useRef<GradiumMicSession | null>(null);
  const greetingSeqRef = useRef(0);
  const attentionSeqRef = useRef(0);
  const hoverSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fixtureJobTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map()
  );
  const recentStageClickRef = useRef<{
    point: ClientPoint;
    atMs: number;
  } | null>(null);
  const explicitClickLockRef = useRef<{
    partKey: string;
    point: ClientPoint | null;
    atMs: number;
  } | null>(null);
  const suppressPartConversationRef = useRef<string | null>(null);
  const activeConversationPartRef = useRef<string | null>(null);
  const pendingQuestionRef = useRef<string | null>(null);
  pendingQuestionRef.current = pendingQuestion;

  // Audio plays only when StartGate unlocked Web Audio AND player sound is unmuted
  const isAudioMuted = !audioUnlocked || playerMuted;
  const isAudioMutedRef = useRef(isAudioMuted);
  isAudioMutedRef.current = isAudioMuted;

  const triggerAttentionTick = useCallback((tag: string) => {
    if (!useSessionStore.getState().audioUnlocked) return;
    if (usePlayerStore.getState().muted) return;
    playAttentionCue(tag);
  }, []);

  // Sync notification store configuration & Watch now action
  useEffect(() => {
    setNotificationResearchEnabled(flags.FLAG_RESEARCH);
  }, [flags.FLAG_RESEARCH]);

  useEffect(() => {
    syncNotificationRenderingJobs(renderingJobs);
  }, [renderingJobs]);

  useEffect(() => {
    registerNotificationWatchHandler((ev) => {
      dismissUnderlyingPlayerToast();
      startBranch(ev.part_key || ev.job_id);
    });
    return () => {
      registerNotificationWatchHandler(null);
    };
  }, [startBranch]);

  useEffect(() => {
    setReadyExplainers([]);
    return () => {
      resetLessonNotifications();
    };
  }, [lessonId]);

  const syncStageRect = useCallback(() => {
    if (typeof document === "undefined") return;
    const svg = findStageSvg(document);
    const container = findStageContainer(svg, document);
    if (container) {
      setStageRect(container.getBoundingClientRect());
    } else {
      setStageRect(null);
    }
    setHasLessonShell(Boolean(document.querySelector('[data-testid="lesson-shell"]')));
    setHasStartGateOverlay(Boolean(document.querySelector('[data-testid="start-gate"]')));
  }, []);

  useEffect(() => {
    syncStageRect();
    if (typeof window === "undefined") return;
    const onLayout = () => syncStageRect();
    window.addEventListener("resize", onLayout);
    window.addEventListener("scroll", onLayout, true);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && typeof document !== "undefined") {
      const container = findStageContainer(findStageSvg(document), document);
      if (container) {
        observer = new ResizeObserver(onLayout);
        observer.observe(container);
      }
    }

    return () => {
      window.removeEventListener("resize", onLayout);
      window.removeEventListener("scroll", onLayout, true);
      observer?.disconnect();
    };
  }, [audioUnlocked, sceneIndex, selectedArea, selectedPart, status, syncStageRect]);

  // Track recent pointer clicks inside the stage so proximity label clicks also anchor at the cursor
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onPointer = (ev: MouseEvent) => {
      const target = ev.target as Element | null;
      if (!target || target.closest('[data-stub="VoiceLayer"]')) return;
      const hasCoords =
        Number.isFinite(ev.clientX) &&
        Number.isFinite(ev.clientY) &&
        (ev.clientX !== 0 || ev.clientY !== 0);
      if (ev.detail === 0 && !hasCoords) return;

      const container = findStageContainer(findStageSvg(document), document);
      if (container && container.contains(target) && hasCoords) {
        recentStageClickRef.current = {
          point: { clientX: ev.clientX, clientY: ev.clientY },
          atMs: Date.now(),
        };
      }
    };
    document.addEventListener("click", onPointer, true);
    return () => document.removeEventListener("click", onPointer, true);
  }, []);

  // Load lesson metadata (`audience`, `language`, `scenes`, `parts`, `sources`)
  useEffect(() => {
    let active = true;
    void getLesson(lessonId)
      .then((loaded) => {
        if (!active) return;
        setLesson(loaded);
      })
      .catch(() => {
        // Keep graceful fallback parts if getLesson fails
      });
    return () => {
      active = false;
    };
  }, [lessonId]);

  const clearFixtureJobTimer = useCallback((jobId: string) => {
    const t = fixtureJobTimersRef.current.get(jobId);
    if (t !== undefined) {
      clearTimeout(t);
      fixtureJobTimersRef.current.delete(jobId);
    }
  }, []);

  // Subscribe to Realtime (`scene.ready`, `explainer.ready`, `explainer.failed`).
  // In live mode, untrusted broadcast events are treated as hints only and refetched
  // from the authoritative API before updating state or notifications.
  useEffect(() => {
    let active = true;

    const applyTrustedEvent = (event: Parameters<Parameters<typeof subscribe>[1]>[0]) => {
      if (!active) return;
      if (event.type === "scene.ready" && event.scene) {
        const incomingScene = event.scene;
        setLesson((prev) => {
          if (!prev) return prev;
          const exists = prev.scenes.some((s) => s.idx === incomingScene.idx);
          const nextScenes = exists
            ? prev.scenes.map((s) =>
                s.idx === incomingScene.idx ? incomingScene : s
              )
            : [...prev.scenes, incomingScene].sort((a, b) => a.idx - b.idx);
          return { ...prev, scenes: nextScenes };
        });
        return;
      }

      if (event.type === "explainer.ready") {
        clearFixtureJobTimer(event.job_id);
        dismissUnderlyingPlayerToast();
        setReadyExplainers((prev) => {
          const idx = prev.findIndex((item) => item.job_id === event.job_id);
          if (idx === -1) return [...prev, event];
          return prev.map((item, i) => (i === idx ? event : item));
        });
        if (event.part_key) {
          setReadyExplainerParts((prev) => {
            const next = new Set(prev);
            next.add(event.part_key!);
            return next;
          });
        }
        setRenderingJobs((prev) =>
          prev.filter((job) => job.jobId !== event.job_id)
        );
        pushLessonNotification(
          {
            id: event.job_id || `ready-${Date.now()}`,
            kind: "bonus_ready",
            title: event.title,
            readyEvent: event,
            sources: event.sources,
          },
          { previewMs: notificationPreviewMs }
        );
        return;
      }

      if (event.type === "explainer.failed") {
        clearFixtureJobTimer(event.job_id);
        setRenderingJobs((prev) =>
          prev.filter((job) => job.jobId !== event.job_id)
        );
        pushLessonNotification(
          {
            id: event.job_id || `failed-${Date.now()}`,
            kind: "bonus_failed",
            failedEvent: event,
            sources: event.sources,
          },
          { previewMs: notificationPreviewMs }
        );
      }
    };

    const unsubscribe = subscribe(lessonId, (event) => {
      if (!active) return;
      if (isFixtureMode() || isAuthoritativeRealtimeEvent(event)) {
        applyTrustedEvent(event);
        return;
      }

      // Untrusted live broadcast hint -> refetch authoritative API data
      if (event.type === "explainer.ready" || event.type === "explainer.failed") {
        void fetchExplainerStatus(lessonId, event.job_id).then((statusRes) => {
          if (!active || !statusRes) return;
          const authEv = explainerStatusToEvent(lessonId, statusRes);
          if (authEv) applyTrustedEvent(authEv);
        });
        return;
      }

      if (
        event.type === "scene.ready" ||
        event.type === "segment.ready" ||
        event.type === "lesson.ready" ||
        event.type === "story.ready"
      ) {
        void getLesson(lessonId)
          .then((loaded) => {
            if (!active) return;
            setLesson(loaded);
          })
          .catch(() => {});
      }
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [clearFixtureJobTimer, lessonId, notificationPreviewMs]);

  const audience: Audience = lesson?.audience ?? "teen";
  const currentScene =
    lesson?.scenes.find((s) => s.idx === sceneIndex) ??
    lesson?.scenes[sceneIndex] ??
    lesson?.scenes[0] ??
    null;

  const stageLevelBadgeAttr =
    typeof document !== "undefined"
      ? (document
          .querySelector("[data-stage-level-badge]")
          ?.getAttribute("data-stage-level-badge") ?? null)
      : null;

  const isBonusPlate =
    stageLevelBadgeAttr !== null
      ? stageLevelBadgeAttr === "bonus"
      : Boolean(
          activeBadgeSnapshot.isBonus ||
            status === "branch" ||
            (activeBranchPart !== null &&
              activeBadgeSnapshot.badges.length === 0)
        );

  const activePlateScene = isBonusPlate ? null : currentScene;

  const activeBonusExplainer = useMemo((): ExplainerReadyEvent | null => {
    if (!isBonusPlate) return null;
    const candidates: ExplainerReadyEvent[] = [...readyExplainers];
    for (const item of notificationItems) {
      if (
        item.readyEvent &&
        !candidates.some((c) => c.job_id === item.readyEvent!.job_id)
      ) {
        candidates.push(item.readyEvent);
      }
    }
    if (candidates.length === 0) return null;

    const stageSvgUrl = activeBadgeSnapshot.svgUrl ?? null;
    if (stageSvgUrl) {
      const bySvg = candidates.find((exp) =>
        exp.segments?.some((seg) => seg.svg === stageSvgUrl)
      );
      if (bySvg) return bySvg;
    }

    const stageBadgeTitle =
      typeof document !== "undefined"
        ? (document
            .querySelector('[data-stage-level-badge="bonus"]')
            ?.textContent?.replace(/^★\s*Bonus\s*·\s*/i, "")
            .trim() ?? null)
        : null;
    if (stageBadgeTitle) {
      const byTitle = candidates.find(
        (exp) => exp.title.trim() === stageBadgeTitle
      );
      if (byTitle) return byTitle;
    }

    if (activeBranchPart) {
      const byBranch = candidates.find(
        (exp) =>
          exp.job_id === activeBranchPart || exp.part_key === activeBranchPart
      );
      if (byBranch) return byBranch;
    }

    return candidates[candidates.length - 1] ?? null;
  }, [
    activeBadgeSnapshot.svgUrl,
    activeBranchPart,
    isBonusPlate,
    notificationItems,
    readyExplainers,
  ]);

  const activePlateSources = useMemo(() => {
    if (
      isBonusPlate &&
      activeBonusExplainer?.sources &&
      activeBonusExplainer.sources.length > 0
    ) {
      return activeBonusExplainer.sources;
    }
    return lesson?.sources ?? [];
  }, [activeBonusExplainer, isBonusPlate, lesson?.sources]);

  const sceneParts: ScenePart[] = useMemo(() => {
    if (currentScene && currentScene.parts && currentScene.parts.length > 0) {
      return currentScene.parts;
    }
    if (lesson && lesson.parts && lesson.parts.length > 0) {
      const matching = lesson.parts.filter((p) => p.scene_idx === sceneIndex);
      return matching.length > 0 ? matching : lesson.parts;
    }
    return FALLBACK_HEART_PARTS;
  }, [currentScene, lesson, sceneIndex]);

  const allLessonParts: ScenePart[] = useMemo(() => {
    if (!lesson) return FALLBACK_HEART_PARTS;
    const byKey = new Map<string, ScenePart>();
    for (const part of lesson.parts ?? []) {
      byKey.set(part.part_key, part);
    }
    for (const scene of lesson.scenes ?? []) {
      for (const part of scene.parts ?? []) {
        if (!byKey.has(part.part_key) || scene.idx === sceneIndex) {
          byKey.set(part.part_key, part);
        }
      }
    }
    return byKey.size > 0 ? [...byKey.values()] : FALLBACK_HEART_PARTS;
  }, [lesson, sceneIndex]);

  /**
   * Single source of truth for the currently displayed block's `D1..Dn` badges
   * (main scene OR bonus/dive-in plate):
   * 1. Reads synced `DiveBadges` store snapshot (`useActiveDiveBadges` / `getActiveDiveBadges`).
   * 2. If a stage `<svg>` is mounted before `DiveBadges` effect has flushed (or in standalone
   *    stage tests), computes reading-order badges directly from that `<svg>` via `computeDiveBadgeLayout`.
   * 3. Falls back to `sceneParts` only when no stage `<svg>` exists on a main lesson scene.
   */
  const resolveActivePlateBadges = useCallback((): ActiveDiveBadge[] => {
    const live = getActiveDiveBadges();
    const domStageBadgeAttr =
      typeof document !== "undefined"
        ? (document
            .querySelector("[data-stage-level-badge]")
            ?.getAttribute("data-stage-level-badge") ?? null)
        : null;
    const liveIsBonus =
      domStageBadgeAttr !== null
        ? domStageBadgeAttr === "bonus"
        : Boolean(
            live.isBonus ||
              isBonusPlate ||
              usePlayerStore.getState().status === "branch"
          );

    const svg =
      typeof document !== "undefined" ? findStageSvg(document) : null;
    const domLabelKeys = svg
      ? Array.from(svg.querySelectorAll<SVGGElement>("g[data-label]"))
          .map((g) => (g.getAttribute("data-label") || "").trim())
          .filter(Boolean)
      : [];

    if (live.badges.length > 0) {
      const matchesDomLabels =
        domLabelKeys.length === 0 ||
        domLabelKeys.every((key) =>
          live.badges.some((b) => b.partKey === key)
        );
      if (liveIsBonus && Boolean(live.isBonus) && matchesDomLabels) {
        return live.badges;
      }
      if (
        !liveIsBonus &&
        !live.isBonus &&
        live.sceneIndex === sceneIndex &&
        matchesDomLabels
      ) {
        return live.badges;
      }
      if (liveIsBonus && !svg) {
        return live.badges;
      }
    }

    if (svg && domLabelKeys.length > 0) {
      const container = findStageContainer(svg, document);
      const rect = container?.getBoundingClientRect();
      const effectiveStageRect =
        rect && rect.width > 0 && rect.height > 0
          ? {
              left: rect.left,
              top: rect.top,
              width: rect.width,
              height: rect.height,
            }
          : { left: 0, top: 0, width: 640, height: 360 };
      const layout = computeDiveBadgeLayout({
        svg,
        stageRect: effectiveStageRect,
        scene: liveIsBonus ? null : currentScene,
        allParts: liveIsBonus ? [] : lesson?.parts,
        isBonus: liveIsBonus,
        readyExplainerParts: liveIsBonus ? undefined : readyExplainerParts,
      });
      if (layout.length > 0) {
        return layout.map((b) => ({
          label: b.label,
          index: b.index,
          partKey: b.partKey,
          name: b.name,
          hasDive: b.hasDive,
          isSceneDiveDoor: b.isSceneDiveDoor,
        }));
      }
    }

    if (liveIsBonus) {
      return live.badges;
    }

    return sceneParts.map((p, idx) => ({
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
  }, [
    currentScene,
    isBonusPlate,
    lesson?.parts,
    readyExplainerParts,
    sceneIndex,
    sceneParts,
  ]);

  const activePlateBadges = useMemo(() => {
    void activeBadgeSnapshot;
    return resolveActivePlateBadges();
  }, [activeBadgeSnapshot, resolveActivePlateBadges]);

  const findPartMeta = useCallback(
    (partKey: string | null | undefined): ScenePart | null => {
      if (!partKey) return null;
      if (isBonusPlate) {
        const badge = resolveBadgeForPart(partKey, resolveActivePlateBadges());
        if (!badge) return null;
        return {
          part_key: badge.partKey,
          scene_idx: sceneIndex,
          name: badge.name,
          note: "",
          note_audio_url: null,
          has_explainer: badge.hasDive,
        };
      }
      return (
        sceneParts.find((p) => p.part_key === partKey) ??
        allLessonParts.find((p) => p.part_key === partKey) ??
        null
      );
    },
    [
      allLessonParts,
      isBonusPlate,
      resolveActivePlateBadges,
      sceneIndex,
      sceneParts,
    ]
  );

  const selectedScenePart = useMemo(
    () => findPartMeta(selectedPart),
    [findPartMeta, selectedPart]
  );

  // Hydrate placeholder part description once `lesson` finishes loading (or bonus explainer arrives)
  useEffect(() => {
    const activePart = activeConversationPartRef.current;
    if (!activePart) return;
    if (isBonusPlate) {
      setReply((prev) => {
        if (!prev || prev.part_key !== activePart) return prev;
        if (prev.sources.length > 0 || activePlateSources.length === 0) {
          return prev;
        }
        return {
          ...prev,
          sources: activePlateSources,
        };
      });
      return;
    }
    if (!lesson) return;
    const partMeta = findPartMeta(activePart);
    if (!partMeta) return;

    setReply((prev) => {
      if (!prev || prev.part_key !== activePart) return prev;
      if (prev.text === partMeta.note && prev.sources.length > 0) return prev;
      return {
        ...prev,
        text: partMeta.note || prev.text,
        audio_url: partMeta.note_audio_url ?? prev.audio_url ?? null,
        offer_explainer: Boolean(partMeta.has_explainer),
        sources:
          prev.sources.length > 0 ? prev.sources : activePlateSources,
      };
    });
  }, [activePlateSources, findPartMeta, isBonusPlate, lesson]);

  const stopGreetingAudio = useCallback(() => {
    setIsGreetingSpeaking(false);
    stopSharedVoiceAudio();
  }, []);

  const setConversationPart = useCallback((partKey: string | null) => {
    activeConversationPartRef.current = partKey;
    setActiveConversationPart(partKey);
  }, []);

  const cancelMic = useCallback(() => {
    if (micSessionRef.current) {
      micSessionRef.current.cancel();
      micSessionRef.current = null;
    }
    setIsFixtureHandsFree(false);
    setMicState("idle");
  }, []);

  useEffect(() => {
    const timersMap = fixtureJobTimersRef.current;
    return () => {
      cancelMic();
      stopGreetingAudio();
      clearPendingConfirmCard();
      usePlayerStore.getState().setVoiceTypingFocused(false);
      usePlayerStore.getState().setVoiceEngagement("none");
      if (hoverSettleTimerRef.current) {
        clearTimeout(hoverSettleTimerRef.current);
      }
      for (const timer of timersMap.values()) {
        clearTimeout(timer);
      }
      timersMap.clear();
    };
  }, [cancelMic, stopGreetingAudio]);

  /**
   * Plays spoken agent/offer audio through the single shared voice `<audio>` element (#95).
   */
  const playSpokenLine = useCallback(
    async (
      offer: { text?: string; audio_url?: string | null },
      respectMute = false
    ): Promise<boolean> => {
      if (respectMute && isAudioMutedRef.current) {
        stopSharedVoiceAudio();
        return false;
      }

      if (offer.audio_url) {
        return playThroughSharedVoiceAudio({
          url: offer.audio_url,
          respectMute,
          isMuted: isAudioMutedRef.current,
        });
      }

      if (!fixtureMode && offer.text) {
        try {
          const wav = await synthesizeSpeech({
            text: (offer.text || RENDER_OFFER_TEXT).slice(0, 400),
            audience,
          });
          if (wav && wav.byteLength > 0) {
            return playThroughSharedVoiceAudio({
              wavBytes: wav,
              respectMute,
              isMuted: isAudioMutedRef.current,
            });
          }
        } catch {
          return false;
        }
      }

      return false;
    },
    [audience, fixtureMode]
  );

  /**
   * Plays a spoken agent/offer line and resolves ONLY once playback finishes (`onEnded`),
   * errors (`onError`), is interrupted (`onInterrupted`), or doesn't start — preventing
   * lesson narration (`play()`) or hands-free STT from overlapping the spoken reply.
   */
  const playSpokenLineAndWait = useCallback(
    async (
      offer: { text?: string; audio_url?: string | null },
      respectMute = false
    ): Promise<{ played: boolean; interrupted: boolean }> => {
      if (respectMute && isAudioMutedRef.current) {
        stopSharedVoiceAudio();
        return { played: false, interrupted: false };
      }

      let wavBytes: ArrayBuffer | null = null;
      const directUrl = offer.audio_url ?? null;

      if (!directUrl && !fixtureMode && offer.text) {
        try {
          const synthesized = await synthesizeSpeech({
            text: (offer.text || RENDER_OFFER_TEXT).slice(0, 400),
            audience,
          });
          if (synthesized && synthesized.byteLength > 0) {
            wavBytes = synthesized;
          }
        } catch {
          return { played: false, interrupted: false };
        }
      }

      if (!directUrl && !wavBytes) {
        return { played: false, interrupted: false };
      }

      setIsAgentSpeaking(true);
      return new Promise<{ played: boolean; interrupted: boolean }>((resolve) => {
        let settled = false;
        let safetyTimer: ReturnType<typeof setTimeout> | null = null;

        const finish = (played: boolean, interrupted: boolean) => {
          if (settled) return;
          settled = true;
          if (safetyTimer !== null) {
            clearTimeout(safetyTimer);
            safetyTimer = null;
          }
          setIsAgentSpeaking(false);
          resolve({ played, interrupted });
        };

        safetyTimer = setTimeout(() => {
          stopSharedVoiceAudio();
          finish(true, false);
        }, SPOKEN_REPLY_MAX_WAIT_MS);

        void playThroughSharedVoiceAudio({
          url: directUrl,
          wavBytes,
          respectMute,
          isMuted: isAudioMutedRef.current,
          onEnded: () => finish(true, false),
          onError: () => finish(false, false),
          onInterrupted: () => finish(false, true),
        }).then((started) => {
          if (!started) {
            finish(false, false);
          }
        });
      });
    },
    [audience, fixtureMode]
  );

  const resumePlaybackIfStillPaused = useCallback(() => {
    const latest = usePlayerStore.getState().status;
    if (
      latest === "paused" ||
      latest === "listening" ||
      latest === "answering"
    ) {
      play();
    }
  }, [play]);

  const handleTranscriptActivity = useCallback(
    (text: string) => {
      setLiveTranscript(text);
      if (text.trim()) {
        setSpeechHeard(true);
        const store = usePlayerStore.getState();
        store.setVoiceEngagement("engaged");
        if (store.status === "paused") {
          setStatus("listening");
        }
      }
    },
    [setStatus]
  );

  /**
   * Starts hands-free listening while paused using `lib/session-store.ts` state:
   * - Strictly checks `audioUnlocked && micPermission === "granted" && !micMuted`.
   * - Never asks for permission (`micPermission !== "granted"` stays silent and shows typing fallback).
   */
  const startHandsFreeListening = useCallback(
    (explicitPartKey?: string | null) => {
      cancelMic();
      setMicError(null);

      const curSession = useSessionStore.getState();
      if (
        !curSession.audioUnlocked ||
        curSession.micPermission !== "granted" ||
        curSession.micMuted
      ) {
        return;
      }

      const curPlayer = usePlayerStore.getState();
      if (
        (curPlayer.status === "paused" ||
          curPlayer.status === "listening" ||
          curPlayer.status === "answering") &&
        curPlayer.voiceEngagement === "none"
      ) {
        curPlayer.setVoiceEngagement("listening");
      }

      const targetPart =
        explicitPartKey !== undefined ? explicitPartKey : selectedPart;

      if (fixtureMode && !micOverrides) {
        setIsFixtureHandsFree(true);
        return;
      }

      const activeBadges = resolveActivePlateBadges();
      const keywordBoostList = [
        ...(isBonusPlate
          ? activeBadges.map((b) => b.name)
          : sceneParts.map((p) => p.name)
        ).filter(Boolean),
        ...activeBadges.map((b) => b.label),
      ];

      const sessionObj = createGradiumMic({
        lessonId,
        language: lesson?.language ?? "en",
        keywords: keywordBoostList,
        ...micOverrides,
        onStateChange: (next) => {
          setMicState(next);
        },
        onTranscript: (update) => {
          handleTranscriptActivity(update.text);
        },
        onTurnEnd: (finalText) => {
          micSessionRef.current = null;
          setMicState("idle");
          if (finalText.trim()) {
            handleTranscriptActivity(finalText);
            void submitAskRef.current?.(finalText.trim(), targetPart);
          }
        },
        onError: (err) => {
          micSessionRef.current = null;
          setMicState("error");
          setMicError(err.message);
        },
      });

      micSessionRef.current = sessionObj;
      void sessionObj.start();
    },
    [
      cancelMic,
      fixtureMode,
      handleTranscriptActivity,
      isBonusPlate,
      lesson?.language,
      lessonId,
      micOverrides,
      resolveActivePlateBadges,
      sceneParts,
      selectedPart,
    ]
  );

  const submitAskRef = useRef<
    ((rawQuestion: string, explicitPartKey?: string | null) => Promise<void>) | null
  >(null);
  const startPartConversationRef = useRef<
    ((partKey: string) => Promise<void>) | null
  >(null);
  const handlePreparedDiveInRef = useRef<((partKey: string) => void) | null>(
    null
  );
  const handleCreatePartDiveInRef = useRef<
    ((partKey: string) => Promise<void>) | null
  >(null);
  const scheduleFixtureExplainerReadyRef = useRef<
    | ((options: {
        jobId: string;
        partKey?: string | null;
        partName?: string | null;
        isArea?: boolean;
      }) => void)
    | null
  >(null);

  const buildFallbackSceneBadges = resolveActivePlateBadges;

  const handleVoiceResponse = useCallback(
    async (
      initialResponse: VoiceAskResponse,
      context: {
        questionText: string;
        partKeyToSend: string | null | undefined;
        activeBadges: readonly ActiveDiveBadge[];
      }
    ): Promise<void> => {
      let response = initialResponse;
      const { questionText, partKeyToSend, activeBadges } = context;

      if (
        fixtureMode &&
        partKeyToSend &&
        response.kind === "answer" &&
        response.part_key &&
        response.part_key !== partKeyToSend
      ) {
        const matchingPart = findPartMeta(partKeyToSend);
        if (matchingPart) {
          response = {
            kind: "answer",
            part_key: matchingPart.part_key,
            text:
              matchingPart.note ||
              `Explore how ${matchingPart.name.toLowerCase()} works in this scene.`,
            deeper_text: matchingPart.note || null,
            audio_url: matchingPart.note_audio_url ?? null,
            offer_explainer: Boolean(matchingPart.has_explainer),
            sources: activePlateSources.length > 0 ? activePlateSources : (response.sources ?? []),
          };
        }
      }

      // 1. ADK tool confirmation required (`confirmation_required: true | {...}`)
      const confirmationReq = extractConfirmationRequired(response);
      if (confirmationReq) {
        setClarifyOptions([]);
        const matchedBadge =
          (confirmationReq.badge
            ? resolveBadgeTarget(confirmationReq.badge, activeBadges)
            : null) ??
          (confirmationReq.partKey
            ? resolveBadgeTarget(confirmationReq.partKey, activeBadges)
            : null) ??
          resolveBadgeTarget(questionText, activeBadges) ??
          (partKeyToSend
            ? resolveBadgeTarget(partKeyToSend, activeBadges)
            : null);

        const resolvedPartKey =
          confirmationReq.partKey ??
          matchedBadge?.partKey ??
          partKeyToSend ??
          null;
        const resolvedBadge =
          confirmationReq.badge ?? matchedBadge?.label ?? null;
        const partMeta = findPartMeta(resolvedPartKey);
        const displayName =
          confirmationReq.partName ??
          matchedBadge?.name ??
          partMeta?.name ??
          (resolvedPartKey ? formatPartLabel(resolvedPartKey) : null);

        const diveChoice = resolvePartDiveAction({
          partKey: resolvedPartKey,
          scene: activePlateScene,
          scenePart: partMeta,
          readyExplainerParts: isBonusPlate ? undefined : readyExplainerParts,
        });
        const hasPreparedDive =
          confirmationReq.variant === "dive" ||
          Boolean(matchedBadge?.hasDive) ||
          diveChoice?.mode === "dive_in";

        pause("voice");
        if (resolvedPartKey) {
          setPartClickAnchor(null);
          suppressPartConversationRef.current = resolvedPartKey;
          selectPart(resolvedPartKey);
        }

        const spokenConfirmLine =
          response.text?.trim() ||
          (displayName
            ? `Sure! Should I start a dive into ${displayName}?`
            : "Would you like me to draw a bonus dive-in for that?");

        setReply(null);
        setGreetingText(null);
        setLiveTranscript("");
        setVoiceSpokenReply(spokenConfirmLine);
        setVoiceAssistantOpen(true);

        if (response.audio_url) {
          void playSpokenLine(
            { text: spokenConfirmLine, audio_url: response.audio_url },
            true
          );
        } else {
          triggerAttentionTick(`confirm-${++attentionSeqRef.current}`);
          void playSpokenLine({ text: spokenConfirmLine }, true);
        }

        const cardTitle =
          confirmationReq.title ||
          (resolvedBadge && displayName
            ? `Dive into ${resolvedBadge} · ${displayName}?`
            : displayName
              ? `Dive into ${displayName}?`
              : "Start this bonus dive-in?");

        const cardSubtitle =
          confirmationReq.subtitle ||
          (hasPreparedDive
            ? "Prepared dive-in ready"
            : "Draws a bonus dive-in while you keep watching");

        const capturedSessionId = response.session_id ?? null;

        setPendingConfirmCard({
          id:
            confirmationReq.callId ||
            `adk-confirm-${resolvedPartKey ?? Date.now()}`,
          badge: resolvedBadge,
          title: cardTitle,
          subtitle: cardSubtitle,
          confirmLabel: "▶ Start dive",
          cancelLabel: "Not now",
          variant: hasPreparedDive ? "dive" : "create",
          onConfirm: () => {
            clearPendingConfirmCard();
            setVoiceSpokenReply(null);
            setVoiceAssistantOpen(false);
            if (confirmationReq.callId) {
              setIsAsking(true);
              void submitAgentConfirmation(lessonId, {
                callId: confirmationReq.callId,
                confirmed: true,
                sceneIdx: usePlayerStore.getState().sceneIndex,
                t: usePlayerStore.getState().currentTime,
                partKey: resolvedPartKey,
                badges: buildFallbackSceneBadges(),
                sessionId: capturedSessionId,
              })
                .then((resumed) =>
                  handleVoiceResponse(resumed, {
                    questionText: confirmationReq.question || questionText,
                    partKeyToSend: resolvedPartKey,
                    activeBadges: buildFallbackSceneBadges(),
                  })
                )
                .catch((err) => {
                  setMicError(
                    err instanceof Error
                      ? err.message
                      : "Could not confirm dive-in right now."
                  );
                })
                .finally(() => {
                  setIsAsking(false);
                });
              return;
            }
            if (!resolvedPartKey) {
              play();
              return;
            }
            if (hasPreparedDive) {
              handlePreparedDiveInRef.current?.(resolvedPartKey);
            } else {
              void handleCreatePartDiveInRef.current?.(resolvedPartKey);
            }
          },
          onCancel: () => {
            clearPendingConfirmCard();
            setVoiceSpokenReply(null);
            if (confirmationReq.callId) {
              void submitAgentConfirmation(lessonId, {
                callId: confirmationReq.callId,
                confirmed: false,
                sceneIdx: usePlayerStore.getState().sceneIndex,
                t: usePlayerStore.getState().currentTime,
                partKey: resolvedPartKey,
                badges: buildFallbackSceneBadges(),
                sessionId: capturedSessionId,
              })
                .then((declined) => {
                  if (declined.audio_url) {
                    void playSpokenLine(
                      { text: declined.text, audio_url: declined.audio_url },
                      true
                    );
                  }
                })
                .catch(() => {
                  // Ignore non-critical cancel ack errors
                });
            }
            startHandsFreeListening(resolvedPartKey);
          },
        });
        return;
      }

      // 2. Ambiguous deictic question -> prompt learner to pick a part
      if (response.kind === "select_part") {
        clearPendingConfirmCard();
        setClarifyOptions([]);
        setReply(null);
        setGreetingText(null);
        setVoiceSpokenReply(null);
        setLiveTranscript("");
        setPendingQuestion(questionText);
        setSelectPartPromptText(
          response.text ||
            "Select the part you don't understand so I can give you more context."
        );
        if (usePlayerStore.getState().status !== "paused") {
          setStatus("paused");
        }
        setIsAsking(false);
        if (response.audio_url && !isAudioMutedRef.current) {
          const { interrupted } = await playSpokenLineAndWait(
            { text: response.text, audio_url: response.audio_url },
            true
          );
          if (!interrupted) {
            startHandsFreeListening(null);
          }
          return;
        }
        triggerAttentionTick(`select-part-${++attentionSeqRef.current}`);
        startHandsFreeListening(null);
        return;
      }

      setPendingQuestion(null);
      setSelectPartPromptText(null);

      // 2b. Multi-turn clarifying question (`kind === "clarify"`, #132 / PR #144) ->
      //     stay paused, display prompt + options, speak prompt if unmuted, then keep listening hands-free
      if ((response.kind as string) === "clarify") {
        clearPendingConfirmCard();
        const rawOptions = (response as { options?: unknown }).options;
        const cleanedOptions = Array.isArray(rawOptions)
          ? rawOptions
              .map((opt) => (typeof opt === "string" ? opt.trim() : ""))
              .filter((opt) => opt.length > 0)
              .slice(0, 3)
          : [];
        const clarifyPrompt =
          response.text?.trim() || "Could you clarify which part you mean?";

        const curStatus = usePlayerStore.getState().status;
        if (
          curStatus === "playing" ||
          curStatus === "diving" ||
          curStatus === "branch" ||
          curStatus === "building"
        ) {
          pause("voice");
        } else if (
          curStatus !== "paused" &&
          curStatus !== "listening" &&
          curStatus !== "answering"
        ) {
          setStatus("paused");
        }

        setConversationPart(null);
        setReply(null);
        setGreetingText(null);
        setLiveTranscript("");
        setVoiceSpokenReply(clarifyPrompt);
        setClarifyOptions(cleanedOptions);
        setVoiceAssistantOpen(true);
        usePlayerStore.getState().setVoiceEngagement("engaged");
        setIsAsking(false);

        const targetPartAfterClarify = response.part_key ?? partKeyToSend;
        if (
          !isAudioMutedRef.current &&
          (response.audio_url || (!fixtureMode && clarifyPrompt))
        ) {
          const { interrupted } = await playSpokenLineAndWait(
            { text: clarifyPrompt, audio_url: response.audio_url },
            true
          );
          if (!interrupted) {
            startHandsFreeListening(targetPartAfterClarify);
          }
          return;
        }

        if (!isAudioMutedRef.current) {
          triggerAttentionTick(`clarify-${++attentionSeqRef.current}`);
        }
        startHandsFreeListening(targetPartAfterClarify);
        return;
      }

      setClarifyOptions([]);

      // 3. Background bonus-level render offer -> collapses into bell dock after ~1.5 s;
      //    resumes lesson playback ONLY AFTER the spoken offer line finishes (`onEnded`)
      if (response.kind === "render_offer") {
        clearPendingConfirmCard();
        const jobId = response.job_id || `job-render-${Date.now()}`;
        const trimmedOffer = response.text?.trim() ?? "";
        const offerBannerText =
          !trimmedOffer || trimmedOffer === RENDER_OFFER_TEXT
            ? RENDER_OFFER_SPOKEN_LINE
            : trimmedOffer;
        const shouldResumeAfterOffer =
          (response as { resume?: boolean | null }).resume !== false;

        setConversationPart(null);
        setReply(null);
        setGreetingText(null);
        setVoiceSpokenReply(null);
        setVoiceAssistantOpen(false);
        setLiveTranscript("");
        setIsAsking(false);
        if (shouldResumeAfterOffer) {
          setIsPendingSpokenResume(true);
        }
        setRenderingJobs((prev) => {
          if (prev.some((j) => j.jobId === jobId)) return prev;
          return [
            ...prev,
            {
              jobId,
              etaSeconds: response.eta_s ?? 20,
              label: questionText,
            },
          ];
        });
        pushLessonNotification(
          {
            id: jobId,
            kind: "render_offer",
            text: offerBannerText,
            etaSeconds: response.eta_s ?? 20,
            sources: response.sources,
          },
          { previewMs: notificationPreviewMs }
        );
        if (!fixtureMode && response.job_id) {
          trackExplainerJob(lessonId, response.job_id);
        }
        if (fixtureMode && response.job_id) {
          scheduleFixtureExplainerReadyRef.current?.({
            jobId,
            partKey: response.part_key ?? null,
            isArea: false,
          });
        }

        const { interrupted } = await playSpokenLineAndWait(
          { text: offerBannerText, audio_url: response.audio_url },
          false
        );
        setIsPendingSpokenResume(false);

        if (!interrupted) {
          if (shouldResumeAfterOffer) {
            resumePlaybackIfStillPaused();
          } else {
            startHandsFreeListening(response.part_key ?? partKeyToSend);
          }
        }
        return;
      }

      // 4. Navigation commands (`dive`, `open`, `continue`, `pause`, `back`, `replay`, `next`)
      const nav = extractNavigatePayload(response);
      if (response.kind === "navigate" && nav) {
        setReply(null);
        setGreetingText(null);
        setLiveTranscript("");
        setConversationPart(null);

        const spokenLine = response.text?.trim() || null;

        if (nav.action === "dive") {
          const matchedBadge =
            (nav.label ? resolveBadgeTarget(nav.label, activeBadges) : null) ??
            (nav.target ? resolveBadgeTarget(nav.target, activeBadges) : null) ??
            resolveBadgeTarget(questionText, activeBadges) ??
            (partKeyToSend
              ? resolveBadgeTarget(partKeyToSend, activeBadges)
              : null) ??
            (activePlateScene?.dive_into
              ? activeBadges.find(
                  (b) => b.partKey === activePlateScene.dive_into
                ) ?? null
              : null);

          const resolvedPartKey =
            matchedBadge?.partKey ??
            nav.target ??
            partKeyToSend ??
            activePlateScene?.dive_into ??
            null;
          const resolvedLabel = matchedBadge?.label ?? nav.label ?? null;
          const partMeta = findPartMeta(resolvedPartKey);
          const displayName =
            matchedBadge?.name ??
            partMeta?.name ??
            (resolvedPartKey ? formatPartLabel(resolvedPartKey) : "this part");

          const diveChoice = resolvePartDiveAction({
            partKey: resolvedPartKey,
            scene: activePlateScene,
            scenePart: partMeta,
            readyExplainerParts: isBonusPlate ? undefined : readyExplainerParts,
          });
          const hasPreparedDive =
            Boolean(matchedBadge?.hasDive) || diveChoice?.mode === "dive_in";

          pause("voice");
          if (resolvedPartKey) {
            setPartClickAnchor(null);
            suppressPartConversationRef.current = resolvedPartKey;
            selectPart(resolvedPartKey);
          }

          const confirmLine = spokenLine || "Sure, let me show you around!";
          setVoiceSpokenReply(confirmLine);
          setVoiceAssistantOpen(true);
          void playSpokenLine(
            { text: confirmLine, audio_url: response.audio_url },
            true
          );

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
              setVoiceSpokenReply(null);
              setVoiceAssistantOpen(false);
              if (!resolvedPartKey) {
                play();
                return;
              }
              if (hasPreparedDive) {
                handlePreparedDiveInRef.current?.(resolvedPartKey);
              } else {
                void handleCreatePartDiveInRef.current?.(resolvedPartKey);
              }
            },
            onCancel: () => {
              clearPendingConfirmCard();
              setVoiceSpokenReply(null);
              startHandsFreeListening(resolvedPartKey);
            },
          });
          return;
        }

        clearPendingConfirmCard();

        if (nav.action === "open") {
          const matchedBadge =
            (nav.label ? resolveBadgeTarget(nav.label, activeBadges) : null) ??
            (nav.target ? resolveBadgeTarget(nav.target, activeBadges) : null) ??
            resolveBadgeTarget(questionText, activeBadges);
          const targetPartKey = matchedBadge?.partKey ?? nav.target ?? null;
          if (targetPartKey) {
            setPartClickAnchor(null);
            setVoiceAssistantOpen(false);
            setVoiceSpokenReply(null);
            suppressPartConversationRef.current = targetPartKey;
            selectPart(targetPartKey);
            void startPartConversationRef.current?.(targetPartKey);
            return;
          }
          if (spokenLine) {
            setVoiceSpokenReply(spokenLine);
            setVoiceAssistantOpen(true);
          }
          return;
        }

        if (nav.action === "continue") {
          setVoiceSpokenReply(null);
          setVoiceAssistantOpen(false);
          if (spokenLine) {
            void playSpokenLine(
              { text: spokenLine, audio_url: response.audio_url },
              true
            );
          }
          play();
          return;
        }

        if (nav.action === "pause") {
          pause("voice");
          if (spokenLine) {
            setVoiceSpokenReply(spokenLine);
            setVoiceAssistantOpen(true);
            void playSpokenLine(
              { text: spokenLine, audio_url: response.audio_url },
              true
            );
          }
          startHandsFreeListening(partKeyToSend);
          return;
        }

        if (nav.action === "back") {
          setVoiceSpokenReply(null);
          setVoiceAssistantOpen(false);
          if (spokenLine) {
            void playSpokenLine(
              { text: spokenLine, audio_url: response.audio_url },
              true
            );
          }
          if (usePlayerStore.getState().status === "branch") {
            endBranch();
            play();
            return;
          }
          const prevSceneIdx = Math.max(0, sceneIndex - 1);
          const prevScene = lesson?.scenes.find((s) => s.idx === prevSceneIdx);
          const prevSeg = lesson?.segments.find((s) => s.scene === prevSceneIdx);
          if (prevSeg) {
            setProgress({
              sceneIndex: prevSceneIdx,
              ...(prevScene?.scale ? { scaleLabel: prevScene.scale } : {}),
            });
            seek(prevSeg.start_ms / 1000, prevSeg.idx);
          } else {
            const targetSeg = Math.max(0, segmentIndex - 1);
            seek(targetSeg * 8, targetSeg);
          }
          play();
          return;
        }

        if (nav.action === "replay") {
          setVoiceSpokenReply(null);
          setVoiceAssistantOpen(false);
          if (spokenLine) {
            void playSpokenLine(
              { text: spokenLine, audio_url: response.audio_url },
              true
            );
          }
          const chapterFirstSeg = lesson?.segments.find(
            (s) => s.scene === sceneIndex
          );
          if (chapterFirstSeg) {
            seek(chapterFirstSeg.start_ms / 1000, chapterFirstSeg.idx);
          } else {
            seek(segmentIndex * 8, segmentIndex);
          }
          play();
          return;
        }

        if (nav.action === "next") {
          setVoiceSpokenReply(null);
          setVoiceAssistantOpen(false);
          if (spokenLine) {
            void playSpokenLine(
              { text: spokenLine, audio_url: response.audio_url },
              true
            );
          }
          const maxSceneIdx = Math.max(0, (lesson?.scenes.length ?? 1) - 1);
          const nextSceneIdx = Math.min(maxSceneIdx, sceneIndex + 1);
          const nextScene = lesson?.scenes.find((s) => s.idx === nextSceneIdx);
          const nextSeg = lesson?.segments.find((s) => s.scene === nextSceneIdx);
          if (nextSeg) {
            setProgress({
              sceneIndex: nextSceneIdx,
              ...(nextScene?.scale ? { scaleLabel: nextScene.scale } : {}),
            });
            seek(nextSeg.start_ms / 1000, nextSeg.idx);
          } else {
            const targetSeg = segmentIndex + 1;
            seek(targetSeg * 8, targetSeg);
          }
          play();
          return;
        }
      }

      // 5. Standard spoken/text `answer` or `chit_chat`
      clearPendingConfirmCard();
      setVoiceAssistantOpen(false);
      setVoiceSpokenReply(null);

      if ((response as { resume?: boolean | null }).resume === true) {
        setConversationPart(null);
        setReply(null);
        setGreetingText(null);
        setLiveTranscript("");
        setIsAsking(false);
        setIsPendingSpokenResume(true);
        const { interrupted } = await playSpokenLineAndWait(
          { text: response.text, audio_url: response.audio_url },
          true
        );
        setIsPendingSpokenResume(false);
        if (!interrupted) {
          resumePlaybackIfStillPaused();
        }
        return;
      }

      if (response.part_key && response.part_key !== selectedPart) {
        setPartClickAnchor(null);
        suppressPartConversationRef.current = response.part_key;
        setConversationPart(response.part_key);
        selectPart(response.part_key);
      }
      setLiveTranscript("");
      setReply(response as AskResponse);
      setStatus("answering");

      // Play returned `audio_url` through the shared audio element when unmuted (live `/agent` or `/ask` clip)
      if (!fixtureMode && response.audio_url && !isAudioMutedRef.current) {
        void playThroughSharedVoiceAudio({
          url: response.audio_url,
          respectMute: true,
          isMuted: isAudioMutedRef.current,
          onEnded: () => {
            startHandsFreeListening(response.part_key ?? partKeyToSend);
          },
          onError: () => {
            startHandsFreeListening(response.part_key ?? partKeyToSend);
          },
        });
        return;
      }

      startHandsFreeListening(response.part_key ?? partKeyToSend);
    },
    [
      activePlateScene,
      activePlateSources,
      buildFallbackSceneBadges,
      endBranch,
      findPartMeta,
      fixtureMode,
      isBonusPlate,
      lesson?.scenes,
      lesson?.segments,
      lessonId,
      notificationPreviewMs,
      pause,
      play,
      playSpokenLine,
      playSpokenLineAndWait,
      readyExplainerParts,
      resumePlaybackIfStillPaused,
      sceneIndex,
      seek,
      selectPart,
      selectedPart,
      segmentIndex,
      setConversationPart,
      setProgress,
      setStatus,
      startHandsFreeListening,
      triggerAttentionTick,
    ]
  );

  const submitAsk = useCallback(
    async (
      rawQuestion: string,
      explicitPartKey?: string | null
    ): Promise<void> => {
      const partKeyToSend =
        explicitPartKey !== undefined ? explicitPartKey : selectedPart;
      const questionText =
        rawQuestion.trim() ||
        (partKeyToSend
          ? `What does the ${formatPartLabel(partKeyToSend).toLowerCase()} do?`
          : "What does this part do?");

      stopGreetingAudio();
      cancelMic();
      setSpeechHeard(true);
      usePlayerStore.getState().setVoiceEngagement("engaged");
      setIsAsking(true);
      setMicError(null);

      try {
        const activeBadges = buildFallbackSceneBadges();
        const response = await askVoiceAgent(
          lessonId,
          {
            question: questionText,
            scene_idx: sceneIndex,
            t: currentTime,
            part_key: partKeyToSend,
          },
          {
            badges: activeBadges,
            scene: activePlateScene,
          }
        );

        await handleVoiceResponse(response, {
          questionText,
          partKeyToSend,
          activeBadges,
        });
      } catch (err) {
        setMicError(
          err instanceof Error
            ? err.message
            : "Could not reach the voice tutor. Try again in a moment."
        );
      } finally {
        setIsAsking(false);
      }
    },
    [
      activePlateScene,
      buildFallbackSceneBadges,
      cancelMic,
      currentTime,
      handleVoiceResponse,
      lessonId,
      sceneIndex,
      selectedPart,
      stopGreetingAudio,
    ]
  );

  submitAskRef.current = submitAsk;

  // React to live `micMuted` / `micPermission` / `audioUnlocked` changes while paused
  useEffect(() => {
    const isPausedLike =
      status === "paused" || status === "listening" || status === "answering";
    if (!isPausedLike) return;

    if (!audioUnlocked || micMuted || micPermission !== "granted") {
      cancelMic();
    } else if (
      !isGreetingSpeaking &&
      !isAgentSpeaking &&
      !isPendingSpokenResume &&
      !isAsking &&
      !micSessionRef.current &&
      !isFixtureHandsFree
    ) {
      startHandsFreeListening(selectedPart);
    }
  }, [
    audioUnlocked,
    cancelMic,
    isAgentSpeaking,
    isAsking,
    isFixtureHandsFree,
    isGreetingSpeaking,
    isPendingSpokenResume,
    micMuted,
    micPermission,
    selectedPart,
    startHandsFreeListening,
    status,
  ]);

  // When waiting on `select_part`, clicking a part on stage auto-answers
  useEffect(() => {
    if (!pendingQuestion || !selectedPart || isAsking) return;
    const questionToAnswer = pendingQuestion;
    setPendingQuestion(null);
    setSelectPartPromptText(null);
    void submitAsk(questionToAnswer, selectedPart);
  }, [isAsking, pendingQuestion, selectedPart, submitAsk]);

  /**
   * Starts a cursor- or badge-anchored Part Conversation (`#53` + `#95`):
   * - Pauses stage if running, clears any area selection.
   * - Opens `InfoCard` beside the click point (or beside the part's badge on keyboard/voice).
   * - Plays cached audience-aware greeting through the shared audio element, then starts listening.
   */
  const startPartConversation = useCallback(
    async (partKey: string) => {
      if (
        typeof document !== "undefined" &&
        document.querySelector('[data-testid="start-gate"]')
      ) {
        return;
      }

      const seq = ++greetingSeqRef.current;
      setConversationPart(partKey);
      usePlayerStore.getState().setVoiceEngagement("engaged");

      cancelMic();
      stopGreetingAudio();
      setMicError(null);
      setLiveTranscript("");
      syncStageRect();

      if (usePlayerStore.getState().selectedArea !== null) {
        selectArea(null);
      }

      const currentStatus = usePlayerStore.getState().status;
      if (currentStatus === "playing" || currentStatus === "building") {
        pause("voice");
      }

      const partMeta = findPartMeta(partKey);
      const displayName = partMeta?.name ?? formatPartLabel(partKey);
      const immediateGreeting = buildPartGreeting(displayName, audience);

      const initialReply: AskResponse = {
        kind: "answer",
        part_key: partKey,
        text:
          partMeta?.note ||
          `Explore how the ${displayName.toLowerCase()} works in this scene.`,
        deeper_text: null,
        audio_url: partMeta?.note_audio_url ?? null,
        offer_explainer: Boolean(partMeta?.has_explainer),
        sources: activePlateSources,
      };

      setReply(initialReply);
      setGreetingText(immediateGreeting);
      setGreetingTextOnly(false);
      setVoiceAssistantOpen(false);
      setStatus("answering");

      const resolved = await resolvePartGreeting({
        partKey,
        partName: displayName,
        audience,
        fixtureMode,
        cache: greetingCache,
      });

      if (greetingSeqRef.current !== seq) return;

      setGreetingText(resolved.text);
      setGreetingTextOnly(resolved.textOnlyFallback);

      if (
        isAudioMutedRef.current ||
        resolved.textOnlyFallback ||
        !resolved.audioWav ||
        resolved.audioWav.byteLength === 0
      ) {
        if (!isAudioMutedRef.current) {
          triggerAttentionTick(`part-open-${seq}`);
        }
        startHandsFreeListening(partKey);
        return;
      }

      setIsGreetingSpeaking(true);
      const finishGreetingToListen = () => {
        if (greetingSeqRef.current !== seq) return;
        setIsGreetingSpeaking(false);
        startHandsFreeListening(partKey);
      };

      const started = await playThroughSharedVoiceAudio({
        wavBytes: resolved.audioWav,
        respectMute: true,
        isMuted: isAudioMutedRef.current,
        onEnded: finishGreetingToListen,
        onError: finishGreetingToListen,
        onInterrupted: () => {
          if (greetingSeqRef.current === seq) {
            setIsGreetingSpeaking(false);
          }
        },
      });

      if (!started && greetingSeqRef.current === seq) {
        setIsGreetingSpeaking(false);
        startHandsFreeListening(partKey);
      }
    },
    [
      activePlateSources,
      audience,
      cancelMic,
      findPartMeta,
      fixtureMode,
      greetingCache,
      pause,
      selectArea,
      setConversationPart,
      setStatus,
      startHandsFreeListening,
      stopGreetingAudio,
      syncStageRect,
      triggerAttentionTick,
    ]
  );

  // Explicit click on a stage SVG part OR D1/D2 badge -> immediate conversation (0 ms delay)
  const handleStagePartClicked = useCallback(
    (partKey: string, clickPoint: ClientPoint | null) => {
      explicitClickLockRef.current = {
        partKey,
        point: clickPoint,
        atMs: Date.now(),
      };
      setPartClickAnchor(clickPoint ? { partKey, point: clickPoint } : null);
      if (hoverSettleTimerRef.current) {
        clearTimeout(hoverSettleTimerRef.current);
        hoverSettleTimerRef.current = null;
      }

      if (pendingQuestionRef.current) {
        suppressPartConversationRef.current = partKey;
        selectPart(partKey);
        return;
      }

      suppressPartConversationRef.current = partKey;
      selectPart(partKey);
      void startPartConversation(partKey);
    },
    [selectPart, startPartConversation]
  );

  useStagePartPicker(selectedPart, selectPart, handleStagePartClicked);

  // Also listen to `playerEvents` `selectPart` (e.g. Player proximity click, keyboard, or hover-select)
  useEffect(() => {
    const emitter = usePlayerStore.getState().events;
    const offSelectPart = emitter.on("selectPart", ({ partKey }) => {
      if (hoverSettleTimerRef.current) {
        clearTimeout(hoverSettleTimerRef.current);
        hoverSettleTimerRef.current = null;
      }

      if (!partKey) {
        setConversationPart(null);
        setPartClickAnchor(null);
        setGreetingText(null);
        setReply((prev) => (prev?.part_key ? null : prev));
        return;
      }

      if (suppressPartConversationRef.current === partKey) {
        suppressPartConversationRef.current = null;
        return;
      }

      // Guard against Player's synchronous bubble proximity-click overriding an explicit capture part click
      const clickLock = explicitClickLockRef.current;
      if (clickLock && Date.now() - clickLock.atMs < 60 && clickLock.partKey !== partKey) {
        suppressPartConversationRef.current = clickLock.partKey;
        selectPart(clickLock.partKey);
        return;
      }

      // Associate proximity stage clicks within the click window with the cursor point;
      // otherwise clear `partClickAnchor` so keyboard/voice selection anchors to the part's badge.
      const recentClick = recentStageClickRef.current;
      const isFromRecentStageClick = Boolean(
        recentClick &&
          Date.now() - recentClick.atMs <= CLICK_ANCHOR_RECENT_WINDOW_MS
      );
      if (isFromRecentStageClick && recentClick) {
        recentStageClickRef.current = null;
        setPartClickAnchor({ partKey, point: recentClick.point });
      } else {
        setPartClickAnchor(null);
      }

      if (pendingQuestionRef.current) {
        return;
      }

      if (wasRecentAreaDrag(400) || usePlayerStore.getState().selectedArea !== null) {
        return;
      }

      const st = usePlayerStore.getState().status;
      if (st === "quiz" || st === "diving" || st === "branch" || st === "ended") {
        return;
      }

      // Immediate 0 ms conversation when triggered by an explicit stage/proximity click
      if (isFromRecentStageClick) {
        void startPartConversation(partKey);
        return;
      }

      hoverSettleTimerRef.current = setTimeout(() => {
        hoverSettleTimerRef.current = null;
        const latest = usePlayerStore.getState();
        if (latest.selectedPart !== partKey) return;
        if (
          latest.status === "quiz" ||
          latest.status === "diving" ||
          latest.status === "branch" ||
          latest.status === "ended"
        ) {
          return;
        }
        if (activeConversationPartRef.current === partKey) return;
        void startPartConversation(partKey);
      }, HOVER_PART_SETTLE_MS);
    });

    const offStageLeave = emitter.on("stagePointerLeave", () => {
      if (hoverSettleTimerRef.current) {
        clearTimeout(hoverSettleTimerRef.current);
        hoverSettleTimerRef.current = null;
      }
    });

    return () => {
      offSelectPart();
      offStageLeave();
      if (hoverSettleTimerRef.current) {
        clearTimeout(hoverSettleTimerRef.current);
        hoverSettleTimerRef.current = null;
      }
    };
  }, [selectPart, setConversationPart, startPartConversation]);

  // Handle stage area drag selection (`selectArea({ sceneId, bbox })`)
  const handleAreaSelected = useCallback(
    (area: SelectedArea | null) => {
      if (hoverSettleTimerRef.current) {
        clearTimeout(hoverSettleTimerRef.current);
        hoverSettleTimerRef.current = null;
      }
      greetingSeqRef.current += 1;
      stopGreetingAudio();
      syncStageRect();

      if (!area) {
        selectArea(null);
        if (!usePlayerStore.getState().selectedPart) {
          setGreetingText(null);
          setReply(null);
        }
        return;
      }

      setConversationPart(null);
      usePlayerStore.getState().setVoiceEngagement("engaged");
      setPartClickAnchor(null);
      if (usePlayerStore.getState().selectedPart !== null) {
        selectPart(null);
      }
      selectArea(area);

      const st = usePlayerStore.getState().status;
      if (st === "playing" || st === "building") {
        pause("voice");
      }

      setReply(null);
      setGreetingText(buildAreaGreeting(audience));
      setGreetingTextOnly(true);
      setStatus("answering");
      triggerAttentionTick(`area-${++attentionSeqRef.current}`);
      startHandsFreeListening(null);
    },
    [
      audience,
      pause,
      selectArea,
      selectPart,
      setConversationPart,
      setStatus,
      startHandsFreeListening,
      stopGreetingAudio,
      syncStageRect,
      triggerAttentionTick,
    ]
  );

  // Whenever the lesson pauses, the agent listens (with one quiet tick cue); when playback resumes, mic closes
  useEffect(() => {
    const emitter = usePlayerStore.getState().events;

    const offPause = emitter.on("pause", () => {
      syncStageRect();
      if (!activeConversationPartRef.current && !isGreetingSpeaking) {
        triggerAttentionTick(`pause-listen-${++attentionSeqRef.current}`);
        startHandsFreeListening(usePlayerStore.getState().selectedPart);
      }
    });

    const offState = emitter.on("stateChange", ({ next }) => {
      if (
        next === "playing" ||
        next === "quiz" ||
        next === "diving" ||
        next === "branch" ||
        next === "ended"
      ) {
        greetingSeqRef.current += 1;
        setConversationPart(null);
        cancelMic();
        stopSharedVoiceAudio();
        setIsGreetingSpeaking(false);
        setIsAgentSpeaking(false);
        setIsPendingSpokenResume(false);
        clearPendingConfirmCard();
        setReply(null);
        setGreetingText(null);
        setVoiceSpokenReply(null);
        setClarifyOptions([]);
        setVoiceAssistantOpen(false);
        setPillTypingToggled(false);
        setPendingQuestion(null);
        setSelectPartPromptText(null);
        setLiveTranscript("");
        setSpeechHeard(false);
        usePlayerStore.getState().setVoiceTypingFocused(false);
        usePlayerStore.getState().setVoiceEngagement("none");
      }
    });

    const offVoiceTranscript = emitter.on(
      "voiceTranscript",
      ({ text, isFinal }) => {
        const st = usePlayerStore.getState();
        if (
          st.status !== "paused" &&
          st.status !== "listening" &&
          st.status !== "answering"
        ) {
          return;
        }
        handleTranscriptActivity(text);
        if (isFinal && text.trim()) {
          void submitAskRef.current?.(text.trim(), st.selectedPart);
        }
      }
    );

    const offTalkToAI = subscribeTalkToAI((req) => {
      if (hoverSettleTimerRef.current) {
        clearTimeout(hoverSettleTimerRef.current);
        hoverSettleTimerRef.current = null;
      }
      greetingSeqRef.current += 1;
      setConversationPart(null);
      usePlayerStore.getState().setVoiceEngagement("engaged");
      stopGreetingAudio();
      syncStageRect();
      clearPendingConfirmCard();
      setReply(null);
      setGreetingText(null);
      setVoiceAssistantOpen(true);
      setVoiceSpokenReply(null);
      setClarifyOptions([]);
      setPillTypingToggled(req.focusTyping);
      triggerAttentionTick(`talk-${req.seq}`);

      const st = usePlayerStore.getState();
      if (
        st.status === "playing" ||
        st.status === "diving" ||
        st.status === "branch" ||
        st.status === "building"
      ) {
        pause("voice");
      }
      const sess = useSessionStore.getState();
      if (
        sess.audioUnlocked &&
        sess.micPermission === "granted" &&
        !sess.micMuted
      ) {
        startHandsFreeListening(st.selectedPart);
      } else {
        setPillTypingToggled(true);
        setTimeout(() => {
          pillInputRef.current?.focus();
        }, 0);
      }
    });

    const offVoiceCommand = subscribeVoiceCommand((question) => {
      syncStageRect();
      setVoiceAssistantOpen(true);
      void submitAskRef.current?.(question);
    });

    return () => {
      offPause();
      offState();
      offVoiceTranscript();
      offTalkToAI();
      offVoiceCommand();
    };
  }, [
    cancelMic,
    handleTranscriptActivity,
    isGreetingSpeaking,
    pause,
    setConversationPart,
    startHandsFreeListening,
    stopGreetingAudio,
    syncStageRect,
    triggerAttentionTick,
  ]);

  const handlePreparedDiveIn = useCallback(
    (partKey: string) => {
      greetingSeqRef.current += 1;
      setConversationPart(null);
      cancelMic();
      stopGreetingAudio();
      setReply(null);
      setGreetingText(null);

      const partMeta = findPartMeta(partKey);
      const hasBonusExplainer =
        Boolean(partMeta?.has_explainer) || readyExplainerParts.has(partKey);

      if (hasBonusExplainer) {
        startBranch(partKey);
        return;
      }

      if (currentScene?.dive_into === partKey) {
        selectPart(null);
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new KeyboardEvent("keydown", {
              code: "ArrowRight",
              key: "ArrowRight",
              bubbles: true,
            })
          );
        }
        const afterDispatchStatus = usePlayerStore.getState().status;
        if (
          afterDispatchStatus === "diving" ||
          afterDispatchStatus === "playing"
        ) {
          return;
        }
        const nextSceneSeg = lesson?.segments.find(
          (seg) => seg.scene === (currentScene.idx ?? sceneIndex) + 1
        );
        if (
          nextSceneSeg &&
          typeof document !== "undefined" &&
          document.querySelector('[data-testid="player-stage"]')
        ) {
          seek(nextSceneSeg.start_ms / 1000, nextSceneSeg.idx);
          play();
          return;
        }
      }

      startBranch(partKey);
    },
    [
      cancelMic,
      currentScene,
      findPartMeta,
      lesson?.segments,
      play,
      readyExplainerParts,
      sceneIndex,
      seek,
      selectPart,
      setConversationPart,
      startBranch,
      stopGreetingAudio,
    ]
  );

  const scheduleFixtureExplainerReady = useCallback(
    (options: {
      jobId: string;
      partKey?: string | null;
      partName?: string | null;
      isArea?: boolean;
    }) => {
      if (!fixtureMode) return;
      clearFixtureJobTimer(options.jobId);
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
          if (event.part_key) {
            setReadyExplainerParts((prev) => new Set(prev).add(event.part_key!));
          }
          setRenderingJobs((prev) =>
            prev.filter((j) => j.jobId !== event.job_id)
          );
          pushLessonNotification(
            {
              id: event.job_id || `ready-${Date.now()}`,
              kind: "bonus_ready",
              title: event.title,
              readyEvent: event,
              sources: event.sources,
            },
            { previewMs: notificationPreviewMs }
          );
        }
      }, Math.max(0, fixtureExplainerDelayMs));
      fixtureJobTimersRef.current.set(options.jobId, timer);
    },
    [
      clearFixtureJobTimer,
      fixtureExplainerDelayMs,
      fixtureMode,
      lesson,
      lessonId,
      notificationPreviewMs,
      sceneIndex,
    ]
  );
  scheduleFixtureExplainerReadyRef.current = scheduleFixtureExplainerReady;

  const handleCreatePartDiveIn = useCallback(
    async (partKey: string) => {
      setDiveLoading(true);
      setMicError(null);
      try {
        const partMeta = findPartMeta(partKey);
        const displayName = partMeta?.name ?? formatPartLabel(partKey);
        const created = await requestPartExplainer(lessonId, partKey, {
          question: `Dive deeper into ${displayName}`,
        });

        const offerLine = buildCreateDiveOfferLine(displayName, false);
        greetingSeqRef.current += 1;
        setConversationPart(null);
        cancelMic();
        stopGreetingAudio();
        setReply(null);
        setGreetingText(null);
        setLiveTranscript("");
        setRenderingJobs((prev) => {
          if (prev.some((j) => j.jobId === created.job_id)) return prev;
          return [
            ...prev,
            { jobId: created.job_id, etaSeconds: 20, label: displayName },
          ];
        });
        pushLessonNotification(
          {
            id: created.job_id,
            kind: "render_offer",
            title: displayName,
            text: offerLine,
            etaSeconds: 20,
          },
          { previewMs: notificationPreviewMs }
        );

        if (!fixtureMode && created.job_id) {
          trackExplainerJob(lessonId, created.job_id);
        }

        scheduleFixtureExplainerReady({
          jobId: created.job_id,
          partKey,
          partName: displayName,
          isArea: false,
        });

        setDiveLoading(false);
        setIsPendingSpokenResume(true);
        const { interrupted } = await playSpokenLineAndWait(
          {
            text: offerLine,
            audio_url: fixtureMode ? "/fixtures/heart/render-offer.mp3" : null,
          },
          true
        );
        setIsPendingSpokenResume(false);
        if (!interrupted) {
          resumePlaybackIfStillPaused();
        }
      } catch (err) {
        setMicError(
          err instanceof Error
            ? err.message
            : "Could not start creating the dive-in right now."
        );
      } finally {
        setDiveLoading(false);
      }
    },
    [
      cancelMic,
      findPartMeta,
      fixtureMode,
      lessonId,
      notificationPreviewMs,
      playSpokenLineAndWait,
      resumePlaybackIfStillPaused,
      scheduleFixtureExplainerReady,
      setConversationPart,
      stopGreetingAudio,
    ]
  );

  const handleCreateAreaDiveIn = useCallback(
    async (area: SelectedArea) => {
      setDiveLoading(true);
      setMicError(null);
      try {
        const created = await requestAreaExplainer(lessonId, area);
        const offerLine = buildCreateDiveOfferLine(null, true);

        greetingSeqRef.current += 1;
        setConversationPart(null);
        cancelMic();
        stopGreetingAudio();
        selectArea(null);
        setReply(null);
        setGreetingText(null);
        setLiveTranscript("");
        setRenderingJobs((prev) => {
          if (prev.some((j) => j.jobId === created.job_id)) return prev;
          return [
            ...prev,
            {
              jobId: created.job_id,
              etaSeconds: 20,
              label: "Selected area",
            },
          ];
        });
        pushLessonNotification(
          {
            id: created.job_id,
            kind: "render_offer",
            title: "Selected area",
            text: offerLine,
            etaSeconds: 20,
          },
          { previewMs: notificationPreviewMs }
        );

        if (!fixtureMode && created.job_id) {
          trackExplainerJob(lessonId, created.job_id);
        }

        scheduleFixtureExplainerReady({
          jobId: created.job_id,
          partKey: null,
          isArea: true,
        });

        setDiveLoading(false);
        setIsPendingSpokenResume(true);
        const { interrupted } = await playSpokenLineAndWait(
          {
            text: offerLine,
            audio_url: fixtureMode ? "/fixtures/heart/render-offer.mp3" : null,
          },
          true
        );
        setIsPendingSpokenResume(false);
        if (!interrupted) {
          resumePlaybackIfStillPaused();
        }
      } catch (err) {
        setMicError(
          err instanceof Error
            ? err.message
            : "Could not start creating the area dive-in right now."
        );
      } finally {
        setDiveLoading(false);
      }
    },
    [
      cancelMic,
      fixtureMode,
      lessonId,
      notificationPreviewMs,
      playSpokenLineAndWait,
      resumePlaybackIfStillPaused,
      scheduleFixtureExplainerReady,
      selectArea,
      setConversationPart,
      stopGreetingAudio,
    ]
  );

  const handleCloseCardAndResume = useCallback(() => {
    greetingSeqRef.current += 1;
    setConversationPart(null);
    cancelMic();
    stopGreetingAudio();
    setReply(null);
    setGreetingText(null);
    setVoiceSpokenReply(null);
    setClarifyOptions([]);
    setIsAgentSpeaking(false);
    setIsPendingSpokenResume(false);
    setPendingQuestion(null);
    setSelectPartPromptText(null);
    setLiveTranscript("");
    setSpeechHeard(false);
    setPartClickAnchor(null);
    usePlayerStore.getState().setVoiceTypingFocused(false);
    usePlayerStore.getState().setVoiceEngagement("none");
    if (usePlayerStore.getState().selectedArea !== null) {
      selectArea(null);
    }
    if (usePlayerStore.getState().selectedPart !== null) {
      selectPart(null);
    }
    play();
  }, [cancelMic, play, selectArea, selectPart, setConversationPart, stopGreetingAudio]);

  startPartConversationRef.current = startPartConversation;
  handlePreparedDiveInRef.current = handlePreparedDiveIn;
  handleCreatePartDiveInRef.current = handleCreatePartDiveIn;

  const isPausedState =
    status === "paused" || status === "listening" || status === "answering";

  const isMicStreaming =
    micState === "requesting_permission" ||
    micState === "connecting" ||
    micState === "listening" ||
    micState === "flushing";
  const isHandsFreeActive = isMicStreaming || isFixtureHandsFree;

  const showTypingField =
    !audioUnlocked || micMuted || micPermission !== "granted";

  const showInfoCard =
    !hasStartGateOverlay &&
    isPausedState &&
    !pendingQuestion &&
    !voiceAssistantOpen &&
    !voiceSpokenReply &&
    Boolean(reply || selectedArea || activeConversationPart);

  const computedVoiceEngagement: VoiceEngagement = useMemo(() => {
    if (!flags.FLAG_VOICE_AGENT || hasStartGateOverlay || !isPausedState) {
      return "none";
    }
    const isEngaged =
      keepListeningPinned ||
      speechHeard ||
      Boolean(liveTranscript.trim()) ||
      status === "listening" ||
      status === "answering" ||
      isAsking ||
      diveLoading ||
      isGreetingSpeaking ||
      isAgentSpeaking ||
      isPendingSpokenResume ||
      Boolean(greetingText) ||
      Boolean(reply) ||
      Boolean(voiceSpokenReply) ||
      clarifyOptions.length > 0 ||
      Boolean(selectedArea) ||
      Boolean(activeConversationPart) ||
      showInfoCard ||
      Boolean(pendingConfirmCard) ||
      Boolean(pendingQuestion) ||
      Boolean(selectPartPromptText) ||
      voiceAssistantOpen ||
      voiceTypingFocused ||
      Boolean(pillTypedQuestion.trim());

    if (isEngaged) {
      return "engaged";
    }
    if (
      isHandsFreeActive ||
      (audioUnlocked && micPermission === "granted" && !micMuted)
    ) {
      return "listening";
    }
    return "none";
  }, [
    activeConversationPart,
    audioUnlocked,
    clarifyOptions.length,
    diveLoading,
    flags.FLAG_VOICE_AGENT,
    greetingText,
    hasStartGateOverlay,
    isAgentSpeaking,
    isAsking,
    isGreetingSpeaking,
    isHandsFreeActive,
    isPausedState,
    isPendingSpokenResume,
    keepListeningPinned,
    liveTranscript,
    micMuted,
    micPermission,
    pendingConfirmCard,
    pendingQuestion,
    pillTypedQuestion,
    reply,
    selectPartPromptText,
    selectedArea,
    showInfoCard,
    speechHeard,
    status,
    voiceAssistantOpen,
    voiceSpokenReply,
    voiceTypingFocused,
  ]);

  useEffect(() => {
    setVoiceEngagement(computedVoiceEngagement);
  }, [computedVoiceEngagement, setVoiceEngagement]);

  const graceCountdownSeconds =
    isHandsFreeActive &&
    hoverListenGraceMs !== null &&
    hoverListenGraceMs > 0 &&
    hoverListenGraceMs <= HOVER_OUT_COUNTDOWN_WINDOW_MS
      ? Math.max(1, Math.ceil(hoverListenGraceMs / 1000))
      : null;

  const showStandalonePausedPill =
    !hasStartGateOverlay &&
    isPausedState &&
    !showInfoCard &&
    !isPendingSpokenResume &&
    (!hasLessonShell ||
      voiceAssistantOpen ||
      Boolean(voiceSpokenReply) ||
      clarifyOptions.length > 0 ||
      Boolean(selectPartPromptText) ||
      Boolean(liveTranscript));

  const voiceOwnsStagePill =
    flags.FLAG_VOICE_AGENT &&
    (showStandalonePausedPill || showInfoCard || isPendingSpokenResume);
  useEffect(() => {
    setVoicePillActive(voiceOwnsStagePill);
    return () => {
      setVoicePillActive(false);
    };
  }, [voiceOwnsStagePill]);

  const selectedPartDisplay = selectedPart
    ? (selectedScenePart?.name ?? formatPartLabel(selectedPart))
    : null;

  const activePartKeyForCard =
    selectedPart ?? reply?.part_key ?? selectedScenePart?.part_key ?? null;

  const activeScenePartForCard = useMemo(
    () => findPartMeta(activePartKeyForCard),
    [activePartKeyForCard, findPartMeta]
  );

  const effectiveReplyForCard =
    reply && (!activePartKeyForCard || !reply.part_key || reply.part_key === activePartKeyForCard)
      ? reply
      : null;

  const activePartBadgeLabel = useMemo(() => {
    if (!activePartKeyForCard) return null;
    return resolveBadgeForPart(activePartKeyForCard, activePlateBadges)?.label ?? null;
  }, [activePartKeyForCard, activePlateBadges]);

  const cardPosition = useMemo(() => {
    if (!showInfoCard || typeof document === "undefined") {
      return { left: 16, top: 16 };
    }
    const svg = findStageSvg(document);
    const matchingClickPoint =
      partClickAnchor &&
      (!activePartKeyForCard || partClickAnchor.partKey === activePartKeyForCard)
        ? partClickAnchor.point
        : null;

    return computeStageCardPosition({
      svg,
      containerRect: stageRect,
      partKey: activePartKeyForCard,
      selectedArea,
      clickPoint: matchingClickPoint,
      cardWidth: measuredCardSize?.width ?? 316,
      cardHeight: measuredCardSize?.height ?? 232,
    });
  }, [
    activePartKeyForCard,
    measuredCardSize?.height,
    measuredCardSize?.width,
    partClickAnchor,
    selectedArea,
    showInfoCard,
    stageRect,
  ]);

  const handleCardMeasureSize = useCallback(
    (nextSize: { width: number; height: number }) => {
      setMeasuredCardSize((prev) => {
        if (
          prev &&
          Math.abs(prev.width - nextSize.width) < 2 &&
          Math.abs(prev.height - nextSize.height) < 2
        ) {
          return prev;
        }
        return nextSize;
      });
    },
    []
  );

  if (!flags.FLAG_VOICE_AGENT) {
    return null;
  }

  const hasValidStageRect = Boolean(
    stageRect && stageRect.width > 0 && stageRect.height > 0
  );
  const overlayRootStyle: React.CSSProperties =
    hasValidStageRect && stageRect
      ? {
          position: "fixed",
          left: stageRect.left,
          top: stageRect.top,
          width: stageRect.width,
          height: stageRect.height,
          zIndex: 36,
        }
      : {
          position: "fixed",
          inset: 0,
          zIndex: 36,
        };

  const handlePillFormSubmit = (ev: React.FormEvent) => {
    ev.preventDefault();
    if (isAsking) return;
    const trimmed = pillTypedQuestion.trim();
    if (!trimmed) return;
    setPillTypedQuestion("");
    void submitAsk(trimmed);
  };

  return (
    <div
      data-stub="VoiceLayer"
      aria-label="Voice agent layer"
      style={overlayRootStyle}
      className={`pointer-events-none select-none ${className}`}
    >
      {/* Fallback bell dock when rendered outside LessonShell (e.g. standalone tests or /play/[slug]) */}
      {dockHostCount === 0 && <NotificationBellDock standalone />}

      {/* Stage drag-rectangle overlay (mouse + touch + Esc) */}
      {!hasStartGateOverlay && (
        <AreaSelectOverlay
          currentScene={currentScene}
          sceneIndex={sceneIndex}
          selectedArea={selectedArea}
          containerRect={stageRect}
          onDragPauseStage={() => {
            const st = usePlayerStore.getState().status;
            if (st === "playing" || st === "building") {
              pause("voice");
            }
          }}
          onSelectArea={handleAreaSelected}
        />
      )}

      {/* Paused Field Guide listening / voice-control assistant pill */}
      {showStandalonePausedPill && (
        <div
          data-testid="stage-listening-pill"
          data-player-ui="true"
          data-grace-state={
            graceCountdownSeconds !== null
              ? "countdown"
              : hoverListenGraceMs !== null
                ? "grace"
                : keepListeningPinned
                  ? "pinned"
                  : "steady"
          }
          className={`pointer-events-auto absolute top-3 z-40 flex w-[min(420px,calc(100%-1.5rem))] flex-col gap-1.5 rounded-xl border bg-fg-sheet px-3 py-2 text-xs text-fg-ink shadow-[3px_5px_0_rgba(36,86,66,0.10),0_12px_24px_-14px_rgba(35,54,45,0.2)] ${
            graceCountdownSeconds !== null
              ? "border-fg-ochre"
              : "border-fg-forest/35"
          } ${hasLessonShell ? "left-1/2 -translate-x-1/2" : "right-14"}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              data-testid="mic-state-badge"
              data-mic-state={isHandsFreeActive ? "listening" : "muted"}
              className={`inline-flex min-w-0 items-center gap-1.5 font-label text-[11px] font-semibold ${
                isHandsFreeActive ? "text-fg-russet" : "text-fg-forest"
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full ${
                  isHandsFreeActive
                    ? "bg-fg-russet animate-ping motion-reduce:animate-none"
                    : "bg-fg-muted"
                }`}
              />
              {graceCountdownSeconds !== null ? (
                <span
                  data-testid="hover-grace-countdown"
                  role="status"
                  aria-live="polite"
                  className="truncate text-fg-forest"
                >
                  Still listening… resuming in {graceCountdownSeconds}s
                </span>
              ) : (
                <span className="truncate">
                  {selectPartPromptText
                    ? selectPartPromptText
                    : isHandsFreeActive
                      ? selectedPartDisplay
                        ? `🎙 Listening · ${selectedPartDisplay} · say 'dive into D2'`
                        : "🎙 Listening · say 'dive into D2' or 'go back'"
                      : selectedPartDisplay
                        ? `Paused · ${selectedPartDisplay} · type 'dive into D2'`
                        : "Paused · say or type 'dive into D2', 'go back'"}
                </span>
              )}
            </span>

            <div className="flex shrink-0 items-center gap-1.5">
              {graceCountdownSeconds !== null && (
                <button
                  type="button"
                  data-testid="keep-listening-btn"
                  onClick={keepListening}
                  className="rounded-md border border-fg-forest/55 bg-fg-ochre/40 px-2 py-0.5 font-body text-[11px] font-bold text-fg-forest transition motion-reduce:transition-none hover:bg-fg-ochre/65 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fg-forest"
                >
                  Keep listening
                </button>
              )}
              {(graceCountdownSeconds !== null ||
                keepListeningPinned ||
                speechHeard ||
                status === "listening") && (
                <button
                  type="button"
                  data-testid="continue-playback-btn"
                  onClick={() => play()}
                  className="rounded-md border border-fg-forest bg-fg-forest px-2 py-0.5 font-body text-[11px] font-bold text-fg-sheet shadow-[0_1px_0_#183a2c] transition motion-reduce:transition-none hover:bg-[#1c4434] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fg-forest"
                >
                  Continue ▶
                </button>
              )}
              {isHandsFreeActive && !showTypingField && (
                <button
                  type="button"
                  data-testid="voice-toggle-type-btn"
                  onClick={() => {
                    const next = !pillTypingToggled;
                    setPillTypingToggled(next);
                    setVoiceTypingFocused(next);
                    if (next) {
                      setTimeout(() => pillInputRef.current?.focus(), 0);
                    }
                  }}
                  aria-label="Type a voice command"
                  title="Type a command"
                  className="rounded-md border border-[#9ba698] bg-fg-paper px-1.5 py-0.5 font-label text-[10px] font-semibold text-fg-forest transition motion-reduce:transition-none hover:border-fg-forest hover:bg-fg-ochre/25"
                >
                  ⌨
                </button>
              )}
            </div>
          </div>

          {voiceSpokenReply && (
            <div
              data-testid="voice-spoken-reply"
              role="status"
              aria-live="polite"
              className="rounded-r-lg border-l-2 border-fg-ochre bg-fg-ochre/25 px-2.5 py-1.5 text-[11px] font-medium leading-snug text-fg-ink"
            >
              “{voiceSpokenReply}”
            </div>
          )}

          {clarifyOptions.length > 0 && (
            <div
              data-testid="clarify-options"
              role="group"
              aria-label="Clarification choices"
              className="flex flex-wrap items-center gap-1.5"
            >
              {clarifyOptions.map((opt, idx) => (
                <button
                  key={`${idx}-${opt}`}
                  type="button"
                  data-testid={`clarify-option-${idx}`}
                  disabled={isAsking}
                  onClick={() => void submitAsk(opt)}
                  className="rounded-md border border-fg-forest/45 bg-fg-paper px-2 py-0.5 font-body text-[11px] font-semibold text-fg-forest transition motion-reduce:transition-none hover:border-fg-forest hover:bg-fg-ochre/30 disabled:opacity-45"
                >
                  {idx + 1}. {opt}
                </button>
              ))}
            </div>
          )}

          {(isAsking || liveTranscript) && (
            <div
              data-testid="live-transcript"
              aria-live="polite"
              className="rounded-lg border border-fg-line/70 bg-fg-paper px-2.5 py-1 text-[11px]"
            >
              {isAsking ? (
                <span className="font-semibold text-fg-forest">Thinking…</span>
              ) : (
                <span className="font-medium text-fg-ink">“{liveTranscript}”</span>
              )}
            </div>
          )}

          {(showTypingField || pillTypingToggled) && (
            <form
              data-testid="voice-command-form"
              onSubmit={handlePillFormSubmit}
              className="flex items-center gap-1.5"
            >
              <input
                ref={pillInputRef}
                type="text"
                data-testid="voice-command-input"
                value={pillTypedQuestion}
                disabled={isAsking}
                onFocus={() => setVoiceTypingFocused(true)}
                onBlur={() => setVoiceTypingFocused(false)}
                onChange={(ev) => setPillTypedQuestion(ev.target.value)}
                placeholder="Try 'dive into D2', 'go back', or ask…"
                aria-label="Question for the voice tutor"
                className="min-w-[180px] flex-1 rounded-lg border border-fg-line bg-fg-paper px-2.5 py-1 text-xs text-fg-ink placeholder:text-fg-muted focus:border-fg-forest focus:outline-none"
              />
              <button
                type="submit"
                data-testid="voice-command-submit"
                disabled={isAsking || !pillTypedQuestion.trim()}
                className="rounded-lg border border-fg-forest bg-fg-forest px-2.5 py-1 font-body text-[11px] font-bold text-fg-sheet shadow-[0_1px_0_#183a2c] transition motion-reduce:transition-none hover:bg-[#1c4434] disabled:opacity-45"
              >
                Ask
              </button>
            </form>
          )}
        </div>
      )}

      {/* Cursor- or badge-anchored Field Guide Part / Area Conversation Card */}
      {showInfoCard && (
        <InfoCard
          position={cardPosition}
          reply={effectiveReplyForCard}
          selectedPart={activePartKeyForCard}
          selectedArea={selectedArea}
          scene={activePlateScene}
          scenePart={activeScenePartForCard}
          partBadgeLabel={activePartBadgeLabel}
          readyExplainerParts={isBonusPlate ? undefined : readyExplainerParts}
          bonusSources={isBonusPlate ? (activeBonusExplainer?.sources ?? null) : null}
          lessonSources={lesson?.sources ?? []}
          greetingText={greetingText}
          isGreetingSpeaking={isGreetingSpeaking}
          greetingTextOnly={greetingTextOnly}
          isListening={isHandsFreeActive}
          showTypingField={showTypingField}
          isAsking={isAsking}
          liveTranscript={liveTranscript}
          muted={isAudioMuted}
          audience={audience}
          partExplainerEnabled={flags.FLAG_PART_EXPLAINER}
          researchEnabled={flags.FLAG_RESEARCH}
          diveLoading={diveLoading}
          onMeasureSize={handleCardMeasureSize}
          onBeforePlayDescription={stopGreetingAudio}
          onSubmitTypedQuestion={(q) => void submitAsk(q)}
          onDiveIn={handlePreparedDiveIn}
          onCreateDiveIn={(partKey) => void handleCreatePartDiveIn(partKey)}
          onCreateAreaDiveIn={(area) => void handleCreateAreaDiveIn(area)}
          onClearArea={() => handleAreaSelected(null)}
          onClose={handleCloseCardAndResume}
        />
      )}

      {micError && isPausedState && !hasStartGateOverlay && (
        <p
          role="alert"
          data-testid="mic-error"
          className="pointer-events-auto absolute bottom-14 left-3 z-40 max-w-xs rounded-xl border border-fg-russet/45 bg-fg-sheet px-3 py-1.5 text-xs font-medium text-fg-russet shadow-[3px_4px_0_rgba(36,86,66,0.09)]"
        >
          {micError}
        </p>
      )}
    </div>
  );
}

export default VoiceLayer;
