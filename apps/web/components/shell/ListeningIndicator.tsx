"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { askLesson } from "@/lib/api";
import {
  HOVER_OUT_COUNTDOWN_WINDOW_MS,
  usePlayerStore,
} from "@/lib/player-store";
import {
  isHandsFreeMicActive,
  useSessionStore,
} from "@/lib/session-store";

export interface ListeningIndicatorProps {
  lessonId: string;
  onRenderOfferJob?: (job: {
    jobId: string;
    label: string;
    etaSeconds?: number | null;
  }) => void;
}

function formatPartSlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/**
 * Hands-free voice status & typing fallback overlaid directly on the stage
 * ONLY while the lesson is paused/listening (never open during playback,
 * zero Push-to-Talk buttons anywhere).
 */
export function ListeningIndicator({
  lessonId,
  onRenderOfferJob,
}: ListeningIndicatorProps) {
  const status = usePlayerStore((s) => s.status);
  const selectedPart = usePlayerStore((s) => s.selectedPart);
  const sceneIndex = usePlayerStore((s) => s.sceneIndex);
  const currentTime = usePlayerStore((s) => s.currentTime);
  const hoverListenGraceMs = usePlayerStore((s) => s.hoverListenGraceMs);
  const keepListeningPinned = usePlayerStore((s) => s.keepListeningPinned);
  const play = usePlayerStore((s) => s.play);
  const keepListening = usePlayerStore((s) => s.keepListening);
  const setVoiceTypingFocused = usePlayerStore((s) => s.setVoiceTypingFocused);

  const audioUnlocked = useSessionStore((s) => s.audioUnlocked);
  const micPermission = useSessionStore((s) => s.micPermission);
  const micMuted = useSessionStore((s) => s.micMuted);
  const toggleMicMuted = useSessionStore((s) => s.toggleMicMuted);

  const [typedQuestion, setTypedQuestion] = useState("");
  const [showTypeBox, setShowTypeBox] = useState(false);
  const [asking, setAsking] = useState(false);
  const [quickAnswer, setQuickAnswer] = useState<string | null>(null);
  const typeInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    return () => {
      usePlayerStore.getState().setVoiceTypingFocused(false);
    };
  }, []);

  const isPausedForVoice = status === "paused" || status === "listening";
  if (!audioUnlocked || !isPausedForVoice) {
    return null;
  }

  const micActive = isHandsFreeMicActive(
    { audioUnlocked, micPermission, micMuted },
    status
  );
  const typingOnly = !micActive;

  const countdownSeconds =
    micActive &&
    hoverListenGraceMs !== null &&
    hoverListenGraceMs > 0 &&
    hoverListenGraceMs <= HOVER_OUT_COUNTDOWN_WINDOW_MS
      ? Math.max(1, Math.ceil(hoverListenGraceMs / 1000))
      : null;

  async function handleAskSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const q = typedQuestion.trim();
    if (!q || asking) return;
    usePlayerStore.getState().setVoiceEngagement("engaged");
    setAsking(true);
    setQuickAnswer(null);
    try {
      const res = await askLesson(lessonId, {
        question: q,
        scene_idx: sceneIndex,
        t: currentTime,
        part_key: selectedPart,
      });
      setTypedQuestion("");
      if (res.kind === "render_offer") {
        onRenderOfferJob?.({
          jobId: res.job_id || `job-render-${Date.now()}`,
          label: q,
          etaSeconds: res.eta_s ?? 20,
        });
        play();
        return;
      }
      setQuickAnswer(res.text);
    } catch {
      setQuickAnswer("Could not reach the tutor right now. Try again.");
    } finally {
      setAsking(false);
    }
  }

  return (
    <div
      data-testid="listening-indicator"
      data-listening={micActive ? "active" : "typing"}
      data-grace-state={
        countdownSeconds !== null
          ? "countdown"
          : hoverListenGraceMs !== null
            ? "grace"
            : keepListeningPinned
              ? "pinned"
              : "steady"
      }
      data-player-ui="true"
      onClick={(e) => e.stopPropagation()}
      onPointerMove={(e) => e.stopPropagation()}
      className="absolute right-3 top-3 z-30 flex max-w-[min(460px,calc(100%-1.5rem))] flex-col items-end gap-1.5"
    >
      {micActive ? (
        <div
          className={`inline-flex flex-wrap items-center gap-2 rounded-lg border bg-fg-sheet/95 px-3 py-1.5 text-xs font-semibold text-fg-ink shadow-[3px_4px_0_rgba(36,86,66,0.10)] backdrop-blur-sm ${
            countdownSeconds !== null
              ? "border-fg-ochre"
              : "border-fg-russet/65"
          }`}
        >
          <span className="relative flex h-2.5 w-2.5 shrink-0">
            <span className="absolute inline-flex h-full w-full rounded-full bg-fg-russet opacity-75 animate-ping motion-reduce:animate-none" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-fg-russet" />
          </span>
          {countdownSeconds !== null ? (
            <span
              data-testid="hover-grace-countdown"
              role="status"
              aria-live="polite"
              className="text-fg-forest"
            >
              Still listening… resuming in {countdownSeconds}s
            </span>
          ) : (
            <span>
              Listening
              {selectedPart ? ` · ${formatPartSlug(selectedPart)}` : "…"}
            </span>
          )}

          {countdownSeconds !== null && (
            <button
              type="button"
              data-testid="keep-listening-btn"
              onClick={keepListening}
              className="rounded-md border border-fg-forest/55 bg-fg-ochre/40 px-2.5 py-0.5 font-body text-[11px] font-bold text-fg-forest transition motion-reduce:transition-none hover:bg-fg-ochre/65 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fg-forest"
            >
              Keep listening
            </button>
          )}

          {(countdownSeconds !== null ||
            keepListeningPinned ||
            status === "listening") && (
            <button
              type="button"
              data-testid="continue-playback-btn"
              onClick={() => play()}
              className="rounded-md border border-fg-forest bg-fg-forest px-2.5 py-0.5 font-body text-[11px] font-bold text-fg-sheet shadow-[0_1px_0_#183a2c] transition motion-reduce:transition-none hover:bg-[#1c4434] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fg-forest"
            >
              Continue ▶
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              const next = !showTypeBox;
              setShowTypeBox(next);
              setVoiceTypingFocused(next);
              if (next) {
                setTimeout(() => typeInputRef.current?.focus(), 0);
              }
            }}
            aria-label="Type a question instead"
            title="Type instead"
            className="rounded-md border border-[#b7baaa] bg-fg-paper px-1.5 py-0.5 font-label text-[10px] font-semibold text-fg-forest transition motion-reduce:transition-none hover:border-fg-forest hover:bg-fg-ochre/25"
          >
            ⌨
          </button>
          {countdownSeconds === null && (
            <button
              type="button"
              data-testid="listening-mute-btn"
              onClick={toggleMicMuted}
              aria-label="Mute microphone"
              title="Mute mic"
              className="rounded-md border border-[#b7baaa] bg-fg-paper px-2 py-0.5 font-label text-[10px] font-semibold text-fg-muted transition motion-reduce:transition-none hover:border-fg-russet hover:text-fg-russet"
            >
              Mute
            </button>
          )}
        </div>
      ) : null}

      {(typingOnly || showTypeBox) && (
        <form
          data-testid="listening-typing-fallback"
          onSubmit={(e) => void handleAskSubmit(e)}
          className="flex w-full items-center gap-1.5 rounded-lg border border-fg-line bg-fg-sheet/95 px-2.5 py-1 text-xs text-fg-ink shadow-[3px_4px_0_rgba(36,86,66,0.10)] backdrop-blur-sm"
        >
          <span aria-hidden="true" className="pl-1 text-fg-muted">
            ⌨
          </span>
          <input
            ref={typeInputRef}
            type="text"
            data-testid="listening-type-input"
            value={typedQuestion}
            disabled={asking}
            onFocus={() => setVoiceTypingFocused(true)}
            onBlur={() => setVoiceTypingFocused(false)}
            onChange={(e) => setTypedQuestion(e.target.value)}
            placeholder={
              selectedPart
                ? `Ask about ${formatPartSlug(selectedPart)}…`
                : "Paused — type a question…"
            }
            aria-label="Ask a question while paused"
            className="min-w-[160px] flex-1 bg-transparent py-1 text-xs text-fg-ink placeholder:text-fg-muted focus:outline-none"
          />
          <button
            type="submit"
            disabled={asking || typedQuestion.trim().length === 0}
            className="rounded-md border border-fg-forest bg-fg-forest px-2.5 py-1 font-body text-[11px] font-bold text-fg-sheet transition motion-reduce:transition-none hover:bg-[#1c4434] disabled:opacity-45"
          >
            {asking ? "…" : "Ask"}
          </button>
        </form>
      )}

      {quickAnswer && (
        <div
          data-testid="listening-quick-answer"
          role="status"
          className="w-full rounded-xl border border-fg-forest/40 bg-fg-sheet/98 p-3 text-xs leading-relaxed text-fg-ink shadow-[3px_4px_0_rgba(36,86,66,0.10)] backdrop-blur-sm"
        >
          <div className="flex items-start justify-between gap-2">
            <p className="flex-1">{quickAnswer}</p>
            <button
              type="button"
              aria-label="Dismiss answer"
              onClick={() => setQuickAnswer(null)}
              className="text-fg-muted hover:text-fg-ink"
            >
              ×
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default ListeningIndicator;
