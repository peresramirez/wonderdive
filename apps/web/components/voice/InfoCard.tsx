"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  resolveBadgeForPart,
  useActiveDiveBadges,
} from "@/components/player/badges";
import { synthesizeSpeech } from "@/lib/api";
import type { SelectedArea } from "@/lib/player-store";
import type {
  AskResponse,
  Audience,
  Scene,
  ScenePart,
  SourceRef,
} from "@/lib/types";
import type { StageCardCoords } from "./area-select";
import { resolvePartDiveAction } from "./dive-choice";
import { formatPartLabel, sanitizeSources } from "./safe-url";
import {
  playThroughSharedVoiceAudio,
  stopSharedVoiceAudio,
} from "./shared-audio";

const INVALID_LITERAL_RE = /^(?:none|null|undefined|source)$/i;

/**
 * Parses a clean display domain strictly from `rawUrl` (stripping leading `www.`).
 * Returns `null` when the URL has no valid parseable hostname so the card hides
 * the domain chip rather than ever rendering `"None"` or `"source"`.
 */
export function parseSourceDomain(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    const host = parsed.hostname.trim().replace(/^www\./i, "").toLowerCase();
    if (
      !host ||
      !host.includes(".") ||
      host.startsWith(".") ||
      host.endsWith(".") ||
      INVALID_LITERAL_RE.test(host)
    ) {
      return null;
    }
    return host;
  } catch {
    return null;
  }
}

export interface InfoCardProps {
  position: StageCardCoords;
  reply?: AskResponse | null;
  selectedPart: string | null;
  selectedArea?: SelectedArea | null;
  scene?: Pick<Scene, "dive_into"> | null;
  scenePart?: ScenePart | null;
  partBadgeLabel?: string | null;
  readyExplainerParts?: ReadonlySet<string>;
  bonusSources?: SourceRef[] | null;
  lessonSources?: SourceRef[];
  greetingText?: string | null;
  isGreetingSpeaking?: boolean;
  greetingTextOnly?: boolean;
  isListening?: boolean;
  showTypingField?: boolean;
  isAsking?: boolean;
  liveTranscript?: string;
  muted?: boolean;
  audience: Audience;
  partExplainerEnabled: boolean;
  researchEnabled: boolean;
  diveLoading?: boolean;
  onMeasureSize?: (size: { width: number; height: number }) => void;
  onBeforePlayDescription?: () => void;
  onSubmitTypedQuestion?: (question: string) => void;
  onDiveIn: (partKey: string) => void;
  onCreateDiveIn: (partKey: string) => void;
  onCreateAreaDiveIn?: (area: SelectedArea) => void;
  onClearArea?: () => void;
  onClose: () => void;
}

/**
 * Cursor- & badge-anchored Field Guide specimen card (#53 + #95):
 * - Opens beside the cursor (or beside the part's D1/D2 badge on keyboard/voice),
 *   never under the cursor and clamped 100% inside the stage frame.
 * - Primary actions (`Dive in ↓` / `✨ Create dive-in`, `🔊 Listen`, `Aa Read`) sit
 *   right near the top of the card so diving in is one short move away.
 * - Styled in the Wonderdive Field Guide notebook palette (`--fg-sheet`, `--fg-forest`,
 *   `--fg-ochre`, `--fg-russet`, Georgia headings, Plus Jakarta Sans body).
 */
