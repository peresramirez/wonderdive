/**
 * ============================================================================
 * Wonderdive Shared Player Store (`lib/player-store.ts`)
 * ============================================================================
 *
 * The single state + event contract coordinating the four lesson subsystems:
 *   - `components/player/` (Issue #12): theatre clock, draw-on, dives, segments
 *   - `components/voice/`  (Issue #13): hover pause, Gradium mic, part picker, info card
 *   - `components/quiz/`   (Issue #14): boss checkpoints, grading, rewind-on-wrong
 *   - `components/hud/`    (Issue #14): level counter, scale meter, XP bar, streak flame
 *
 * Player States (mapped to docs/architecture.md §7):
 *   - `building`  : waiting for initial ~15 s segment buffer (progressive build)
 *   - `playing`   : theatre clock running (drawing strokes + narration + camera drift)
 *   - `paused`    : clock + narration suspended (user pause or pointer hover on stage)
 *   - `listening` : Gradium STT mic active, streaming speech + semantic VAD
 *   - `answering` : voice/text explanation card active (🔊 Listen / Aa Read / Sources)
 *   - `quiz`      : paused at a checkpoint waiting for learner answer
 *   - `diving`    : fixed-point camera zoom transition into `selectedPart` / dive door
 *   - `branch`    : playing an on-demand bonus explainer level before returning
 *   - `ended`     : final level + outro complete
 *
 * Core Store Slice:
 *   - `status`, `currentTime` (seconds), `segmentIndex`, `selectedPart` (part slug | null),
 *     `points`, `streak`
 *   - Companion HUD fields: `lessonId`, `sceneIndex`, `totalScenes`, `scaleLabel`,
 *     `buildProgress` (0–100), `activeQuizId`, `activeBranchPart`, `muted`
 *
 * Core Actions:
 *   - `play()` / `pause(reason?)` / `seek(time, segmentIndex?)`
 *   - `selectPart(partKey)`
 *   - `enterQuiz(quizId?)` / `exitQuiz(result?)`
 *   - `startBranch(partKey)` / `endBranch()`
 *
 * Event Emitter (`playerEvents` & `usePlayerStore.getState().on(...)`):
 *   Allows imperative subsystems (Audio, requestAnimationFrame theatre loop, WebSocket)
 *   to react immediately to `seek`, `enterQuiz`, `exitQuiz`, `startBranch`, `play`, `pause`,
 *   `selectPart`, `points`, and `stateChange` without polling React renders.
 * ============================================================================
 */

import { create, createStore, type StoreApi } from "zustand";

export type PlayerStatus =
  | "building"
  | "playing"
  | "paused"
  | "listening"
  | "answering"
  | "quiz"
  | "diving"
  | "branch"
  | "ended";

export type PauseReason = "user" | "hover" | "voice";

export const HOVER_OUT_LISTEN_GRACE_MS = 6000;
export const HOVER_OUT_COUNTDOWN_WINDOW_MS = 3000;

export type VoiceEngagement = "none" | "listening" | "engaged";

export interface ExitQuizResult {
  correct?: boolean;
  pointsDelta?: number;
  replayTime?: number;
  replaySegmentIndex?: number;
}

export interface SelectedAreaBBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SelectedArea {
  sceneId: string;
  bbox: SelectedAreaBBox;
}

export interface PlayerEventMap {
  stateChange: { prev: PlayerStatus; next: PlayerStatus };
  play: { currentTime: number; segmentIndex: number };
  pause: { currentTime: number; segmentIndex: number; reason?: PauseReason };
  seek: { time: number; segmentIndex: number };
  selectPart: { partKey: string | null };
  selectArea: { area: SelectedArea | null };
  enterQuiz: { quizId: string | null; segmentIndex: number };
  exitQuiz: ExitQuizResult;
  startBranch: { partKey: string };
  endBranch: { partKey: string | null };
  points: { points: number; delta: number; streak: number };
  voiceEngagementChange: { prev: VoiceEngagement; next: VoiceEngagement };
  keepListening: undefined;
  stagePointerLeave: undefined;
  voiceTranscript: { text: string; isFinal?: boolean };
}

