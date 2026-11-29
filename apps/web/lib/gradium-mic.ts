/**
 * Browser Microphone → AudioWorklet (24 kHz 16-bit mono PCM) → Gradium STT WebSocket.
 *
 * Cross-browser & reliability guarantees (`Issue #97`):
 * - Uses the shared `AudioContext` (`lib/audio-unlock.ts`) at the device's native
 *   sample rate (Safari 44.1/48 kHz, Firefox native OS rate, Chrome) so
 *   `createMediaStreamSource` never fails with sample-rate mismatch and Safari
 *   never suspends mic capture started outside a click handler.
 * - Resamples any input sample rate to 24,000 Hz 16-bit signed mono PCM in
 *   `pcm-processor.js` (with pure Web Audio fallback — zero `audio/webm` paths).
 * - Never calls `navigator.permissions.query({ name: "microphone" })` (unsupported
 *   in Firefox); classifies denied vs. missing device vs. busy mic cleanly.
 * - Initializes mic + AudioWorklet BEFORE fetching the 5-second Gradium single-use
 *   token so `new WebSocket(wsUrl)` opens within milliseconds of token minting.
 * - Logs every stage with `performance.now()` timings (redacting all tokens) and
 *   reconnects ONCE with a fresh single-use token on unexpected WebSocket close.
 * - Releases mic tracks immediately on turn end, pause/cancel, tab hide, or page leave.
 *
 * Security invariants (`SECURITY.md`):
 * - NEVER accepts, stores, logs, or transmits a Gradium master API key.
 * - Requests a fresh single-use ephemeral token from `POST /v1/voice/token`
 *   on every new WebSocket connection and passes it via `?token=<single_use_token>`.
 */

import { createVoiceToken } from "./api";
import {
  getSharedAudioContext,
  isSharedAudioContextInstance,
} from "./audio-unlock";
import { isFixtureMode } from "./env";
import { useSessionStore, type MicPermission } from "./session-store";
import type { VoiceTokenRequest, VoiceTokenResponse } from "./types";

export const GRADIUM_STT_WS_URL = "wss://eu.api.gradium.ai/api/speech/asr";
export const PCM_WORKLET_URL = "/worklets/pcm-processor.js";
export const PCM_PROCESSOR_NAME = "pcm-processor";
export const TARGET_SAMPLE_RATE = 24000;
export const PCM_FRAME_SAMPLES = 1920; // 80 ms @ 24 kHz
export const DEFAULT_DELAY_IN_FRAMES = 12;
export const DEFAULT_VAD_THRESHOLD = 0.65;
export const DEFAULT_VAD_CONSECUTIVE_STEPS = 5;
export const DEFAULT_FLUSH_TIMEOUT_MS = 1600; // Must exceed delay_in_frames * 80 ms (960 ms)
export const DEFAULT_RECONNECT_DELAY_MS = 250;
const MAX_PREREADY_AUDIO_CHUNKS = 35; // ~2.8 s @ 80 ms/chunk
const MAX_GLOBAL_VOICE_LOGS = 60;

const registeredWorkletContexts = new WeakMap<AudioContext, Promise<void>>();

export type MicSessionState =
  | "idle"
  | "requesting_permission"
  | "connecting"
  | "listening"
  | "flushing"
  | "stopped"
  | "error";

export interface VoiceStageLogEntry {
  stage: string;
  elapsedMs: number;
  stageMs?: number;
  detail?: Record<string, string | number | boolean | null>;
}

type VoiceLogWindow = typeof globalThis & {
  __wonderdiveVoiceLogs?: VoiceStageLogEntry[];
};

export interface TranscriptUpdate {
  /** Full accumulated transcript for the current turn. */
  text: string;
  /** Newly received segment delta, if any. */
  delta: string;
  /** True when the turn has finalized. */
  isFinal: boolean;
}

export interface GradiumVadHorizon {
  horizon_s?: number;
  inactivity_prob?: number;
}

export interface GradiumServerMessage {
  type: string;
  text?: string;
  start_s?: number;
  stop_s?: number;
  vad?: GradiumVadHorizon[];
  flush_id?: number;
  message?: string;
  code?: number | string;
  request_id?: string;
  sample_rate?: number;
  frame_size?: number;
  delay_in_frames?: number;
}

export class GradiumMicError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "GradiumMicError";
    this.code = code;
  }
}

export interface GradiumMicOptions {
  lessonId?: string;
  language?: string;
  keywords?: string[];
  delayInFrames?: number;
  vadThreshold?: number;
  vadConsecutiveSteps?: number;
  flushTimeoutMs?: number;
  reconnectDelayMs?: number;
  /** Maximum automatic WebSocket reconnect attempts per session (default 1). */
  maxReconnects?: number;
  /** Optional simulated utterance used when hands-free runs in offline fixture mode. */
  fixtureTranscript?: string;
  /** Override fixture detection in tests. */
  fixtureMode?: boolean;
  /** Dependency injection hooks for unit tests. */
  fetchToken?: (req?: VoiceTokenRequest) => Promise<VoiceTokenResponse>;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  createAudioContext?: (options?: AudioContextOptions) => AudioContext;
  createWebSocket?: (url: string) => WebSocket;
  onStateChange?: (state: MicSessionState) => void;
  onTranscript?: (update: TranscriptUpdate) => void;
  onLevel?: (rms: number) => void;
  onVad?: (inactivityProb: number, consecutiveSteps: number) => void;
  onTurnEnd?: (finalTranscript: string) => void;
  onError?: (error: GradiumMicError) => void;
  onStageLog?: (entry: VoiceStageLogEntry) => void;
}

