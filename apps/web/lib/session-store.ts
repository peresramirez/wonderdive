"use client";

import { create, createStore, type StoreApi } from "zustand";
import type { PlayerStatus } from "./player-store";

export type MicPermission = "prompt" | "granted" | "denied" | "unavailable";

export const PLAYBACK_SPEEDS = [0.75, 1, 1.25, 1.5] as const;
export type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number];

export const TOUR_TOTAL_STEPS = 4;
export const TOUR_STORAGE_KEY = "wonderdive:tour:done:v1";

export interface SessionStoreData {
  /** Whether the learner has clicked Play on the start gate and unlocked Web Audio. */
  audioUnlocked: boolean;
  /** Result of the single microphone permission request at the start gate. */
  micPermission: MicPermission;
  /** User mute state for hands-free voice (one-tap toggle in top bar). */
  micMuted: boolean;
  /** Whether the 4-step first-visit tour has been completed or skipped. */
  tourDone: boolean;
  /** Whether the 4-step tour overlay is currently visible. */
  tourOpen: boolean;
  /** Active 0-based step index inside the 4-step tour (0..3). */
  tourStep: number;
  /** Whether the right-hand chapters panel is expanded (starts open on desktop). */
  panelOpen: boolean;
  /** Playback speed multiplier (0.75× – 1.5×). */
  speed: PlaybackSpeed;
}

export interface SessionStoreActions {
  setAudioUnlocked: (unlocked: boolean) => void;
  unlockAudio: (
    createAudioContext?: () => AudioContext | null
  ) => Promise<boolean>;
  setMicPermission: (permission: MicPermission) => void;
  requestMicOnce: (
    getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>
  ) => Promise<MicPermission>;
  setMicMuted: (muted: boolean) => void;
  toggleMicMuted: () => void;
  setTourDone: (done: boolean) => void;
  hydrateTourDone: () => boolean;
  openTour: (step?: number) => void;
  nextTourStep: () => void;
  prevTourStep: () => void;
  completeTour: () => void;
  skipTour: () => void;
  setPanelOpen: (open: boolean) => void;
  togglePanelOpen: () => void;
  setSpeed: (speed: PlaybackSpeed) => void;
  cycleSpeed: () => void;
  resetSession: (options?: { keepTourDone?: boolean }) => void;
}

export type SessionStore = SessionStoreData & SessionStoreActions;

type WebkitAudioWindow = Window & {
  webkitAudioContext?: typeof AudioContext;
};

const INITIAL_SESSION_DATA: SessionStoreData = {
  audioUnlocked: false,
  micPermission: "prompt",
  micMuted: false,
  tourDone: false,
  tourOpen: false,
  tourStep: 0,
  panelOpen: true,
  speed: 1,
};

function readStoredTourDone(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(TOUR_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeStoredTourDone(done: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (done) {
      window.localStorage.setItem(TOUR_STORAGE_KEY, "1");
    } else {
      window.localStorage.removeItem(TOUR_STORAGE_KEY);
    }
  } catch {
    // Ignore storage restrictions in private browsing / sandboxed iframes
  }
}

function defaultCreateAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ?? (window as WebkitAudioWindow).webkitAudioContext;
  if (!Ctor) return null;
  return new Ctor();
}