export type PlayerEventName = keyof PlayerEventMap;
export type PlayerEventListener<K extends PlayerEventName> = (
  payload: PlayerEventMap[K]
) => void;

export class PlayerEventEmitter {
  private listeners = new Map<
    PlayerEventName,
    Set<(payload: unknown) => void>
  >();

  on<K extends PlayerEventName>(
    event: K,
    listener: PlayerEventListener<K>
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = listener as (payload: unknown) => void;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
    };
  }

  once<K extends PlayerEventName>(
    event: K,
    listener: PlayerEventListener<K>
  ): () => void {
    const off = this.on(event, (payload) => {
      off();
      listener(payload);
    });
    return off;
  }

  off<K extends PlayerEventName>(
    event: K,
    listener: PlayerEventListener<K>
  ): void {
    this.listeners.get(event)?.delete(listener as (payload: unknown) => void);
  }

  emit<K extends PlayerEventName>(event: K, payload: PlayerEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      fn(payload);
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}

export const playerEvents = new PlayerEventEmitter();

export interface PlayerStoreData {
  status: PlayerStatus;
  lessonId: string | null;
  currentTime: number;
  segmentIndex: number;
  sceneIndex: number;
  totalScenes: number;
  scaleLabel: string;
  buildProgress: number;
  selectedPart: string | null;
  selectedArea: SelectedArea | null;
  activeQuizId: string | null;
  activeBranchPart: string | null;
  points: number;
  streak: number;
  muted: boolean;
  voiceEngagement: VoiceEngagement;
  hoverListenGraceMs: number | null;
  voiceTypingFocused: boolean;
  keepListeningPinned: boolean;
}

export interface PlayerStoreActions {
  play: () => void;
  pause: (reason?: PauseReason) => void;
  seek: (time: number, segmentIndex?: number) => void;
  selectPart: (partKey: string | null) => void;
  selectArea: (area: SelectedArea | null) => void;
  enterQuiz: (quizId?: string) => void;
  exitQuiz: (result?: ExitQuizResult) => void;
  startBranch: (partKey: string) => void;
  endBranch: () => void;
  setStatus: (status: PlayerStatus) => void;
  setVoiceEngagement: (next: VoiceEngagement) => void;
  setHoverListenGraceMs: (remainingMs: number | null) => void;
  setVoiceTypingFocused: (focused: boolean) => void;
  keepListening: () => void;
  reportVoiceTranscript: (
    text: string,
    options?: { isFinal?: boolean }
  ) => void;
  setProgress: (
    patch: Partial<
      Pick<
        PlayerStoreData,
        | "lessonId"
        | "currentTime"
        | "segmentIndex"
        | "sceneIndex"
        | "totalScenes"
        | "scaleLabel"
        | "buildProgress"
      >
    >
  ) => void;
  awardPoints: (delta: number, resetStreak?: boolean) => void;
  setPointsAndStreak: (points: number, streak: number) => void;
  toggleMute: () => void;
  reset: (lessonId?: string | null) => void;
  events: PlayerEventEmitter;
}

export type PlayerStore = PlayerStoreData & PlayerStoreActions;

const INITIAL_DATA: PlayerStoreData = {
  status: "building",
  lessonId: null,
  currentTime: 0,
  segmentIndex: 0,
  sceneIndex: 0,
  totalScenes: 6,
  scaleLabel: "1.7 m",
  buildProgress: 0,
  selectedPart: null,
  selectedArea: null,
  activeQuizId: null,
  activeBranchPart: null,
  points: 0,
  streak: 0,
  muted: true,
  voiceEngagement: "none",
  hoverListenGraceMs: null,
  voiceTypingFocused: false,
  keepListeningPinned: false,
};