export function InfoCard({
  position,
  reply = null,
  selectedPart,
  selectedArea = null,
  scene = null,
  scenePart = null,
  partBadgeLabel,
  readyExplainerParts,
  bonusSources = null,
  lessonSources = [],
  greetingText = null,
  isGreetingSpeaking = false,
  greetingTextOnly = false,
  isListening = false,
  showTypingField = false,
  isAsking = false,
  liveTranscript = "",
  muted = false,
  audience,
  partExplainerEnabled,
  researchEnabled,
  diveLoading = false,
  onMeasureSize,
  onBeforePlayDescription,
  onSubmitTypedQuestion,
  onDiveIn,
  onCreateDiveIn,
  onCreateAreaDiveIn,
  onClearArea,
  onClose,
}: InfoCardProps) {
  const [isPlayingAudio, setIsPlayingAudio] = useState(false);
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [isReadingExpanded, setIsReadingExpanded] = useState(true);
  const [typedText, setTypedText] = useState("");
  const [isPhoneSheet, setIsPhoneSheet] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return window.innerWidth > 0 && window.innerWidth < 768;
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncViewport = () => {
      setIsPhoneSheet(window.innerWidth > 0 && window.innerWidth < 768);
    };
    syncViewport();
    window.addEventListener("resize", syncViewport);
    return () => window.removeEventListener("resize", syncViewport);
  }, []);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const ownsSharedAudioRef = useRef(false);

  const activeBadgeSnapshot = useActiveDiveBadges();
  const isAreaMode = Boolean(selectedArea && !reply?.part_key);
  const effectivePartKey = isAreaMode
    ? null
    : (reply?.part_key ?? selectedPart ?? scenePart?.part_key ?? null);

  const matchedStoreBadge =
    !isAreaMode && effectivePartKey
      ? resolveBadgeForPart(effectivePartKey, activeBadgeSnapshot.badges)
      : null;

  const effectiveBadgeLabel = isAreaMode
    ? null
    : partBadgeLabel !== undefined
      ? partBadgeLabel
      : (matchedStoreBadge?.label ?? null);

  const title = isAreaMode
    ? "Selected Area"
    : scenePart?.name ||
      matchedStoreBadge?.name ||
      (effectivePartKey ? formatPartLabel(effectivePartKey) : "Voice Tutor");

  const primaryDescription = isAreaMode
    ? `Region (${Math.round(selectedArea!.bbox.x)}, ${Math.round(selectedArea!.bbox.y)}) · ${Math.round(selectedArea!.bbox.width)} × ${Math.round(selectedArea!.bbox.height)} in ${selectedArea!.sceneId}.`
    : reply?.text ||
      scenePart?.note ||
      "Ask out loud about this part or explore deeper below.";

  const deeperText =
    !isAreaMode &&
    reply?.deeper_text &&
    reply.deeper_text.trim() !== primaryDescription.trim()
      ? reply.deeper_text
      : null;

  const resolvedAudioUrl = isAreaMode
    ? null
    : reply?.audio_url || scenePart?.note_audio_url || null;

  const fallbackSources =
    bonusSources && bonusSources.length > 0 ? bonusSources : lessonSources;
  const rawSources =
    reply?.sources && reply.sources.length > 0 ? reply.sources : fallbackSources;
  const safeSources = researchEnabled ? sanitizeSources(rawSources) : [];

  const diveChoice = resolvePartDiveAction({
    partKey: effectivePartKey,
    scene,
    scenePart,
    readyExplainerParts,
  });

  // Report exact rendered card dimensions so corner flips stay 100% inside the stage
  useEffect(() => {
    if (!onMeasureSize || !cardRef.current) return;
    const el = cardRef.current;
    const report = () => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (w > 0 && h > 0) {
        onMeasureSize({ width: w, height: h });
      }
    };
    report();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  }, [
    deeperText,
    greetingText,
    isAsking,
    isReadingExpanded,
    liveTranscript,
    onMeasureSize,
    primaryDescription,
    safeSources.length,
    showTypingField,
  ]);

  const stopAudio = useCallback(() => {
    if (ownsSharedAudioRef.current) {
      ownsSharedAudioRef.current = false;
      stopSharedVoiceAudio();
    }
    setIsPlayingAudio(false);
    setIsLoadingAudio(false);
  }, []);

  useEffect(() => {
    setIsReadingExpanded(true);
    setAudioError(null);
    return () => {
      stopAudio();
    };
  }, [effectivePartKey, reply, selectedArea, stopAudio]);

  const handleListenClick = async () => {
    setAudioError(null);
    if (isPlayingAudio || isLoadingAudio) {
      stopAudio();
      return;
    }

    onBeforePlayDescription?.();

    let wavBytes: ArrayBuffer | null = null;
    if (!resolvedAudioUrl) {
      setIsLoadingAudio(true);
      try {
        const synthesized = await synthesizeSpeech({
          text: primaryDescription.slice(0, 400),
          audience,
        });
        if (!synthesized || synthesized.byteLength === 0) {
          setIsLoadingAudio(false);
          setAudioError(
            "Voice clip is unavailable in offline mode without a stored audio URL."
          );
          return;
        }
        wavBytes = synthesized;
      } catch {
        setIsLoadingAudio(false);
        setAudioError("Could not synthesize audio right now.");
        return;
      }
    }

    ownsSharedAudioRef.current = true;
    setIsLoadingAudio(false);
    setIsPlayingAudio(true);

    const started = await playThroughSharedVoiceAudio({
      url: resolvedAudioUrl,
      wavBytes,
      onEnded: () => {
        ownsSharedAudioRef.current = false;
        setIsPlayingAudio(false);
        setIsLoadingAudio(false);
      },
      onError: () => {
        ownsSharedAudioRef.current = false;
        setIsPlayingAudio(false);
        setIsLoadingAudio(false);
        setAudioError("Could not play explanation audio.");
      },
      onInterrupted: () => {
        ownsSharedAudioRef.current = false;
        setIsPlayingAudio(false);
        setIsLoadingAudio(false);
      },
    });

    if (!started) {
      ownsSharedAudioRef.current = false;
      setIsPlayingAudio(false);
      setAudioError("Audio playback was blocked by the browser.");
    }
  };

  const handleQuestionSubmit = (ev: React.FormEvent) => {
    ev.preventDefault();
    if (isAsking || !onSubmitTypedQuestion) return;
    const trimmed = typedText.trim();
    if (!trimmed) return;
    setTypedText("");
    onSubmitTypedQuestion(trimmed);
  };

  const micStateAttr = isGreetingSpeaking
    ? "greeting"
    : isListening
      ? "listening"
      : "muted";

  const cardNode = (
    <div
      ref={cardRef}
      data-testid="info-card"
      data-layout={isPhoneSheet ? "bottom-sheet" : "anchored"}
      data-player-ui="true"
      role="dialog"
      aria-label={`Explanation: ${title}`}
      style={
        isPhoneSheet
          ? {
              position: "fixed",
              left: 0,
              right: 0,
              bottom: 0,
              zIndex: 50,
            }
          : {
              position: "absolute",
              left: position.left,
              top: position.top,
              zIndex: 40,
            }
      }
      className="pointer-events-auto max-h-[calc(100%-24px)] w-[304px] max-w-[calc(100%-24px)] overflow-y-auto rounded-xl border border-fg-forest/35 bg-fg-sheet p-3 text-xs text-fg-ink shadow-[3px_5px_0_rgba(36,86,66,0.10),0_14px_28px_-14px_rgba(35,54,45,0.22)] sm:w-[318px] max-md:!fixed max-md:!inset-x-0 max-md:!bottom-0 max-md:!top-auto max-md:!z-50 max-md:max-h-[50dvh] max-md:w-full max-md:max-w-full max-md:rounded-b-none max-md:rounded-t-2xl max-md:border-x-0 max-md:border-b-0 max-md:border-t max-md:px-4 max-md:pb-[calc(1rem+env(safe-area-inset-bottom,0px))] max-md:pt-2.5 max-md:shadow-[0_-10px_28px_-10px_rgba(35,54,45,0.28)]"
    >
      {/* Subtle bottom-sheet handle bar on phones */}
      <div
        aria-hidden="true"
        className="mx-auto mb-2 h-1 w-10 rounded-full bg-fg-line/85 md:hidden"
      />

      {/* Header: badge/emblem + Georgia title + mic status + Close */}
      <header className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {effectiveBadgeLabel ? (
            <span
              data-testid="info-card-badge"
              className="inline-flex shrink-0 items-center justify-center rounded-[4px] border border-fg-forest/25 bg-fg-ochre/75 px-1.5 py-0.5 font-label text-[10px] font-bold text-fg-forest"
            >
              {effectiveBadgeLabel}
            </span>
          ) : (
            <span
              aria-hidden="true"
              className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-fg-forest font-heading text-[11px] font-bold italic text-fg-sheet"
            >
              {isAreaMode ? "⬚" : "i"}
            </span>
          )}
          <strong className="truncate font-heading text-sm font-bold text-fg-ink">
            {title}
          </strong>
        </div>

        <div className="flex flex-none items-center gap-1.5">
          <span
            data-testid="mic-state-badge"
            data-mic-state={micStateAttr}
            className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-label text-[10px] font-semibold ${
              isListening
                ? "border-fg-russet/45 bg-fg-russet/10 text-fg-russet"
                : isGreetingSpeaking
                  ? "border-fg-forest/40 bg-fg-ochre/30 text-fg-forest"
                  : "border-fg-line bg-fg-paper text-fg-muted"
            }`}
          >
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 rounded-full ${
                isListening
                  ? "bg-fg-russet animate-ping"
                  : isGreetingSpeaking
                    ? "bg-fg-forest animate-pulse"
                    : "bg-fg-muted"
              }`}
            />
            <span>
              {isGreetingSpeaking
                ? "Speaking…"
                : isListening
                  ? "🎙 I'm listening"
                  : "Mic muted"}
            </span>
          </span>

          <button
            type="button"
            onClick={() => {
              stopAudio();
              if (isAreaMode && onClearArea) {
                onClearArea();
              } else {
                onClose();
              }
            }}
            aria-label="Close explanation and resume"
            title="Close"
            className="grid h-11 w-11 place-items-center rounded-md border border-fg-line bg-fg-paper text-sm font-bold text-fg-muted transition hover:border-fg-forest hover:text-fg-ink lg:h-6 lg:w-6 lg:text-xs"
          >
            ×
          </button>
        </div>
      </header>

      {/* Primary actions right near the top so Dive in / ✨ Create dive-in is one short move from the cursor */}
      <div
        role="group"
        aria-label="Explanation actions"
        className="mt-2 flex flex-wrap items-center gap-1.5"
      >
        {isAreaMode && selectedArea && onCreateAreaDiveIn && (
          <button
            type="button"
            data-testid="create-area-dive-btn"
            data-tour="part-dive"
            disabled={!partExplainerEnabled || diveLoading}
            onClick={() => {
              stopAudio();
              onCreateAreaDiveIn(selectedArea);
            }}
            className="inline-flex min-h-[44px] items-center justify-center gap-1 rounded-lg border border-fg-forest bg-fg-forest px-3 py-1.5 font-body text-[11px] font-bold text-fg-sheet shadow-[0_2px_0_#183a2c] transition hover:bg-[#1c4434] disabled:opacity-45 lg:min-h-0 lg:px-2.5 lg:py-1"
          >
            {!partExplainerEnabled
              ? "✨ Create dive-in (Soon)"
              : diveLoading
                ? "Creating…"
                : "✨ Create dive-in for this area"}
          </button>
        )}

        {!isAreaMode && effectivePartKey && diveChoice?.mode === "dive_in" && (
          <button
            type="button"
            data-testid="info-dive-btn"
            data-tour="part-dive"
            data-dive-mode="dive_in"
            disabled={!partExplainerEnabled || diveLoading}
            onClick={() => {
              stopAudio();
              onDiveIn(effectivePartKey);
            }}
            className="inline-flex min-h-[44px] items-center justify-center gap-1 rounded-lg border border-fg-forest bg-fg-forest px-3 py-1.5 font-body text-[11px] font-bold text-fg-sheet shadow-[0_2px_0_#183a2c] transition hover:bg-[#1c4434] disabled:opacity-45 lg:min-h-0 lg:px-2.5 lg:py-1"
          >
            {!partExplainerEnabled
              ? "Dive in (Soon)"
              : diveLoading
                ? "Starting…"
                : diveChoice.label}
          </button>
        )}

        {!isAreaMode &&
          effectivePartKey &&
          diveChoice?.mode === "create_dive_in" && (
            <button
              type="button"
              data-testid="info-create-dive-btn"
              data-tour="part-dive"
              data-dive-mode="create_dive_in"
              disabled={!partExplainerEnabled || diveLoading}
              onClick={() => {
                stopAudio();
                onCreateDiveIn(effectivePartKey);
              }}
              className="inline-flex min-h-[44px] items-center justify-center gap-1 rounded-lg border border-fg-forest bg-fg-ochre/45 px-3 py-1.5 font-body text-[11px] font-bold text-fg-forest transition hover:bg-fg-ochre/70 disabled:opacity-45 lg:min-h-0 lg:px-2.5 lg:py-1"
            >
              {!partExplainerEnabled
                ? "✨ Create dive-in (Soon)"
                : diveLoading
                  ? "Creating…"
                  : diveChoice.label}
            </button>
          )}

        {!isAreaMode && (
          <button
            type="button"
            data-testid="info-listen-btn"
            aria-pressed={isPlayingAudio}
            onClick={() => void handleListenClick()}
            className={`inline-flex min-h-[44px] items-center gap-1 rounded-lg border px-3 py-1.5 text-[11px] font-semibold transition lg:min-h-0 lg:px-2 lg:py-1 ${
              isPlayingAudio
                ? "border-fg-forest bg-[#e6f0e5] text-fg-forest"
                : "border-[#9ba698] bg-fg-paper text-fg-forest hover:border-fg-forest hover:bg-fg-ochre/25"
            }`}
          >
            {isPlayingAudio && (
              <span
                data-testid="speaking-dot"
                className="h-1.5 w-1.5 rounded-full bg-fg-forest animate-ping"
              />
            )}
            <span>
              🔊 {isLoadingAudio ? "Loading…" : isPlayingAudio ? "Stop" : "Listen"}
            </span>
          </button>
        )}

        <button
          type="button"
          data-testid="info-read-btn"
          aria-pressed={isReadingExpanded}
          onClick={() => setIsReadingExpanded((prev) => !prev)}
          className={`inline-flex min-h-[44px] items-center gap-1 rounded-lg border px-3 py-1.5 text-[11px] font-semibold transition lg:min-h-0 lg:px-2 lg:py-1 ${
            isReadingExpanded
              ? "border-fg-forest bg-[#e6f0e5] text-fg-forest"
              : "border-[#9ba698] bg-fg-paper text-fg-muted hover:border-fg-forest hover:text-fg-forest"
          }`}
        >
          <span>Aa Read</span>
        </button>
      </div>

      {/* Voice agent greeting margin note */}
      {greetingText && (
        <div
          data-testid="part-greeting"
          className="mt-2 flex items-start justify-between gap-2 rounded-r-lg border-l-2 border-fg-ochre bg-fg-ochre/20 px-2.5 py-1.5 text-[11px] leading-snug text-fg-ink"
        >
          <span className="font-medium text-fg-ink">“{greetingText}”</span>
          {(muted || greetingTextOnly) && !isGreetingSpeaking && (
            <span className="flex-none font-label text-[9px] uppercase tracking-wider text-fg-muted">
              text
            </span>
          )}
        </div>
      )}

      {/* Auto-expanded read description (toggled by Aa Read) */}
      {isReadingExpanded && (
        <div
          data-testid="info-deeper-text"
          className="mt-2 text-xs leading-relaxed text-fg-ink"
        >
          <p className="text-fg-ink">{primaryDescription}</p>
          {deeperText && (
            <p className="mt-1.5 border-t border-fg-line/60 pt-1.5 text-[11px] leading-relaxed text-fg-muted">
              {deeperText}
            </p>
          )}
        </div>
      )}

      {/* Live spoken transcript / thinking status */}
      {(isAsking || liveTranscript) && (
        <div
          data-testid="live-transcript"
          aria-live="polite"
          className="mt-2 rounded-lg border border-fg-line/80 bg-fg-paper px-2.5 py-1.5 text-[11px]"
        >
          {isAsking ? (
            <span className="font-semibold text-fg-forest">Thinking…</span>
          ) : (
            <span className="font-medium text-fg-ink">“{liveTranscript}”</span>
          )}
        </div>
      )}

      {/* Muted / no-mic compact typing field inside the card */}
      {showTypingField && onSubmitTypedQuestion && (
        <form
          data-testid="card-question-form"
          onSubmit={handleQuestionSubmit}
          className="mt-2 flex items-center gap-1.5 border-t border-fg-line/60 pt-2"
        >
          <input
            type="text"
            value={typedText}
            disabled={isAsking}
            onChange={(ev) => setTypedText(ev.target.value)}
            placeholder={
              isAreaMode ? "Ask about this area…" : `Ask about ${title}…`
            }
            aria-label="Question for the voice tutor"
            className="min-h-[44px] min-w-0 flex-1 rounded-lg border border-fg-line bg-fg-paper px-2.5 py-1 text-base text-fg-ink placeholder:text-fg-muted focus:border-fg-forest focus:outline-none sm:text-xs lg:min-h-0"
          />
          <button
            type="submit"
            disabled={isAsking || !typedText.trim()}
            className="min-h-[44px] rounded-lg border border-fg-forest bg-fg-forest px-3 py-1 font-body text-[11px] font-bold text-fg-sheet shadow-[0_1px_0_#183a2c] transition hover:bg-[#1c4434] disabled:opacity-45 lg:min-h-0 lg:px-2.5"
          >
            Ask
          </button>
        </form>
      )}

      {audioError && (
        <p role="alert" className="mt-2 text-[11px] font-medium text-fg-russet">
          {audioError}
        </p>
      )}

      {/* Researched Tavily sources ("Learn more") */}
      {safeSources.length > 0 && (
        <div
          data-testid="info-sources"
          className="mt-2 border-t border-fg-line/70 pt-2"
        >
          <span className="block font-label text-[9px] font-bold uppercase tracking-wider text-fg-muted">
            Learn more
          </span>
          <ul className="mt-1 space-y-1">
            {safeSources.slice(0, 3).map((src) => {
              const domain = parseSourceDomain(src.safeUrl || src.url);
              const cleanedTitle = (src.title || "").trim();
              const linkTitle =
                cleanedTitle && !INVALID_LITERAL_RE.test(cleanedTitle)
                  ? cleanedTitle
                  : domain || "Source";
              return (
                <li key={src.safeUrl}>
                  <a
                    href={src.safeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex min-h-[44px] items-center justify-between gap-2 rounded-lg border border-[#c6c9b8] bg-fg-paper px-2.5 py-1.5 text-[11px] font-semibold text-fg-forest transition hover:border-fg-forest hover:bg-fg-ochre/20 lg:min-h-0 lg:px-2 lg:py-1"
                  >
                    <span className="truncate">{linkTitle}</span>
                    {domain && (
                      <span
                        data-testid="info-source-domain"
                        className="flex-none font-label text-[9px] text-fg-muted"
                      >
                        {domain} ↗
                      </span>
                    )}
                  </a>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );

  if (isPhoneSheet && typeof document !== "undefined") {
    const portalRoot =
      document.getElementById("lesson-overlays") ?? document.body;
    return createPortal(cardNode, portalRoot);
  }

  return cardNode;
}
