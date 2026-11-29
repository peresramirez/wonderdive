"use client";

import { getApiBaseUrl, isFixtureMode } from "@/lib/env";

type AudioCtor = typeof Audio;

let sharedAudioInstance: HTMLAudioElement | null = null;
let sharedAudioCtor: AudioCtor | null = null;
let activeBlobUrl: string | null = null;
let activePlaySeq = 0;
let activeInterruptCallback: (() => void) | null = null;

function revokeActiveBlobUrl(): void {
  if (!activeBlobUrl) return;
  try {
    URL.revokeObjectURL(activeBlobUrl);
  } catch {
    // Ignore revoke errors in test environments
  }
  activeBlobUrl = null;
}

/**
 * Resolves a safe browser-playable audio URL:
 * - Rejects dangerous schemes (`javascript:`, `data:`, etc.).
 * - Allows `blob:`, `https://`, `http://`, and same-origin `/` paths.
 * - Prefixes `/v1/...` relative API audio routes (e.g. `/v1/agent/audio/<id>.wav`)
 *   with `NEXT_PUBLIC_API_BASE_URL` when running in live mode.
 */
export function resolveSafeAudioUrl(
  rawUrl: string | null | undefined
): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("blob:")) {
    return trimmed;
  }

  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//")) return null;
    if (!isFixtureMode() && trimmed.startsWith("/v1/")) {
      const base = (getApiBaseUrl() ?? "").replace(/\/+$/, "");
      return base ? `${base}${trimmed}` : trimmed;
    }
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Returns the single shared voice `<audio>` element reused across all voice turns,
 * confirmations, render offers, greetings, and `InfoCard` playback (#95).
 */
export function getSharedVoiceAudio(): HTMLAudioElement | null {
  if (typeof globalThis.Audio !== "function") return null;

  if (!sharedAudioInstance || sharedAudioCtor !== globalThis.Audio) {
    sharedAudioCtor = globalThis.Audio;
    sharedAudioInstance = new globalThis.Audio();
    if ("preload" in sharedAudioInstance) {
      sharedAudioInstance.preload = "auto";
    }
  }
  return sharedAudioInstance;
}

/**
 * Stops any clip currently playing on the shared voice audio element and notifies
 * its owner (`onInterrupted`) so UI state resets cleanly.
 */
export function stopSharedVoiceAudio(): void {
  activePlaySeq += 1;
  const prevInterrupt = activeInterruptCallback;
  activeInterruptCallback = null;

  if (sharedAudioInstance) {
    sharedAudioInstance.onended = null;
    sharedAudioInstance.onerror = null;
    try {
      sharedAudioInstance.pause();
      sharedAudioInstance.currentTime = 0;
    } catch {
      // Ignore media teardown errors
    }
  }

  revokeActiveBlobUrl();
  prevInterrupt?.();
}

export function resetSharedVoiceAudio(): void {
  stopSharedVoiceAudio();
  sharedAudioInstance = null;
  sharedAudioCtor = null;
}

export interface SharedAudioPlayOptions {
  url?: string | null;
  wavBytes?: ArrayBuffer | null;
  respectMute?: boolean;
  isMuted?: boolean;
  onEnded?: () => void;
  onError?: () => void;
  onInterrupted?: () => void;
}

/**
 * Plays a URL or synthesized WAV buffer through the single shared voice `<audio>`
 * element, stopping any prior voice clip so two voice lines never overlap.
 */
export async function playThroughSharedVoiceAudio(
  options: SharedAudioPlayOptions
): Promise<boolean> {
  stopSharedVoiceAudio();

  if (options.respectMute && options.isMuted) {
    return false;
  }

  let playSrc: string | null = null;
  if (options.wavBytes && options.wavBytes.byteLength > 0) {
    const blob = new Blob([options.wavBytes], { type: "audio/wav" });
    playSrc = URL.createObjectURL(blob);
    activeBlobUrl = playSrc;
  } else if (options.url) {
    playSrc = resolveSafeAudioUrl(options.url);
  }

  if (!playSrc) {
    return false;
  }

  const audio = getSharedVoiceAudio();
  if (!audio) {
    revokeActiveBlobUrl();
    return false;
  }

  const seq = ++activePlaySeq;
  activeInterruptCallback = options.onInterrupted ?? null;

  const cleanupIfCurrent = () => {
    if (activePlaySeq !== seq) return false;
    activeInterruptCallback = null;
    audio.onended = null;
    audio.onerror = null;
    revokeActiveBlobUrl();
    return true;
  };

  audio.muted = false;
  audio.src = playSrc;
  try {
    audio.currentTime = 0;
  } catch {
    // Ignore currentTime assignment before metadata load
  }

  audio.onended = () => {
    if (cleanupIfCurrent()) {
      options.onEnded?.();
    }
  };

  audio.onerror = () => {
    if (cleanupIfCurrent()) {
      options.onError?.();
    }
  };

  try {
    await audio.play();
    return true;
  } catch {
    if (cleanupIfCurrent()) {
      options.onError?.();
    }
    return false;
  }
}