function isPausedLikeStatus(status: PlayerStatus): boolean {
  return (
    status === "paused" || status === "listening" || status === "answering"
  );
}

function buildPlayerStoreSlice(
  set: StoreApi<PlayerStore>["setState"],
  get: StoreApi<PlayerStore>["getState"],
  emitter: PlayerEventEmitter
): PlayerStore {
  const transitionTo = (next: PlayerStatus, patch?: Partial<PlayerStoreData>) => {
    const prev = get().status;
    const prevVoice = get().voiceEngagement;
    const leavingPaused = !isPausedLikeStatus(next);
    set({
      ...(leavingPaused
        ? {
            hoverListenGraceMs: null,
            voiceTypingFocused: false,
            keepListeningPinned: false,
            voiceEngagement: "none" as VoiceEngagement,
          }
        : {}),
      ...patch,
      status: next,
    });
    if (leavingPaused && prevVoice !== "none") {
      emitter.emit("voiceEngagementChange", { prev: prevVoice, next: "none" });
    }
    if (prev !== next) {
      emitter.emit("stateChange", { prev, next });
    }
  };

  return {
    ...INITIAL_DATA,
    events: emitter,

    play: () => {
      transitionTo("playing");
      const { currentTime, segmentIndex } = get();
      emitter.emit("play", { currentTime, segmentIndex });
    },

    pause: (reason) => {
      transitionTo("paused");
      const { currentTime, segmentIndex } = get();
      emitter.emit("pause", { currentTime, segmentIndex, reason });
    },

    seek: (time, segmentIndex) => {
      const clampedTime = Math.max(0, time);
      const nextSegment =
        segmentIndex !== undefined ? Math.max(0, segmentIndex) : get().segmentIndex;
      set({ currentTime: clampedTime, segmentIndex: nextSegment });
      emitter.emit("seek", { time: clampedTime, segmentIndex: nextSegment });
    },

    selectPart: (partKey) => {
      set({ selectedPart: partKey });
      emitter.emit("selectPart", { partKey });
    },

    selectArea: (area) => {
      set({ selectedArea: area });
      emitter.emit("selectArea", { area });
    },

    enterQuiz: (quizId) => {
      const resolvedQuizId = quizId ?? null;
      transitionTo("quiz", { activeQuizId: resolvedQuizId });
      emitter.emit("enterQuiz", {
        quizId: resolvedQuizId,
        segmentIndex: get().segmentIndex,
      });
    },

    exitQuiz: (result = {}) => {
      const prevPoints = get().points;
      const prevStreak = get().streak;
      let nextPoints = prevPoints;
      let nextStreak = prevStreak;

      if (result.correct === true) {
        const delta = result.pointsDelta ?? 0;
        nextPoints = prevPoints + Math.max(0, delta);
        nextStreak = prevStreak + 1;
      } else if (result.correct === false) {
        nextStreak = 0;
      } else if (typeof result.pointsDelta === "number" && result.pointsDelta !== 0) {
        nextPoints = Math.max(0, prevPoints + result.pointsDelta);
      }

      const patch: Partial<PlayerStoreData> = {
        activeQuizId: null,
        points: nextPoints,
        streak: nextStreak,
      };

      if (result.replayTime !== undefined) {
        patch.currentTime = Math.max(0, result.replayTime);
      }
      if (result.replaySegmentIndex !== undefined) {
        patch.segmentIndex = Math.max(0, result.replaySegmentIndex);
      }

      transitionTo("playing", patch);

      if (result.replayTime !== undefined || result.replaySegmentIndex !== undefined) {
        emitter.emit("seek", {
          time: get().currentTime,
          segmentIndex: get().segmentIndex,
        });
      }

      if (nextPoints !== prevPoints || nextStreak !== prevStreak) {
        emitter.emit("points", {
          points: nextPoints,
          delta: nextPoints - prevPoints,
          streak: nextStreak,
        });
      }

      emitter.emit("exitQuiz", result);
    },

    startBranch: (partKey) => {
      transitionTo("branch", {
        activeBranchPart: partKey,
        selectedPart: partKey,
      });
      emitter.emit("startBranch", { partKey });
    },

    endBranch: () => {
      const prevPart = get().activeBranchPart;
      transitionTo("paused", { activeBranchPart: null });
      emitter.emit("endBranch", { partKey: prevPart });
    },

    setStatus: (status) => {
      transitionTo(status);
    },

    setVoiceEngagement: (next) => {
      const prev = get().voiceEngagement;
      if (prev === next) return;
      set({
        voiceEngagement: next,
        ...(next === "engaged" || next === "none"
          ? { hoverListenGraceMs: null }
          : {}),
      });
      emitter.emit("voiceEngagementChange", { prev, next });
    },

    setHoverListenGraceMs: (remainingMs) => {
      if (get().hoverListenGraceMs === remainingMs) return;
      set({ hoverListenGraceMs: remainingMs });
    },

    setVoiceTypingFocused: (focused) => {
      const prevFocused = get().voiceTypingFocused;
      const prevVoice = get().voiceEngagement;
      if (prevFocused === focused && (!focused || prevVoice === "engaged")) {
        return;
      }
      if (focused) {
        set({
          voiceTypingFocused: true,
          hoverListenGraceMs: null,
          voiceEngagement: "engaged",
        });
        if (prevVoice !== "engaged") {
          emitter.emit("voiceEngagementChange", {
            prev: prevVoice,
            next: "engaged",
          });
        }
      } else {
        set({ voiceTypingFocused: false });
      }
    },

    keepListening: () => {
      const prevVoice = get().voiceEngagement;
      set({
        hoverListenGraceMs: null,
        keepListeningPinned: true,
        voiceEngagement: "engaged",
      });
      if (prevVoice !== "engaged") {
        emitter.emit("voiceEngagementChange", {
          prev: prevVoice,
          next: "engaged",
        });
      }
      emitter.emit("keepListening", undefined);
    },

    reportVoiceTranscript: (text, options) => {
      emitter.emit("voiceTranscript", {
        text,
        isFinal: options?.isFinal,
      });
    },

    setProgress: (patch) => {
      set(patch);
    },

    awardPoints: (delta, resetStreak = false) => {
      const prev = get();
      const nextPoints = Math.max(0, prev.points + delta);
      const nextStreak = resetStreak ? 0 : delta > 0 ? prev.streak + 1 : prev.streak;
      set({ points: nextPoints, streak: nextStreak });
      emitter.emit("points", {
        points: nextPoints,
        delta,
        streak: nextStreak,
      });
    },

    setPointsAndStreak: (points, streak) => {
      const delta = points - get().points;
      set({ points: Math.max(0, points), streak: Math.max(0, streak) });
      emitter.emit("points", {
        points: Math.max(0, points),
        delta,
        streak: Math.max(0, streak),
      });
    },

    toggleMute: () => {
      set((s) => ({ muted: !s.muted }));
    },

    reset: (lessonId = null) => {
      const prev = get().status;
      const prevVoice = get().voiceEngagement;
      set({ ...INITIAL_DATA, lessonId });
      if (prevVoice !== INITIAL_DATA.voiceEngagement) {
        emitter.emit("voiceEngagementChange", {
          prev: prevVoice,
          next: INITIAL_DATA.voiceEngagement,
        });
      }
      if (prev !== INITIAL_DATA.status) {
        emitter.emit("stateChange", { prev, next: INITIAL_DATA.status });
      }
    },
  };
}

export function createPlayerStore(
  emitter: PlayerEventEmitter = new PlayerEventEmitter()
): StoreApi<PlayerStore> {
  return createStore<PlayerStore>((set, get) =>
    buildPlayerStoreSlice(set, get, emitter)
  );
}

export const usePlayerStore = create<PlayerStore>((set, get) =>
  buildPlayerStoreSlice(set, get, playerEvents)
);
