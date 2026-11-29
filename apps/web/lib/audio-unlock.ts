"use client";

/**
 * Cross-browser Web Audio & HTMLAudioElement unlock manager (`Issue #97`).
 *
 * Solves Safari (WebKit), Firefox (Gecko), and Chrome (Blink) audio policies:
 * 1. Maintains ONE shared `AudioContext` (including `webkitAudioContext`) at the
 *    device's native sample rate (44.1 kHz / 48 kHz) so `createMediaStreamSource`
 *    never throws sample-rate mismatch `NotSupportedError` in Firefox or Safari,
 *    and mic capture started later on hover-pause stays `"running"` in Safari.
 * 2. Calls `AudioContext.resume()` and plays a 1-frame silent buffer synchronously
 *    inside the user's first click/tap gesture (`StartGate` ▶ Play).
 * 3. Primes reusable `<audio>` elements (`narration` and `part`) synchronously
 *    inside that same gesture with an unmuted (`muted = false`) digital-silence
 *    `audio/wav` Blob URL (`media-src 'self' blob:` CSP-compliant; zero `audio/webm`)
 *    so Safari clears `RequireUserGestureForAudioRateChange` and allows later
 *    scenes, dive-ins, and bonus levels to autoplay without new gestures.
 */

export type AudioChannel = "narration" | "part";

export interface AudioUnlockDiagnostics {
  unlocked: boolean;
  unlockCount: number;
  lastUnlockMs: number | null;
  contextState: AudioContextState | "unavailable";
  sampleRate: number | null;
  primedChannels: AudioChannel[];
  narrationSrc: string | null;
  narrationPaused: boolean;
  narrationMuted: boolean;
  narrationCurrentTime: number;
}

type WebkitAudioWindow = typeof globalThis & {
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
  __wonderdiveAudioDiagnostics?: () => AudioUnlockDiagnostics;
};

const CHANNELS: readonly AudioChannel[] = ["narration", "part"] as const;

let sharedAudioContext: AudioContext | null = null;
let silentWavBlobUrl: string | null = null;
let unlockedOnce = false;
let unlockCount = 0;
let lastUnlockMs: number | null = null;
let cachedAudioCtor: unknown = null;
let pageLifecycleBound = false;

const channelElements = new Map<AudioChannel, HTMLAudioElement>();
const primedChannelSet = new Set<AudioChannel>();

/**
 * Build a minimal valid 16-bit mono 8 kHz PCM WAV containing 240 samples (30 ms)
 * of exact digital silence (`0x0000`). Played with `muted = false` inside the
 * first user gesture so WebKit clears `RequireUserGestureForAudioRateChange`
 * without emitting any audible click.
 */
export function buildSilentWavBytes(
  sampleRate = 8000,
  numSamples = 240
): Uint8Array {
  const pcmBytes = numSamples * 2;
  const totalBytes = 44 + pcmBytes;
  const buffer = new ArrayBuffer(totalBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, totalBytes - 8, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, 1, true); // NumChannels = 1 (mono)
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // ByteRate
  view.setUint16(32, 2, true); // BlockAlign
  view.setUint16(34, 16, true); // BitsPerSample
  writeAscii(36, "data");
  view.setUint32(40, pcmBytes, true);
  // Remaining bytes are zero-initialized by ArrayBuffer (`0x0000` silence).

  return new Uint8Array(buffer);
}

function getSilentWavBlobUrl(): string | null {
  if (silentWavBlobUrl) return silentWavBlobUrl;
  if (
    typeof Blob === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return null;
  }
  try {
    const wavBytes = buildSilentWavBytes();
    const blob = new Blob([wavBytes.buffer as ArrayBuffer], {
      type: "audio/wav",
    });
    silentWavBlobUrl = URL.createObjectURL(blob);
    return silentWavBlobUrl;
  } catch {
    return null;
  }
}

function resolveAudioContextCtor(): typeof AudioContext | null {
  const g = globalThis as WebkitAudioWindow;
  return g.AudioContext ?? g.webkitAudioContext ?? null;
}

