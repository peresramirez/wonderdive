"use client";

import { useSyncExternalStore } from "react";
import { useSessionStore } from "@/lib/session-store";
import type { ConfirmCardAction } from "./ConfirmCard";

export interface TalkToAIRequest {
  seq: number;
  focusTyping: boolean;
}

let pendingConfirm: ConfirmCardAction | null = null;
const confirmListeners = new Set<() => void>();

let talkSeq = 0;
const talkListeners = new Set<(req: TalkToAIRequest) => void>();

let voicePillActive = false;
const voicePillListeners = new Set<() => void>();

const voiceCommandListeners = new Set<(question: string) => void>();

function emitConfirm(): void {
  for (const fn of [...confirmListeners]) {
    fn();
  }
}

function emitVoicePill(): void {
  for (const fn of [...voicePillListeners]) {
    fn();
  }
}

export function setPendingConfirmCard(action: ConfirmCardAction | null): void {
  pendingConfirm = action;
  if (action !== null) {
    // Ensure the right Controls panel is visible whenever a confirm card arrives
    const session = useSessionStore.getState();
    if (!session.panelOpen) {
      session.setPanelOpen(true);
    }
  }
  emitConfirm();
}

export function clearPendingConfirmCard(): void {
  if (pendingConfirm === null) return;
  pendingConfirm = null;
  emitConfirm();
}

export function getPendingConfirmCard(): ConfirmCardAction | null {
  return pendingConfirm;
}

export function subscribePendingConfirmCard(listener: () => void): () => void {
  confirmListeners.add(listener);
  return () => {
    confirmListeners.delete(listener);
  };
}

export function usePendingConfirmCard(): ConfirmCardAction | null {
  return useSyncExternalStore(
    subscribePendingConfirmCard,
    getPendingConfirmCard,
    () => null
  );
}

/**
 * Triggers the voice assistant from ControlsPanel's `🎙 Talk to AI` button.
 * `VoiceLayer` subscribes to start hands-free listening (or open typing fallback when muted/denied).
 */
export function triggerTalkToAI(options?: { focusTyping?: boolean }): void {
  talkSeq += 1;
  const req: TalkToAIRequest = {
    seq: talkSeq,
    focusTyping: options?.focusTyping ?? true,
  };
  for (const fn of [...talkListeners]) {
    fn(req);
  }
}

export function subscribeTalkToAI(
  listener: (req: TalkToAIRequest) => void
): () => void {
  talkListeners.add(listener);
  return () => {
    talkListeners.delete(listener);
  };
}

/**
 * Tracks whether `VoiceLayer` is actively displaying its own stage listening pill /
 * conversation card so `LessonShell` hides `ListeningIndicator` and strictly one
 * listening pill appears on stage at a time.
 */
export function setVoicePillActive(active: boolean): void {
  if (voicePillActive === active) return;
  voicePillActive = active;
  emitVoicePill();
}

export function getVoicePillActive(): boolean {
  return voicePillActive;
}

export function subscribeVoicePillActive(listener: () => void): () => void {
  voicePillListeners.add(listener);
  return () => {
    voicePillListeners.delete(listener);
  };
}

export function useVoicePillActive(): boolean {
  return useSyncExternalStore(
    subscribeVoicePillActive,
    getVoicePillActive,
    () => false
  );
}

/**
 * Routes typed voice commands (e.g. from `ListeningIndicator`'s paused stage box)
 * through `VoiceLayer`'s full navigate + spoken-confirm + ConfirmCard pipeline.
 * Returns `true` if a `VoiceLayer` listener handled the command.
 */
export function dispatchVoiceCommand(question: string): boolean {
  if (voiceCommandListeners.size === 0) return false;
  for (const fn of [...voiceCommandListeners]) {
    fn(question);
  }
  return true;
}

export function subscribeVoiceCommand(
  listener: (question: string) => void
): () => void {
  voiceCommandListeners.add(listener);
  return () => {
    voiceCommandListeners.delete(listener);
  };
}