export interface GradiumMicSession {
  readonly state: MicSessionState;
  readonly transcript: string;
  readonly timings: readonly VoiceStageLogEntry[];
  start: () => Promise<void>;
  /** Flush remaining audio and commit the user's spoken turn. */
  finishTurn: () => Promise<string>;
  /** Abort immediately without committing a turn. */
  cancel: () => void;
}

/**
 * Convert Float32 samples `[-1, 1]` to 16-bit signed PCM (`Int16Array`).
 */
export function float32ToPcm16(samples: Float32Array): Int16Array {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    pcm[i] =
      s < 0
        ? Math.max(-32768, Math.round(s * 32768))
        : Math.min(32767, Math.round(s * 32767));
  }
  return pcm;
}

/**
 * Pure reference resampler matching `pcm-processor.js` (any input rate -> 24 kHz PCM16).
 * Used by main-thread Web Audio fallback and cross-rate unit tests (44.1k, 48k, 16k -> 24k).
 */
export function resampleFloat32To24kPcm16(
  samples: Float32Array,
  inputSampleRate: number,
  targetSampleRate = TARGET_SAMPLE_RATE
): Int16Array {
  if (!samples.length) return new Int16Array(0);
  const inRate =
    Number.isFinite(inputSampleRate) && inputSampleRate > 0
      ? inputSampleRate
      : targetSampleRate;

  if (inRate === targetSampleRate) {
    return float32ToPcm16(samples);
  }

  const estimatedLength = Math.ceil(
    (samples.length * targetSampleRate) / inRate + 2
  );
  const out = new Int16Array(estimatedLength);
  let outIdx = 0;

  const pushSample = (val: number) => {
    if (outIdx >= out.length) return;
    const s = Math.max(-1, Math.min(1, Number.isFinite(val) ? val : 0));
    out[outIdx] =
      s < 0
        ? Math.max(-32768, Math.round(s * 32768))
        : Math.min(32767, Math.round(s * 32767));
    outIdx += 1;
  };

  if (inRate > targetSampleRate) {
    const ratio = inRate / targetSampleRate;
    let downPhase = 0;
    let downAcc = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const mono = samples[i] ?? 0;
      const remaining = Math.max(0, ratio - downPhase);
      if (remaining > 1) {
        downAcc += mono;
        downPhase += 1;
      } else {
        downAcc += mono * remaining;
        pushSample(downAcc / ratio);
        const leftover = Math.max(0, 1 - remaining);
        downAcc = mono * leftover;
        downPhase = leftover;
      }
    }
  } else {
    const step = inRate / targetSampleRate;
    let upPhase = step;
    let prevSample = samples[0] ?? 0;
    pushSample(prevSample);
    for (let i = 1; i < samples.length; i += 1) {
      const mono = samples[i] ?? 0;
      while (upPhase <= 1) {
        const interp = prevSample + (mono - prevSample) * upPhase;
        pushSample(interp);
        upPhase += step;
      }
      upPhase -= 1;
      prevSample = mono;
    }
  }

  return out.subarray(0, outIdx);
}

/**
 * Encode 16-bit signed little-endian PCM bytes as Base64 for `{ type: "audio", audio }`.
 */