function syncAudioCtorPool(): void {
  const currentCtor =
    typeof globalThis.Audio === "function" ? globalThis.Audio : null;
  if (cachedAudioCtor !== currentCtor) {
    cachedAudioCtor = currentCtor;
    channelElements.clear();
    primedChannelSet.clear();
  }
}

function bindPageLifecycleOnce(): void {
  if (pageLifecycleBound || typeof window === "undefined") return;
  pageLifecycleBound = true;

  const onPageHide = () => {
    for (const el of channelElements.values()) {
      try {
        el.pause();
      } catch {
        // Ignore teardown errors
      }
    }
  };

  window.addEventListener("pagehide", onPageHide);
  const g = globalThis as WebkitAudioWindow;
  g.__wonderdiveAudioDiagnostics = getAudioDiagnostics;
}

/**
 * Return the process-wide shared `AudioContext` at the device's native sample rate.
 * Never forces a synthetic sample rate so Firefox and Safari `createMediaStreamSource`
 * always match the hardware `MediaStream` rate.
 */
export function getSharedAudioContext(options?: {
  createIfMissing?: boolean;
}): AudioContext | null {
  const createIfMissing = options?.createIfMissing ?? true;
  if (sharedAudioContext && sharedAudioContext.state !== "closed") {
    return sharedAudioContext;
  }
  if (!createIfMissing) {
    return null;
  }
  const Ctor = resolveAudioContextCtor();
  if (!Ctor) {
    return null;
  }
  try {
    sharedAudioContext = new Ctor();
    bindPageLifecycleOnce();
    return sharedAudioContext;
  } catch {
    return null;
  }
}

export function isSharedAudioContextInstance(
  ctx: AudioContext | null | undefined
): boolean {
  return Boolean(ctx && sharedAudioContext && ctx === sharedAudioContext);
}

/**
 * Return (or lazily create) the reusable `HTMLAudioElement` for `channel`.
 */
