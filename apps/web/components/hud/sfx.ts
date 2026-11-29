"use client";

import { usePlayerStore } from "@/lib/player-store";

type WebkitWindow = Window & {
  webkitAudioContext?: typeof AudioContext;
};

let sharedAudioContext: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AudioCtx =
    window.AudioContext ?? (window as WebkitWindow).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioContext) {
    sharedAudioContext = new AudioCtx();
  }
  if (sharedAudioContext.state === "suspended") {
    void sharedAudioContext.resume().catch(() => {});
  }
  return sharedAudioContext;
}

/** Explicitly create/resume the shared AudioContext during a user gesture (StartGate ▶ Play). */
export async function unlockSharedAudioContext(): Promise<boolean> {
  try {
    const ctx = getAudioContext();
    if (!ctx) return false;
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    return ctx.state === "running";
  } catch {
    return false;
  }
}

function isMuted(): boolean {
  return usePlayerStore.getState().muted;
}

function scheduleTone(
  ctx: AudioContext,
  options: {
    freq: number;
    endFreq?: number;
    startOffset?: number;
    duration: number;
    gain?: number;
    type?: OscillatorType;
  }
): void {
  const startAt = ctx.currentTime + (options.startOffset ?? 0);
  const stopAt = startAt + options.duration;
  const osc = ctx.createOscillator();
  const amp = ctx.createGain();

  osc.type = options.type ?? "sine";
  osc.frequency.setValueAtTime(options.freq, startAt);
  if (options.endFreq && options.endFreq !== options.freq) {
    osc.frequency.exponentialRampToValueAtTime(options.endFreq, stopAt);
  }

  const peak = options.gain ?? 0.045;
  amp.gain.setValueAtTime(0.0001, startAt);
  amp.gain.exponentialRampToValueAtTime(peak, startAt + 0.012);
  amp.gain.exponentialRampToValueAtTime(0.0001, stopAt);

  osc.connect(amp);
  amp.connect(ctx.destination);
  osc.start(startAt);
  osc.stop(stopAt + 0.01);
}

const MAX_TRACKED_CUE_KEYS = 128;
const MIN_CUE_GAP_MS = 90;

/** Soft attention tick duration (~55 ms, within 40–80 ms target) and quiet peak gain. */
export const ATTENTION_CUE_DURATION_S = 0.055;
export const ATTENTION_CUE_GAIN = 0.016;

/** Soft pocket-watch clock tick parameters for the 10 s checkpoint timer (#133). */
export const CLOCK_TICK_DURATION_S = 0.032;
export const CLOCK_TICK_URGENT_DURATION_S = 0.028;
export const CLOCK_TICK_GAIN = 0.018;
export const CLOCK_TICK_URGENT_GAIN = 0.025;

const playedAttentionEventKeys = new Set<string>();
let lastAttentionCueAtMs = -Infinity;

/** Clears deduplicated attention-cue event keys (used in unit tests and lesson resets). */
export function resetAttentionCueState(): void {
  playedAttentionEventKeys.clear();
  lastAttentionCueAtMs = -Infinity;
}

/**
 * Quiet, short tactile counter tick (~55 ms, low gain, rapid downward pitch envelope
 * with zero bell ring) when the voice assistant asks or starts listening (#95).
 * - Strictly one cue per `eventKey` (never repeated across React re-renders).
 * - Respects Sound off (`usePlayerStore.getState().muted`).
 */
export function playAttentionCue(eventKey?: string): boolean {
  if (isMuted()) return false;

  if (eventKey) {
    if (playedAttentionEventKeys.has(eventKey)) {
      return false;
    }
  } else {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (now - lastAttentionCueAtMs < MIN_CUE_GAP_MS) {
      return false;
    }
  }

  try {
    const ctx = getAudioContext();
    if (!ctx) return false;

    if (eventKey) {
      playedAttentionEventKeys.add(eventKey);
      if (playedAttentionEventKeys.size > MAX_TRACKED_CUE_KEYS) {
        const oldest = playedAttentionEventKeys.values().next().value;
        if (oldest !== undefined) {
          playedAttentionEventKeys.delete(oldest);
        }
      }
    }
    lastAttentionCueAtMs =
      typeof performance !== "undefined" ? performance.now() : Date.now();

    const startAt = ctx.currentTime;
    const stopAt = startAt + ATTENTION_CUE_DURATION_S;
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();

    // Fast downward pitch drop (290 Hz -> 115 Hz in 55 ms) produces a soft wooden/counter
    // click with zero sustained pitch or bell-like ring.
    osc.type = "sine";
    osc.frequency.setValueAtTime(290, startAt);
    osc.frequency.exponentialRampToValueAtTime(115, stopAt);

    amp.gain.setValueAtTime(0.0001, startAt);
    amp.gain.exponentialRampToValueAtTime(ATTENTION_CUE_GAIN, startAt + 0.003);
    amp.gain.exponentialRampToValueAtTime(0.0001, stopAt);

    osc.connect(amp);
    amp.connect(ctx.destination);
    osc.start(startAt);
    osc.stop(stopAt + 0.005);
    return true;
  } catch {
    return false;
  }
}