export function pcm16ToBase64(pcm: ArrayBuffer | Int16Array): string {
  const bytes =
    pcm instanceof Int16Array
      ? new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
      : new Uint8Array(pcm);

  let binary = "";
  const chunkSize = 0x4000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(
      offset,
      Math.min(offset + chunkSize, bytes.length)
    );
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Construct the authenticated Gradium STT WebSocket URL using ONLY a single-use token.
 */
export function buildGradiumSttUrl(
  token: string,
  wsUrl?: string | null
): string {
  const trimmedToken = token.trim();
  if (!trimmedToken) {
    throw new GradiumMicError(
      "empty_token",
      "Voice token from /v1/voice/token was empty."
    );
  }
  // Defense-in-depth: refuse raw Gradium API keys (`gsk_...`) if ever misconfigured.
  if (/^gsk_[A-Za-z0-9]{16,}/.test(trimmedToken)) {
    throw new GradiumMicError(
      "unsafe_token",
      "Refusing to use a master API key in the browser WebSocket."
    );
  }

  let parsed: URL;
  try {
    parsed = new URL((wsUrl && wsUrl.trim()) || GRADIUM_STT_WS_URL);
  } catch {
    throw new GradiumMicError(
      "invalid_ws_url",
      "Invalid Gradium STT WebSocket URL."
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  const isGradiumHost =
    hostname === "gradium.ai" || hostname.endsWith(".gradium.ai");
  const isLocalhost = hostname === "localhost" || hostname === "127.0.0.1";
  const isNonProduction = process.env.NODE_ENV !== "production";

  if (parsed.protocol === "wss:") {
    if (!isGradiumHost) {
      throw new GradiumMicError(
        "untrusted_ws_host",
        "Gradium STT WebSocket host must be gradium.ai or *.gradium.ai."
      );
    }
  } else if (parsed.protocol === "ws:" && isLocalhost && isNonProduction) {
    // Allowed only for local development / E2E test servers outside production
  } else {
    throw new GradiumMicError(
      "insecure_ws_url",
      "Gradium STT WebSocket must use wss:// with a gradium.ai host."
    );
  }

  parsed.searchParams.set("token", trimmedToken);
  return parsed.toString();
}

/**
 * Extract the semantic VAD inactivity probability from a Gradium `step` (or `vad`) message.
 * Per Gradium STT docs, prefers the 2.0 s horizon (`vad[2]` or `horizon_s === 2`) or the longest horizon (`vad[vad.length - 1]`).
 */
export function extractSemanticVadProbability(
  msg: GradiumServerMessage
): number | null {
  if (
    (msg.type !== "step" && msg.type !== "vad") ||
    !Array.isArray(msg.vad) ||
    msg.vad.length === 0
  ) {
    return null;
  }

  const twoSec = msg.vad.find(
    (entry) =>
      typeof entry?.horizon_s === "number" &&
      Math.abs(entry.horizon_s - 2) < 0.05
  );
  const candidate =
    twoSec ??
    (msg.vad.length > 2 && msg.vad[2]?.horizon_s === undefined
      ? msg.vad[2]
      : msg.vad[msg.vad.length - 1]);

  if (
    !candidate ||
    typeof candidate.inactivity_prob !== "number" ||
    Number.isNaN(candidate.inactivity_prob)
  ) {
    return null;
  }
  return Math.max(0, Math.min(1, candidate.inactivity_prob));
}

/**
 * Join streaming STT text segments cleanly without doubling spaces.
 */
export function joinTranscriptSegments(segments: string[]): string {
  let acc = "";
  for (const raw of segments) {
    if (!raw) continue;
    if (!acc) {
      acc = raw.trimStart();
      continue;
    }
    const prevEndsSpace = acc.charCodeAt(acc.length - 1) <= 32;
    const nextStartsSpace = raw.charCodeAt(0) <= 32;
    const nextIsPunct = ",.;:?!)".includes(raw[0] ?? "");
    if (nextStartsSpace || prevEndsSpace || nextIsPunct) {
      acc += raw;
    } else {
      acc += ` ${raw}`;
    }
  }
  return acc.replace(/\s+/g, " ").trim();
}

/**
 * Classify `getUserMedia` errors across Safari, Firefox, and Chrome without
 * relying on `navigator.permissions.query({ name: "microphone" })` (unsupported in Firefox).
 */
export function classifyMicCaptureError(err: unknown): {
  code:
    | "mic_no_device"
    | "mic_permission_denied"
    | "mic_busy"
    | "mic_unavailable";
  permission: Extract<MicPermission, "denied" | "unavailable">;
  message: string;
} {
  const name =
    err && typeof err === "object" && "name" in err
      ? String((err as { name?: unknown }).name || "")
      : "";
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "";
  const combined = `${name} ${rawMessage}`.toLowerCase();

  if (
    name === "NotFoundError" ||
    name === "DevicesNotFoundError" ||
    /notfound|no device|requested device not found|object can not be found/i.test(
      combined
    )
  ) {
    return {
      code: "mic_no_device",
      permission: "unavailable",
      message:
        "No microphone device was found. Connect a microphone or type your question below.",
    };
  }

  if (
    name === "NotReadableError" ||
    name === "TrackStartError" ||
    name === "AbortError" ||
    /notreadable|trackstart|hardware error|in use|could not start audio source/i.test(
      combined
    )
  ) {
    return {
      code: "mic_busy",
      permission: "unavailable",
      message:
        "Microphone could not be started (it may be in use by another app). Use the text box below instead.",
    };
  }

  if (
    name === "NotAllowedError" ||
    name === "PermissionDeniedError" ||
    name === "SecurityError" ||
    /denied|not allowed|permission|dismissed/i.test(combined)
  ) {
    return {
      code: "mic_permission_denied",
      permission: "denied",
      message:
        "Microphone permission was denied. Allow microphone access in browser settings or use the text box below.",
    };
  }

  return {
    code: "mic_permission_denied",
    permission: "denied",
    message: rawMessage
      ? `Microphone permission denied (${rawMessage}). Use the text box below.`
      : "Microphone permission was denied. Use the text box below.",
  };
}

/**
 * Request microphone stream with cross-browser constraints (never forcing a fixed
 * `sampleRate`, which breaks Safari/Firefox `AudioContext.createMediaStreamSource`).
 * Automatically retries with `{ audio: true }` if a browser rejects ideal constraints.
 */
async function acquireMicrophoneStream(
  getUserMediaFn: (constraints: MediaStreamConstraints) => Promise<MediaStream>
): Promise<MediaStream> {
  const preferredConstraints: MediaStreamConstraints = {
    audio: {
      channelCount: { ideal: 1 },
      echoCancellation: { ideal: true },
      noiseSuppression: { ideal: true },
      autoGainControl: { ideal: true },
    },
  };

  try {
    return await getUserMediaFn(preferredConstraints);
  } catch (err) {
    const name =
      err && typeof err === "object" && "name" in err
        ? String((err as { name?: unknown }).name || "")
        : "";
    if (name === "OverconstrainedError" || name === "TypeError") {
      return await getUserMediaFn({ audio: true });
    }
    throw err;
  }
}

/**
 * Probe microphone access once at `StartGate` without `navigator.permissions.query({ name: "microphone" })`.
 * Immediately stops probe tracks so the hardware mic indicator stays off during playback.
 */
export async function probeMicrophonePermission(
  customGetUserMedia?: (
    constraints: MediaStreamConstraints
  ) => Promise<MediaStream>
): Promise<MicPermission> {
  const getUserMediaFn =
    customGetUserMedia ??
    (typeof navigator !== "undefined" &&
    navigator.mediaDevices &&
    typeof navigator.mediaDevices.getUserMedia === "function"
      ? navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      : null);

  if (!getUserMediaFn) {
    return "unavailable";
  }

  try {
    const stream = await getUserMediaFn({ audio: true });
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore cleanup errors
      }
    }
    return "granted";
  } catch (err) {
    return classifyMicCaptureError(err).permission;
  }
}

function redactToken(text: string, token: string | null): string {
  if (!token || token.length < 4) return text;
  return text.split(token).join("[REDACTED]");
}

const SUPPORTED_GRADIUM_LANGUAGES = new Set([
  "en",
  "fr",
  "es",
  "pt",
  "de",
  "any",
]);

function normalizeGradiumLanguage(lang?: string): string {
  if (!lang) return "en";
  const short = lang.trim().toLowerCase().slice(0, 2);
  if (lang.trim().toLowerCase() === "any") return "any";
  return SUPPORTED_GRADIUM_LANGUAGES.has(short) ? short : "en";
}

function ensureWorkletModuleLoaded(audioCtx: AudioContext): Promise<void> {
  const existing = registeredWorkletContexts.get(audioCtx);
  if (existing) {
    return existing;
  }
  const loadPromise = audioCtx.audioWorklet
    .addModule(PCM_WORKLET_URL)
    .catch((err) => {
      registeredWorkletContexts.delete(audioCtx);
      throw err;
    });
  registeredWorkletContexts.set(audioCtx, loadPromise);
  return loadPromise;
}

function recordGlobalVoiceLog(entry: VoiceStageLogEntry): void {
  const g = globalThis as VoiceLogWindow;
  if (!Array.isArray(g.__wonderdiveVoiceLogs)) {
    g.__wonderdiveVoiceLogs = [];
  }
  g.__wonderdiveVoiceLogs.push(entry);
  if (g.__wonderdiveVoiceLogs.length > MAX_GLOBAL_VOICE_LOGS) {
    g.__wonderdiveVoiceLogs.splice(
      0,
      g.__wonderdiveVoiceLogs.length - MAX_GLOBAL_VOICE_LOGS
    );
  }
}

/**
 * Create a single-turn Gradium STT microphone session.
 * Each WebSocket connection (and single reconnect) fetches a fresh single-use token
 * from `POST /v1/voice/token`.
 */
export function createGradiumMic(
  options: GradiumMicOptions = {}
): GradiumMicSession {
  const fetchToken = options.fetchToken ?? createVoiceToken;
  const vadThreshold = options.vadThreshold ?? DEFAULT_VAD_THRESHOLD;
  const vadConsecutiveSteps = Math.max(
    1,
    options.vadConsecutiveSteps ?? DEFAULT_VAD_CONSECUTIVE_STEPS
  );
  const flushTimeoutMs = Math.max(
    50,
    options.flushTimeoutMs ?? DEFAULT_FLUSH_TIMEOUT_MS
  );
  const reconnectDelayMs = Math.max(
    10,
    options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS
  );
  const maxReconnects = Math.max(0, options.maxReconnects ?? 1);
  const delayInFrames = options.delayInFrames ?? DEFAULT_DELAY_IN_FRAMES;
  const language = normalizeGradiumLanguage(options.language);

  let state: MicSessionState = "idle";
  let segments: string[] = [];
  let ws: WebSocket | null = null;
  let stream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let ownsAudioCtx = false;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let scriptProcessorNode: ScriptProcessorNode | null = null;
  let silentGain: GainNode | null = null;
  let readyReceived = false;
  let firstTranscriptLogged = false;
  let acceptingNewAudio = true;
  let preReadyQueue: string[] = [];
  let highVadSteps = 0;
  let flushIdCounter = 0;
  let reconnectAttempts = 0;
  let reconnecting = false;
  let turnCommitted = false;
  let cancelled = false;
  let activeToken: string | null = null;
  let sessionStartMs = 0;
  let timings: VoiceStageLogEntry[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let fixtureTimers: Array<ReturnType<typeof setTimeout>> = [];
  let finishResolvers: Array<(text: string) => void> = [];
  let removePageListeners: (() => void) | null = null;

  const nowMs = () =>
    typeof performance !== "undefined" ? performance.now() : Date.now();

  const logStage = (
    stage: string,
    stageStartMs?: number,
    detail?: Record<string, string | number | boolean | null>
  ) => {
    const current = nowMs();
    const entry: VoiceStageLogEntry = {
      stage,
      elapsedMs: Math.max(0, Math.round(current - sessionStartMs)),
      ...(typeof stageStartMs === "number"
        ? { stageMs: Math.max(0, Math.round(current - stageStartMs)) }
        : {}),
      ...(detail ? { detail } : {}),
    };
    timings.push(entry);
    recordGlobalVoiceLog(entry);
    options.onStageLog?.(entry);
  };

  const setState = (next: MicSessionState) => {
    if (state === next) return;
    state = next;
    options.onStateChange?.(next);
  };

  const getTranscript = () => joinTranscriptSegments(segments);

  const clearTimers = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    for (const timer of fixtureTimers) {
      clearTimeout(timer);
    }
    fixtureTimers = [];
  };

  const unbindPageLifecycle = () => {
    if (removePageListeners) {
      removePageListeners();
      removePageListeners = null;
    }
  };

  const bindPageLifecycle = () => {
    unbindPageLifecycle();
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }
    const onLeaveOrHide = () => {
      if (cancelled || turnCommitted) return;
      logStage("mic_released_on_page_leave");
      cancelled = true;
      reconnecting = false;
      clearTimers();
      unbindPageLifecycle();
      stopAudioCapture();
      closeSocketGracefully();
      setState("idle");
      resolveFinishWaiters("");
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        onLeaveOrHide();
      }
    };
    window.addEventListener("pagehide", onLeaveOrHide);
    window.addEventListener("beforeunload", onLeaveOrHide);
    document.addEventListener("visibilitychange", onVisibilityChange);
    removePageListeners = () => {
      window.removeEventListener("pagehide", onLeaveOrHide);
      window.removeEventListener("beforeunload", onLeaveOrHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  };

  const stopAudioCapture = () => {
    try {
      workletNode?.port.postMessage({ type: "stop" });
    } catch {
      // Ignore closed port
    }
    try {
      if (workletNode) {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
      }
    } catch {
      // Ignore disconnect errors
    }
    try {
      if (scriptProcessorNode) {
        scriptProcessorNode.onaudioprocess = null;
        scriptProcessorNode.disconnect();
      }
    } catch {
      // Ignore disconnect errors
    }
    try {
      sourceNode?.disconnect();
    } catch {
      // Ignore
    }
    try {
      silentGain?.disconnect();
    } catch {
      // Ignore
    }
    workletNode = null;
    scriptProcessorNode = null;
    sourceNode = null;
    silentGain = null;

    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      }
      stream = null;
    }

    if (audioCtx) {
      const ctxToCleanup = audioCtx;
      const shouldCloseCtx =
        ownsAudioCtx && !isSharedAudioContextInstance(ctxToCleanup);
      audioCtx = null;
      ownsAudioCtx = false;
      if (
        shouldCloseCtx &&
        typeof ctxToCleanup.close === "function" &&
        ctxToCleanup.state !== "closed"
      ) {
        void ctxToCleanup.close().catch(() => {});
      }
    }
    options.onLevel?.(0);
  };

  const closeSocketGracefully = () => {
    if (!ws) return;
    const sock = ws;
    ws = null;
    try {
      if (sock.readyState === 1 /* WebSocket.OPEN */) {
        sock.send(JSON.stringify({ type: "end_of_stream" }));
      }
    } catch {
      // Ignore send errors on closing socket
    }
    try {
      if (sock.readyState === 0 || sock.readyState === 1) {
        sock.close(1000, "turn_complete");
      }
    } catch {
      // Ignore
    }
  };

  const resolveFinishWaiters = (finalText: string) => {
    const waiters = finishResolvers;
    finishResolvers = [];
    for (const resolve of waiters) {
      resolve(finalText);
    }
  };

  const commitTurn = () => {
    if (turnCommitted || cancelled) return;
    turnCommitted = true;
    reconnecting = false;
    clearTimers();
    unbindPageLifecycle();
    stopAudioCapture();
    closeSocketGracefully();

    const finalText = getTranscript();
    logStage("turn_committed", undefined, {
      transcriptChars: finalText.length,
      reconnectAttempts,
    });
    setState("stopped");
    if (finalText) {
      options.onTranscript?.({
        text: finalText,
        delta: "",
        isFinal: true,
      });
      options.onTurnEnd?.(finalText);
    }
    resolveFinishWaiters(finalText);
  };

  const failSession = (err: GradiumMicError) => {
    if (cancelled) return;
    reconnecting = false;
    clearTimers();
    unbindPageLifecycle();
    stopAudioCapture();
    closeSocketGracefully();
    const safeMessage = redactToken(err.message, activeToken);
    const safeErr = new GradiumMicError(err.code, safeMessage);
    logStage("session_error", undefined, {
      code: safeErr.code,
      reconnectAttempts,
    });
    setState("error");
    options.onError?.(safeErr);
    resolveFinishWaiters(getTranscript());
  };

  const sendFlushAndScheduleCommit = () => {
    if (turnCommitted || cancelled) return;
    const flushStartedMs = nowMs();
    setState("flushing");

    try {
      workletNode?.port.postMessage({ type: "flush" });
    } catch {
      // Ignore
    }
    // Stop queueing new mic frames after flushing the worklet tail so Gradium
    // finishes decoding the 12-frame lookahead buffer cleanly.
    acceptingNewAudio = false;

    if (ws && ws.readyState === 1 /* OPEN */) {
      flushIdCounter += 1;
      try {
        ws.send(JSON.stringify({ type: "flush", flush_id: flushIdCounter }));
        logStage("flush_sent", undefined, { flushId: flushIdCounter });
      } catch {
        commitTurn();
        return;
      }
      if (flushTimer === null) {
        flushTimer = setTimeout(() => {
          flushTimer = null;
          logStage("flush_timeout_commit", flushStartedMs);
          commitTurn();
        }, flushTimeoutMs);
      }
    } else {
      commitTurn();
    }
  };

  const sendPcmChunk = (pcmBuffer: ArrayBuffer, isFinalTail = false) => {
    if (turnCommitted || cancelled) return;
    if (!acceptingNewAudio && !isFinalTail) return;
    const encoded = pcm16ToBase64(pcmBuffer);
    if (!encoded) return;

    if (readyReceived && ws && ws.readyState === 1 /* OPEN */) {
      try {
        ws.send(JSON.stringify({ type: "audio", audio: encoded }));
      } catch {
        // Buffer chunk if socket is mid-reconnect
        if (preReadyQueue.length < MAX_PREREADY_AUDIO_CHUNKS) {
          preReadyQueue.push(encoded);
        }
      }
    } else {
      if (preReadyQueue.length >= MAX_PREREADY_AUDIO_CHUNKS) {
        preReadyQueue.shift();
      }
      preReadyQueue.push(encoded);
    }
  };

  const attachScriptProcessorFallback = (
    ctx: AudioContext,
    mediaSource: MediaStreamAudioSourceNode,
    gain: GainNode
  ) => {
    const bufferSize = 2048;
    const sp = ctx.createScriptProcessor(bufferSize, 1, 1);
    let pending = new Int16Array(PCM_FRAME_SAMPLES);
    let pendingOffset = 0;

    sp.onaudioprocess = (ev: AudioProcessingEvent) => {
      if (cancelled || turnCommitted || !acceptingNewAudio) return;
      const ch0 = ev.inputBuffer.getChannelData(0);
      let sumSq = 0;
      for (let i = 0; i < ch0.length; i += 1) {
        const s = ch0[i] ?? 0;
        sumSq += s * s;
      }
      options.onLevel?.(Math.sqrt(sumSq / Math.max(1, ch0.length)));

      const resampled = resampleFloat32To24kPcm16(
        ch0,
        ev.inputBuffer.sampleRate || ctx.sampleRate || TARGET_SAMPLE_RATE,
        TARGET_SAMPLE_RATE
      );
      let readPos = 0;
      while (readPos < resampled.length) {
        const space = PCM_FRAME_SAMPLES - pendingOffset;
        const copyCount = Math.min(space, resampled.length - readPos);
        pending.set(resampled.subarray(readPos, readPos + copyCount), pendingOffset);
        pendingOffset += copyCount;
        readPos += copyCount;

        if (pendingOffset >= PCM_FRAME_SAMPLES) {
          sendPcmChunk(pending.buffer);
          pending = new Int16Array(PCM_FRAME_SAMPLES);
          pendingOffset = 0;
        }
      }
    };

    mediaSource.connect(sp);
    sp.connect(gain);
    scriptProcessorNode = sp;
  };

  /**
   * Fetch a fresh single-use Gradium token and open the STT WebSocket immediately
   * (< 2 ms between token receipt and `new WebSocket()` so 5-second tokens never expire).
   * Reconnects at most once with a brand-new token if the socket drops unexpectedly.
   */
  const openFreshSttWebSocket = async (isRetry: boolean): Promise<void> => {
    if (cancelled || turnCommitted) return;

    readyReceived = false;
    if (!isRetry) {
      setState("connecting");
    }

    const tokenStageStart = nowMs();
    logStage(isRetry ? "token_refresh_start" : "token_fetch_start", undefined, {
      attempt: reconnectAttempts + 1,
    });

    let tokenResp: VoiceTokenResponse;
    try {
      tokenResp = await fetchToken(
        options.lessonId ? { lesson_id: options.lessonId } : undefined
      );
    } catch (err) {
      if (isRetry && getTranscript().length > 0) {
        commitTurn();
        return;
      }
      failSession(
        new GradiumMicError(
          "token_failed",
          err instanceof Error
            ? err.message
            : "Could not obtain a single-use Gradium voice token."
        )
      );
      return;
    }

    if (cancelled || turnCommitted) {
      return;
    }

    activeToken = tokenResp.token;
    const parsedExp = tokenResp.expires_at
      ? Date.parse(tokenResp.expires_at)
      : Number.NaN;
    const estimatedTtlMs = Number.isNaN(parsedExp)
      ? null
      : Math.round(parsedExp - Date.now());
    logStage("token_fetched", tokenStageStart, {
      attempt: reconnectAttempts + 1,
      ttlMs: estimatedTtlMs,
      customWsUrl: Boolean(tokenResp.ws_url),
    });

    let wsUrl: string;
    try {
      wsUrl = buildGradiumSttUrl(tokenResp.token, tokenResp.ws_url);
    } catch (err) {
      failSession(
        err instanceof GradiumMicError
          ? err
          : new GradiumMicError(
              "invalid_ws_url",
              "Invalid voice WebSocket URL."
            )
      );
      return;
    }

    const wsStageStart = nowMs();
    let socketInstance: WebSocket;
    try {
      const makeWs =
        options.createWebSocket ??
        ((targetUrl: string) => new WebSocket(targetUrl));
      socketInstance = makeWs(wsUrl);
      ws = socketInstance;
    } catch (err) {
      failSession(
        new GradiumMicError(
          "ws_connect_failed",
          err instanceof Error
            ? redactToken(err.message, activeToken)
            : "WebSocket connection failed."
        )
      );
      return;
    }

    const attemptReconnectOrFail = (failureErr: GradiumMicError) => {
      if (ws !== socketInstance) return;
      ws = null;
      readyReceived = false;

      if (cancelled || turnCommitted) return;
      if (getTranscript().length > 0 && state === "flushing") {
        commitTurn();
        return;
      }

      if (reconnectAttempts < maxReconnects && !reconnecting) {
        reconnectAttempts += 1;
        reconnecting = true;
        logStage("ws_reconnecting", undefined, {
          attempt: reconnectAttempts,
          reasonCode: failureErr.code,
          delayMs: reconnectDelayMs,
        });
        setState("connecting");
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          reconnecting = false;
          void openFreshSttWebSocket(true);
        }, reconnectDelayMs);
        return;
      }

      if (getTranscript().length > 0) {
        commitTurn();
        return;
      }
      failSession(failureErr);
    };

    socketInstance.addEventListener("open", () => {
      if (cancelled || turnCommitted || ws !== socketInstance) return;
      logStage("ws_open", wsStageStart, { attempt: reconnectAttempts + 1 });

      const jsonConfig: Record<string, unknown> = {
        language,
        delay_in_frames: delayInFrames,
      };
      if (options.keywords && options.keywords.length > 0) {
        jsonConfig.keywords = {
          words: options.keywords.slice(0, 40),
          boost: 3,
        };
      }
      try {
        socketInstance.send(
          JSON.stringify({
            type: "setup",
            model_name: "default",
            input_format: "pcm",
            json_config: jsonConfig,
          })
        );
        setState("listening");
      } catch (err) {
        attemptReconnectOrFail(
          new GradiumMicError(
            "ws_setup_failed",
            err instanceof Error
              ? redactToken(err.message, activeToken)
              : "Failed to send STT setup."
          )
        );
      }
    });

    socketInstance.addEventListener("message", (event: MessageEvent) => {
      if (cancelled || turnCommitted || ws !== socketInstance) return;
      if (typeof event.data !== "string") return;

      let msg: GradiumServerMessage;
      try {
        msg = JSON.parse(event.data) as GradiumServerMessage;
      } catch {
        return;
      }

      if (msg.type === "ready") {
        readyReceived = true;
        const queuedCount = preReadyQueue.length;
        logStage("ws_ready", wsStageStart, {
          serverSampleRate: msg.sample_rate ?? TARGET_SAMPLE_RATE,
          queuedChunksFlushed: queuedCount,
        });
        if (socketInstance.readyState === 1 && queuedCount > 0) {
          const queued = preReadyQueue;
          preReadyQueue = [];
          for (const audioB64 of queued) {
            socketInstance.send(
              JSON.stringify({ type: "audio", audio: audioB64 })
            );
          }
        }
        return;
      }

      if (msg.type === "text" && typeof msg.text === "string") {
        if (msg.text.trim()) {
          highVadSteps = 0;
          if (!firstTranscriptLogged) {
            firstTranscriptLogged = true;
            logStage("first_transcript");
          }
        }
        segments.push(msg.text);
        options.onTranscript?.({
          text: getTranscript(),
          delta: msg.text,
          isFinal: false,
        });
        return;
      }

      if (msg.type === "step" || msg.type === "vad") {
        const prob = extractSemanticVadProbability(msg);
        if (prob === null) return;
        if (prob > vadThreshold) {
          highVadSteps += 1;
        } else {
          highVadSteps = 0;
        }
        options.onVad?.(prob, highVadSteps);

        if (
          state === "listening" &&
          highVadSteps >= vadConsecutiveSteps &&
          getTranscript().length > 0
        ) {
          logStage("vad_turn_end", undefined, {
            inactivityProb: Number(prob.toFixed(3)),
            consecutiveSteps: highVadSteps,
          });
          sendFlushAndScheduleCommit();
        }
        return;
      }

      if (msg.type === "flushed" || msg.type === "end_of_stream") {
        commitTurn();
        return;
      }

      if (msg.type === "error") {
        attemptReconnectOrFail(
          new GradiumMicError(
            "stt_server_error",
            redactToken(
              msg.message || "Gradium STT reported an error.",
              activeToken
            )
          )
        );
      }
    });

    socketInstance.addEventListener("error", () => {
      if (cancelled || turnCommitted || ws !== socketInstance) return;
      attemptReconnectOrFail(
        new GradiumMicError(
          "ws_error",
          "Voice stream disconnected. You can try again or type your question."
        )
      );
    });

    socketInstance.addEventListener("close", (ev: CloseEvent) => {
      if (cancelled || turnCommitted || ws !== socketInstance) return;
      if (getTranscript().length > 0 && (ev.code === 1000 || state === "flushing")) {
        commitTurn();
        return;
      }
      if (ev.code && ev.code !== 1000) {
        attemptReconnectOrFail(
          new GradiumMicError(
            `ws_closed_${ev.code}`,
            redactToken(
              ev.reason || `Voice connection closed (${ev.code}).`,
              activeToken
            )
          )
        );
      }
    });
  };

  const runFixtureSimulation = async () => {
    setState("connecting");
    const tokenStart = nowMs();
    const tokenResp = await fetchToken(
      options.lessonId ? { lesson_id: options.lessonId } : undefined
    );
    activeToken = tokenResp.token;
    logStage("fixture_token_fetched", tokenStart);
    if (cancelled) return;

    setState("listening");
    const sampleText =
      (options.fixtureTranscript && options.fixtureTranscript.trim()) ||
      "What does this part do?";
    const words = sampleText.split(/\s+/).filter(Boolean);

    words.forEach((word, idx) => {
      const t = setTimeout(() => {
        if (cancelled || turnCommitted) return;
        segments.push(word);
        options.onLevel?.(0.22 + (idx % 3) * 0.08);
        options.onTranscript?.({
          text: getTranscript(),
          delta: word,
          isFinal: false,
        });
      }, 90 * (idx + 1));
      fixtureTimers.push(t);
    });

    const endDelay = 90 * (words.length + 2);
    const vadTimer = setTimeout(() => {
      if (cancelled || turnCommitted) return;
      options.onVad?.(0.84, vadConsecutiveSteps);
      commitTurn();
    }, endDelay);
    fixtureTimers.push(vadTimer);
  };

  return {
    get state() {
      return state;
    },

    get transcript() {
      return getTranscript();
    },

    get timings() {
      return timings;
    },

    async start(): Promise<void> {
      if (
        state === "listening" ||
        state === "connecting" ||
        state === "requesting_permission"
      ) {
        return;
      }

      sessionStartMs = nowMs();
      timings = [];
      cancelled = false;
      turnCommitted = false;
      readyReceived = false;
      firstTranscriptLogged = false;
      acceptingNewAudio = true;
      reconnecting = false;
      reconnectAttempts = 0;
      preReadyQueue = [];
      segments = [];
      highVadSteps = 0;
      activeToken = null;
      clearTimers();

      const useFixtureSimulation =
        (options.fixtureMode ?? isFixtureMode()) && !options.createWebSocket;
      if (useFixtureSimulation) {
        try {
          await runFixtureSimulation();
        } catch (err) {
          failSession(
            err instanceof GradiumMicError
              ? err
              : new GradiumMicError(
                  "token_failed",
                  err instanceof Error
                    ? err.message
                    : "Could not start fixture voice session."
                )
          );
        }
        return;
      }

      const hasInjectedGetUserMedia = Boolean(options.getUserMedia);
      const getUserMediaFn =
        options.getUserMedia ??
        (typeof navigator !== "undefined" &&
        navigator.mediaDevices &&
        typeof navigator.mediaDevices.getUserMedia === "function"
          ? navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
          : null);

      if (!getUserMediaFn) {
        if (!hasInjectedGetUserMedia) {
          useSessionStore.getState().setMicPermission("unavailable");
        }
        failSession(
          new GradiumMicError(
            "mic_unavailable",
            "Microphone capture is not available in this browser. Type your question below instead."
          )
        );
        return;
      }

      setState("requesting_permission");
      const permStartMs = nowMs();
      logStage("permission_request_start");

      try {
        stream = await acquireMicrophoneStream(getUserMediaFn);
      } catch (err) {
        const classified = classifyMicCaptureError(err);
        if (!hasInjectedGetUserMedia) {
          useSessionStore.getState().setMicPermission(classified.permission);
        }
        failSession(new GradiumMicError(classified.code, classified.message));
        return;
      }

      if (cancelled) {
        stopAudioCapture();
        return;
      }

      bindPageLifecycle();

      const firstTrack =
        typeof stream.getAudioTracks === "function"
          ? stream.getAudioTracks()[0]
          : stream.getTracks()[0];
      const trackSettings =
        firstTrack && typeof firstTrack.getSettings === "function"
          ? firstTrack.getSettings()
          : undefined;

      logStage("permission_granted", permStartMs, {
        trackSampleRate: trackSettings?.sampleRate ?? null,
        trackChannels: trackSettings?.channelCount ?? null,
      });

      // Step 2: Initialize Web Audio graph at device sample rate BEFORE fetching the 5-second token!
      const graphStartMs = nowMs();
      try {
        if (options.createAudioContext) {
          audioCtx = options.createAudioContext();
          ownsAudioCtx = true;
        } else {
          audioCtx = getSharedAudioContext({ createIfMissing: true });
          ownsAudioCtx = false;
          if (!audioCtx) {
            throw new GradiumMicError(
              "webaudio_unavailable",
              "Web Audio API is unavailable."
            );
          }
        }

        if (
          (audioCtx.state === "suspended" ||
            (audioCtx.state as string) === "interrupted") &&
          typeof audioCtx.resume === "function"
        ) {
          await audioCtx.resume();
        }
        if (cancelled) {
          stopAudioCapture();
          return;
        }

        sourceNode = audioCtx.createMediaStreamSource(stream);
        silentGain = audioCtx.createGain();
        silentGain.gain.value = 0;
        silentGain.connect(audioCtx.destination);

        const canUseWorklet = Boolean(
          audioCtx.audioWorklet &&
            typeof audioCtx.audioWorklet.addModule === "function" &&
            typeof globalThis.AudioWorkletNode === "function"
        );

        let captureMode: "worklet" | "script-processor" = "worklet";
        if (canUseWorklet) {
          try {
            await ensureWorkletModuleLoaded(audioCtx);
            if (cancelled) {
              stopAudioCapture();
              return;
            }
            const WorkletNodeCtor = globalThis.AudioWorkletNode;
            workletNode = new WorkletNodeCtor(audioCtx, PCM_PROCESSOR_NAME, {
              numberOfInputs: 1,
              numberOfOutputs: 1,
              channelCount: 1,
              processorOptions: {
                inputSampleRate:
                  typeof audioCtx.sampleRate === "number"
                    ? audioCtx.sampleRate
                    : 0,
              },
            });

            workletNode.port.onmessage = (ev: MessageEvent) => {
              const data = ev.data as
                | {
                    type?: string;
                    pcm?: ArrayBuffer;
                    rms?: number;
                    final?: boolean;
                  }
                | undefined;
              if (
                !data ||
                data.type !== "pcm" ||
                !(data.pcm instanceof ArrayBuffer)
              ) {
                return;
              }
              if (typeof data.rms === "number") {
                options.onLevel?.(data.rms);
              }
              sendPcmChunk(data.pcm, Boolean(data.final));
            };

            sourceNode.connect(workletNode);
            workletNode.connect(silentGain);
          } catch (workletErr) {
            if (typeof audioCtx.createScriptProcessor === "function") {
              captureMode = "script-processor";
              attachScriptProcessorFallback(audioCtx, sourceNode, silentGain);
            } else {
              throw workletErr;
            }
          }
        } else if (typeof audioCtx.createScriptProcessor === "function") {
          captureMode = "script-processor";
          attachScriptProcessorFallback(audioCtx, sourceNode, silentGain);
        } else {
          throw new GradiumMicError(
            "worklet_unavailable",
            "AudioWorklet is not supported in this browser."
          );
        }

        logStage("audio_graph_ready", graphStartMs, {
          contextSampleRate:
            typeof audioCtx.sampleRate === "number"
              ? audioCtx.sampleRate
              : null,
          targetSampleRate: TARGET_SAMPLE_RATE,
          mode: captureMode,
        });
      } catch (err) {
        failSession(
          err instanceof GradiumMicError
            ? err
            : new GradiumMicError(
                "audio_init_failed",
                err instanceof Error
                  ? err.message
                  : "Failed to initialize microphone audio pipeline."
              )
        );
        return;
      }

      // Step 3: Fetch fresh single-use token & open Gradium STT WebSocket immediately
      await openFreshSttWebSocket(false);
    },

    async finishTurn(): Promise<string> {
      if (cancelled || turnCommitted) {
        return getTranscript();
      }
      if (
        state !== "listening" &&
        state !== "flushing" &&
        state !== "connecting"
      ) {
        return getTranscript();
      }
      if (
        (options.fixtureMode ?? isFixtureMode()) &&
        !options.createWebSocket
      ) {
        if (segments.length === 0) {
          segments.push(
            (options.fixtureTranscript && options.fixtureTranscript.trim()) ||
              "What does this part do?"
          );
        }
        commitTurn();
        return getTranscript();
      }

      const waitPromise = new Promise<string>((resolve) => {
        finishResolvers.push(resolve);
      });
      sendFlushAndScheduleCommit();
      return waitPromise;
    },

    cancel(): void {
      cancelled = true;
      reconnecting = false;
      clearTimers();
      unbindPageLifecycle();
      stopAudioCapture();
      closeSocketGracefully();
      logStage("session_cancelled");
      setState("idle");
      resolveFinishWaiters("");
    },
  };
}