export function getPrimedAudioElement(
  channel: AudioChannel = "narration"
): HTMLAudioElement | null {
  syncAudioCtorPool();
  if (typeof Audio === "undefined") return null;

  let el = channelElements.get(channel) ?? null;
  if (!el) {
    try {
      el = new Audio();
      el.preload = "auto";
      (el as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
      if (typeof el.setAttribute === "function") {
        el.setAttribute("playsinline", "true");
        el.setAttribute("webkit-playsinline", "true");
        el.setAttribute("data-audio-channel", channel);
      }
      channelElements.set(channel, el);
      bindPageLifecycleOnce();
    } catch {
      return null;
    }
  }
  return el;
}

function playSilentBufferSync(ctx: AudioContext): void {
  try {
    if (
      typeof ctx.createBuffer !== "function" ||
      typeof ctx.createBufferSource !== "function"
    ) {
      return;
    }
    const rate =
      typeof ctx.sampleRate === "number" && ctx.sampleRate > 0
        ? ctx.sampleRate
        : 48000;
    const buffer = ctx.createBuffer(1, 1, rate);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    if (typeof ctx.createGain === "function") {
      const gain = ctx.createGain();
      gain.gain.value = 0;
      source.connect(gain);
      gain.connect(ctx.destination);
    } else {
      source.connect(ctx.destination);
    }
    source.start(0);
  } catch {
    // Ignore mock/partial AudioContext implementations in unit tests
  }
}

/**
 * Unlock Web Audio AND prime pooled narration `<audio>` elements inside a user gesture.
 *
 * IMPORTANT: Call this synchronously at the top of a click/tap handler BEFORE any `await`
 * so Safari/WebKit and Firefox observe active user activation when `ctx.resume()` and
 * `audio.play()` are invoked.
 */
export function unlockBrowserAudio(
  customCreateContext?: () => AudioContext | null
): Promise<{
  contextState: AudioContextState | "unavailable";
  primedChannels: AudioChannel[];
  sampleRate: number | null;
}> {
  const t0 =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  bindPageLifecycleOnce();

  // 1. Synchronously create/resume shared AudioContext + tick 1-sample silent buffer
  const ctx = customCreateContext
    ? customCreateContext()
    : getSharedAudioContext({ createIfMissing: true });

  let resumePromise: Promise<unknown> = Promise.resolve();
  if (ctx) {
    if (
      (ctx.state === "suspended" ||
        (ctx.state as string) === "interrupted") &&
      typeof ctx.resume === "function"
    ) {
      try {
        const res = ctx.resume();
        if (res && typeof res.then === "function") {
          resumePromise = res.catch(() => {});
        }
      } catch {
        // Ignore synchronous resume errors
      }
    }
    playSilentBufferSync(ctx);
  }

  // 2. Synchronously prime reusable narration & part <audio> elements with unmuted silent WAV
  const silentUrl = getSilentWavBlobUrl();
  const primePromises: Array<Promise<void>> = [];

  if (silentUrl && typeof Audio !== "undefined") {
    for (const channel of CHANNELS) {
      const el = getPrimedAudioElement(channel);
      if (!el) continue;

      const activeMediaSrc =
        typeof el.getAttribute === "function"
          ? el.getAttribute("data-media-src")
          : null;
      const isActivelyPlayingRealMedia = Boolean(
        activeMediaSrc && !el.paused && el.src && el.src !== silentUrl
      );
      if (isActivelyPlayingRealMedia) {
        primedChannelSet.add(channel);
        continue;
      }

      const savedMuted = el.muted;
      try {
        el.muted = false;
        el.src = silentUrl;
        const playRes = el.play();
        if (playRes && typeof playRes.then === "function") {
          primePromises.push(
            playRes
              .then(() => {
                primedChannelSet.add(channel);
                if (typeof el.setAttribute === "function") {
                  el.setAttribute("data-primed", "true");
                }
                // Only restore preloaded media if acquireNarrationAudio hasn't already swapped src
                if (el.src === silentUrl) {
                  try {
                    el.pause();
                    el.currentTime = 0;
                  } catch {
                    // Ignore
                  }
                  const latestMediaSrc =
                    typeof el.getAttribute === "function"
                      ? el.getAttribute("data-media-src")
                      : activeMediaSrc;
                  if (latestMediaSrc) {
                    el.src = latestMediaSrc;
                    el.muted = savedMuted;
                  }
                }
              })
              .catch((err: unknown) => {
                const errName =
                  err && typeof err === "object" && "name" in err
                    ? String((err as { name?: unknown }).name || "")
                    : "";
                if (el.src !== silentUrl || errName === "AbortError") {
                  primedChannelSet.add(channel);
                  if (typeof el.setAttribute === "function") {
                    el.setAttribute("data-primed", "true");
                  }
                }
                if (activeMediaSrc && el.src === silentUrl) {
                  el.src = activeMediaSrc;
                  el.muted = savedMuted;
                }
              })
          );
        } else {
          primedChannelSet.add(channel);
        }
      } catch {
        // Ignore jsdom unimplemented HTMLMediaElement.play
      }
    }
  }

  unlockedOnce = true;
  unlockCount += 1;

  return Promise.allSettled([resumePromise, ...primePromises]).then(() => {
    const now =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    lastUnlockMs = Math.max(0, Math.round(now - t0));

    return {
      contextState: ctx ? ctx.state : "unavailable",
      primedChannels: Array.from(primedChannelSet),
      sampleRate:
        ctx && typeof ctx.sampleRate === "number" ? ctx.sampleRate : null,
    };
  });
}

/**
 * Prepare and return the gesture-primed `HTMLAudioElement` for narration or part audio.
 * Reuses the exact element unlocked at `StartGate` so Safari autoplays every subsequent
 * scene, dive-in, and bonus segment without needing another user gesture.
 */
export function acquireNarrationAudio(
  src: string,
  options?: {
    channel?: AudioChannel;
    muted?: boolean;
    offsetSec?: number;
    playbackRate?: number;
  }
): HTMLAudioElement | null {
  if (!src || typeof Audio === "undefined") return null;
  const channel = options?.channel ?? "narration";
  const el = getPrimedAudioElement(channel);
  if (!el) return null;

  try {
    if (!el.paused) {
      el.pause();
    }
  } catch {
    // Ignore jsdom pause errors
  }

  el.onended = null;
  el.onerror = null;
  el.preload = "auto";
  el.muted = options?.muted ?? false;
  if (typeof options?.playbackRate === "number" && options.playbackRate > 0) {
    try {
      el.playbackRate = options.playbackRate;
    } catch {
      // Ignore unsupported playbackRate
    }
  }

  if (typeof el.setAttribute === "function") {
    el.setAttribute("data-media-src", src);
  }

  // Assign src cleanly; if same URL is replayed, rewind to offsetSec
  const currentAttrSrc =
    typeof el.getAttribute === "function" ? el.getAttribute("src") : null;
  let didChangeSrc = false;
  if (currentAttrSrc !== src && el.src !== src) {
    el.src = src;
    didChangeSrc = true;
  }

  const targetOffset = Math.max(0, options?.offsetSec ?? 0);
  try {
    if (targetOffset > 0 || (!didChangeSrc && el.currentTime > 0)) {
      el.currentTime = targetOffset;
    }
  } catch {
    // If metadata isn't loaded yet in Safari, seek once loadedmetadata fires
    if (targetOffset > 0 && typeof el.addEventListener === "function") {
      const seekOnMeta = () => {
        try {
          el.currentTime = targetOffset;
        } catch {
          // Ignore
        }
      };
      el.addEventListener("loadedmetadata", seekOnMeta, { once: true });
    }
  }

  return el;
}

/**
 * Pause a primed audio channel without discarding the gesture-blessed element.
 */
export function pausePrimedAudio(
  channel: AudioChannel = "narration",
  fallbackEl?: HTMLAudioElement | null
): void {
  const el = fallbackEl ?? channelElements.get(channel) ?? null;
  if (!el) return;
  el.onended = null;
  el.onerror = null;
  try {
    el.pause();
  } catch {
    // Ignore jsdom media teardown errors
  }
}

export function getAudioDiagnostics(): AudioUnlockDiagnostics {
  const narrationEl = channelElements.get("narration") ?? null;
  const mediaSrc =
    narrationEl && typeof narrationEl.getAttribute === "function"
      ? narrationEl.getAttribute("data-media-src") || narrationEl.src || null
      : narrationEl?.src || null;

  return {
    unlocked: unlockedOnce,
    unlockCount,
    lastUnlockMs,
    contextState: sharedAudioContext ? sharedAudioContext.state : "unavailable",
    sampleRate:
      sharedAudioContext && typeof sharedAudioContext.sampleRate === "number"
        ? sharedAudioContext.sampleRate
        : null,
    primedChannels: Array.from(primedChannelSet),
    narrationSrc: mediaSrc,
    narrationPaused: narrationEl ? narrationEl.paused : true,
    narrationMuted: narrationEl ? narrationEl.muted : true,
    narrationCurrentTime: narrationEl ? narrationEl.currentTime || 0 : 0,
  };
}

/**
 * Reset singleton audio unlock state between isolated unit tests.
 */
export function resetAudioUnlockForTests(): void {
  for (const el of channelElements.values()) {
    try {
      el.pause();
    } catch {
      // Ignore
    }
  }
  channelElements.clear();
  primedChannelSet.clear();
  unlockedOnce = false;
  unlockCount = 0;
  lastUnlockMs = null;
  if (sharedAudioContext && typeof sharedAudioContext.close === "function") {
    try {
      if (sharedAudioContext.state !== "closed") {
        void sharedAudioContext.close().catch(() => {});
      }
    } catch {
      // Ignore
    }
  }
  sharedAudioContext = null;
}