/** Subtle confirmation blip when the learner explicitly enables SFX. */
export function playUnmuteSound(): void {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    scheduleTone(ctx, { freq: 660, endFreq: 880, duration: 0.08, gain: 0.035 });
  } catch {
    // Web Audio is optional; ignore unsupported environments.
  }
}

/**
 * Soft, quiet pocket-watch clock tick for the 10 s checkpoint timer (#133).
 * - Normal (`urgent: false`): warm, crisp 32 ms escapement click (420 Hz -> 155 Hz, gain 0.018).
 * - Urgent (`urgent: true`, last 3 s): slightly brighter 28 ms tick (640 Hz -> 235 Hz, gain 0.025).
 * - Strictly muted-aware (`usePlayerStore.getState().muted`) with zero bell chime.
 */
export function playClockTickSound(options?: { urgent?: boolean }): boolean {
  if (isMuted()) return false;
  try {
    const ctx = getAudioContext();
    if (!ctx) return false;

    const urgent = Boolean(options?.urgent);
    const duration = urgent
      ? CLOCK_TICK_URGENT_DURATION_S
      : CLOCK_TICK_DURATION_S;
    const peakGain = urgent ? CLOCK_TICK_URGENT_GAIN : CLOCK_TICK_GAIN;
    const startFreq = urgent ? 640 : 420;
    const endFreq = urgent ? 235 : 155;

    const startAt = ctx.currentTime;
    const stopAt = startAt + duration;
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();

    osc.type = urgent ? "triangle" : "sine";
    osc.frequency.setValueAtTime(startFreq, startAt);
    osc.frequency.exponentialRampToValueAtTime(endFreq, stopAt);

    amp.gain.setValueAtTime(0.0001, startAt);
    amp.gain.exponentialRampToValueAtTime(peakGain, startAt + 0.0025);
    amp.gain.exponentialRampToValueAtTime(0.0001, stopAt);

    osc.connect(amp);
    amp.connect(ctx.destination);
    osc.start(startAt);
    osc.stop(stopAt + 0.004);
    return true;
  } catch {
    return false;
  }
}

/** Soft clock tick on checkpoint entry (replaces the old two-note bell chime, #133). */
export function playQuizEnterSound(): void {
  playClockTickSound({ urgent: false });
}

/** Soft tactile tick when selecting or submitting an answer. */
export function playSelectSound(): void {
  if (isMuted()) return;
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    scheduleTone(ctx, { freq: 520, duration: 0.045, gain: 0.028 });
  } catch {
    // Ignore audio errors
  }
}

/** Celebratory ascending arpeggio on a right answer; pitch lifts slightly with streak. */
export function playCorrectSound(streak = 1): void {
  if (isMuted()) return;
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    const semitoneBoost = Math.min(streak - 1, 5);
    const shift = Math.pow(2, Math.max(0, semitoneBoost) / 12);
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((baseFreq, idx) => {
      scheduleTone(ctx, {
        freq: baseFreq * shift,
        startOffset: idx * 0.06,
        duration: idx === notes.length - 1 ? 0.22 : 0.11,
        gain: 0.045,
        type: "triangle",
      });
    });
  } catch {
    // Ignore audio errors
  }
}

/** Quiet, brief low strike cue on a wrong answer or timeout (no rewind sweep, #133). */
export function playStrikeSound(): boolean {
  if (isMuted()) return false;
  try {
    const ctx = getAudioContext();
    if (!ctx) return false;
    scheduleTone(ctx, {
      freq: 280,
      endFreq: 185,
      duration: 0.1,
      gain: 0.028,
      type: "sine",
    });
    return true;
  } catch {
    return false;
  }
}

/** Alias kept for backward compatibility; plays the quiet strike cue (#133). */
export function playWrongRewindSound(): void {
  playStrikeSound();
}
