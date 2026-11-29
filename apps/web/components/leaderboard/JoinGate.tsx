"use client";

import { useState, type FormEvent } from "react";
import { joinSharedLesson } from "@/lib/api";
import { ensureSession } from "@/lib/auth";
import { usePlayerStore } from "@/lib/player-store";
import { useSessionStore } from "@/lib/session-store";
import type { PlayJoinResponse } from "@/lib/types";
import {
  MAX_DISPLAY_NAME_LENGTH,
  cleanJoinInput,
  sanitizeLeaderboardName,
  sanitizeSlugText,
  validateJoinDisplayName,
} from "./sanitize";
import { setJoinedSession } from "./session";

export interface JoinGateProps {
  slug?: string;
  onJoined?: (session: PlayJoinResponse) => void;
  className?: string;
}

export function JoinGate({
  slug = "heart-demo",
  onJoined,
  className = "",
}: JoinGateProps) {
  const [displayName, setDisplayName] = useState("");
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const safeSlug = sanitizeSlugText(slug);
  const cleanedLength = Array.from(cleanJoinInput(displayName)).length;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (joining) return;

    const validation = validateJoinDisplayName(displayName);
    if (!validation.ok) {
      setError(validation.error);
      return;
    }

    setError(null);
    setJoining(true);
    try {
      await ensureSession();
      const rawSession = await joinSharedLesson(safeSlug, {
        display_name: validation.value,
      });

      const safeDisplayName =
        cleanJoinInput(rawSession.player.display_name) ||
        sanitizeLeaderboardName(rawSession.player.display_name);

      const safeSession: PlayJoinResponse = {
        ...rawSession,
        player: {
          ...rawSession.player,
          display_name: safeDisplayName,
        },
      };

      setJoinedSession({
        lessonId: safeSession.lesson_id,
        slug: safeSlug,
        player: safeSession.player,
      });

      useSessionStore.getState().setAudioUnlocked(false);
      const store = usePlayerStore.getState();
      store.reset(safeSession.lesson_id);
      store.setPointsAndStreak(
        safeSession.player.points ?? 0,
        safeSession.player.streak ?? 0
      );

      onJoined?.(safeSession);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not join this lesson."
      );
    } finally {
      setJoining(false);
    }
  }

  return (
    <section
      data-stub="JoinGate"
      aria-label="Join shared lesson"
      className={`field-guide mx-auto flex min-h-[75vh] w-full max-w-lg flex-col justify-center px-2 py-10 sm:px-4 ${className}`}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        noValidate
        className="fg-plate flex flex-col gap-5 border-fg-muted/55 p-6 sm:p-8"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="rounded-fg-control border border-fg-forest/35 bg-fg-ochre px-3 py-1 font-label text-xs font-semibold uppercase tracking-[0.07em] text-fg-forest">
            Multiplayer Challenge
          </span>
          <span className="inline-flex items-center gap-1.5 font-label text-xs font-semibold uppercase tracking-[0.07em] text-fg-forest">
            <span className="h-2 w-2 rounded-full bg-fg-forest" />
            Live Match
          </span>
        </div>

        <div className="space-y-2">
          <h1 className="font-heading text-3xl font-medium tracking-[-0.04em] text-fg-forest sm:text-4xl">
            Your name?
          </h1>
          <p className="text-sm leading-relaxed text-fg-muted sm:text-base">
            No sign-up needed. Pick a nickname to play{" "}
            <strong className="inline-block whitespace-nowrap rounded bg-fg-ochre/55 px-1.5 py-0.5 font-label text-xs font-semibold text-fg-forest">
              {safeSlug}
            </strong>{" "}
            and climb the live leaderboard.
          </p>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="join-display-name"
              className="font-label text-xs font-semibold uppercase tracking-[0.06em] text-fg-muted"
            >
              Your name · Your nickname (max {MAX_DISPLAY_NAME_LENGTH} chars)
            </label>
            <span
              aria-live="polite"
              className="font-label text-xs tabular-nums text-fg-muted"
            >
              {cleanedLength}/{MAX_DISPLAY_NAME_LENGTH}
            </span>
          </div>
          <input
            id="join-display-name"
            name="display_name"
            type="text"
            maxLength={MAX_DISPLAY_NAME_LENGTH}
            autoComplete="off"
            autoFocus
            spellCheck={false}
            value={displayName}
            onChange={(e) => {
              setDisplayName(e.target.value.slice(0, MAX_DISPLAY_NAME_LENGTH));
              if (error) setError(null);
            }}
            placeholder="e.g. CaptainATP"
            aria-invalid={error ? "true" : "false"}
            aria-describedby={error ? "join-display-name-error" : undefined}
            className="min-h-fg-target w-full rounded-fg-control border border-fg-muted bg-white px-4 py-3 text-base font-semibold text-fg-ink placeholder:text-fg-muted focus:border-fg-forest"
          />
          {error && (
            <p
              id="join-display-name-error"
              role="alert"
              className="text-xs font-semibold text-fg-russet"
            >
              {error}
            </p>
          )}
        </div>

        <button
          type="submit"
          disabled={joining}
          className="fg-btn-primary w-full"
        >
          {joining ? "Joining Stage…" : "Enter Match →"}
        </button>

        <p className="text-center font-label text-xs text-fg-muted">
          Entering opens the lesson: watch the plates draw themselves and climb the live leaderboard.
        </p>
      </form>
    </section>
  );
}

export default JoinGate;