function buildSessionStoreSlice(
  set: StoreApi<SessionStore>["setState"],
  get: StoreApi<SessionStore>["getState"]
): SessionStore {
  return {
    ...INITIAL_SESSION_DATA,

    setAudioUnlocked: (unlocked) => {
      set({ audioUnlocked: unlocked });
    },

    unlockAudio: async (createCtx = defaultCreateAudioContext) => {
      try {
        const ctx = createCtx();
        if (ctx) {
          if (ctx.state === "suspended" && typeof ctx.resume === "function") {
            await ctx.resume();
          }
          if (typeof ctx.close === "function" && ctx.state !== "closed") {
            void ctx.close().catch(() => {});
          }
        }
      } catch {
        // Proceed gracefully even when Web Audio is unavailable (e.g. headless/jsdom)
      }
      set({ audioUnlocked: true });
      return true;
    },

    setMicPermission: (permission) => {
      set((prev) => ({
        micPermission: permission,
        micMuted:
          permission === "denied" || permission === "unavailable"
            ? true
            : prev.micMuted,
      }));
    },

    requestMicOnce: async (customGetUserMedia) => {
      const current = get().micPermission;
      // Never re-prompt once granted, denied, or unavailable (no nagging)
      if (current !== "prompt") {
        return current;
      }

      const getUserMediaFn =
        customGetUserMedia ??
        (typeof navigator !== "undefined" &&
        navigator.mediaDevices &&
        typeof navigator.mediaDevices.getUserMedia === "function"
          ? navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
          : null);

      if (!getUserMediaFn) {
        set({ micPermission: "unavailable", micMuted: true });
        return "unavailable";
      }

      try {
        const stream = await getUserMediaFn({ audio: true });
        // Immediately release probe tracks so the mic stays closed during playback
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {
            // Ignore track cleanup errors
          }
        }
        set({ micPermission: "granted", micMuted: false });
        return "granted";
      } catch {
        set({ micPermission: "denied", micMuted: true });
        return "denied";
      }
    },

    setMicMuted: (muted) => {
      set({ micMuted: muted });
    },

    toggleMicMuted: () => {
      set((state) => {
        if (
          state.micPermission === "denied" ||
          state.micPermission === "unavailable"
        ) {
          return { micMuted: true };
        }
        return { micMuted: !state.micMuted };
      });
    },

    setTourDone: (done) => {
      writeStoredTourDone(done);
      set({ tourDone: done });
    },

    hydrateTourDone: () => {
      const done = readStoredTourDone();
      set({ tourDone: done, tourOpen: !done, tourStep: 0 });
      return done;
    },

    openTour: (step = 0) => {
      const clamped = Math.max(0, Math.min(TOUR_TOTAL_STEPS - 1, step));
      set({ tourOpen: true, tourStep: clamped });
    },

    nextTourStep: () => {
      const { tourStep } = get();
      if (tourStep + 1 >= TOUR_TOTAL_STEPS) {
        writeStoredTourDone(true);
        set({ tourDone: true, tourOpen: false, tourStep: 0 });
      } else {
        set({ tourStep: tourStep + 1 });
      }
    },

    prevTourStep: () => {
      set((state) => ({ tourStep: Math.max(0, state.tourStep - 1) }));
    },

    completeTour: () => {
      writeStoredTourDone(true);
      set({ tourDone: true, tourOpen: false, tourStep: 0 });
    },

    skipTour: () => {
      writeStoredTourDone(true);
      set({ tourDone: true, tourOpen: false, tourStep: 0 });
    },

    setPanelOpen: (open) => {
      set({ panelOpen: open });
    },

    togglePanelOpen: () => {
      set((state) => ({ panelOpen: !state.panelOpen }));
    },

    setSpeed: (speed) => {
      set({ speed });
    },

    cycleSpeed: () => {
      const current = get().speed;
      const idx = PLAYBACK_SPEEDS.indexOf(current);
      const next = PLAYBACK_SPEEDS[(idx + 1) % PLAYBACK_SPEEDS.length] ?? 1;
      set({ speed: next });
    },

    resetSession: (options = {}) => {
      const keepTourDone = options.keepTourDone ?? false;
      const prevTourDone = get().tourDone;
      if (!keepTourDone) {
        writeStoredTourDone(false);
      }
      set({
        ...INITIAL_SESSION_DATA,
        tourDone: keepTourDone ? prevTourDone : false,
      });
    },
  };
}

/**
 * Pure helper shared with `#53` (part conversations) and `ListeningIndicator`:
 * Hands-free voice listening is ONLY active while paused/listening after audio
 * unlock, with mic permission granted and unmuted. Never open during playback.
 */
export function isHandsFreeMicActive(
  session: Pick<
    SessionStoreData,
    "audioUnlocked" | "micPermission" | "micMuted"
  >,
  playerStatus: PlayerStatus
): boolean {
  if (!session.audioUnlocked) return false;
  if (session.micPermission !== "granted") return false;
  if (session.micMuted) return false;
  return playerStatus === "paused" || playerStatus === "listening";
}

export function createSessionStore(): StoreApi<SessionStore> {
  return createStore<SessionStore>((set, get) =>
    buildSessionStoreSlice(set, get)
  );
}

export const useSessionStore = create<SessionStore>((set, get) =>
  buildSessionStoreSlice(set, get)
);
