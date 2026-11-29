"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { JoinGate } from "@/components/leaderboard/JoinGate";
import { sanitizeLeaderboardName } from "@/components/leaderboard/sanitize";
import { PlayerConfigProvider } from "@/components/player";
import { LessonShell } from "@/components/shell/LessonShell";
import { VoiceLayer } from "@/components/voice/VoiceLayer";
import { useSessionStore } from "@/lib/session-store";
import type { PlayJoinResponse } from "@/lib/types";
import "@/app/lesson/lesson-brand.css";

export interface PlaySharedLessonProps {
  slug: string;
}

export function PlaySharedLesson({ slug }: PlaySharedLessonProps) {
  const [session, setSession] = useState<PlayJoinResponse | null>(null);

  const handleJoined = useCallback((joined: PlayJoinResponse) => {
    useSessionStore.getState().setAudioUnlocked(false);
    useSessionStore.getState().hydrateTourDone();
    setSession(joined);
  }, []);

  useEffect(() => {
    if (!session) {
      if (useSessionStore.getState().tourOpen) {
        useSessionStore.setState({ tourOpen: false, tourStep: 0 });
      }
      return;
    }
    useSessionStore.getState().hydrateTourDone();
  }, [session]);

  if (!session) {
    return (
      <main
        data-theme-scope="field-guide"
        className="field-guide min-h-dvh overflow-x-hidden bg-fg-paper text-fg-ink"
      >
        <div className="mx-auto flex min-h-dvh w-full max-w-fg-page flex-col px-4 pb-[max(1.25rem,env(safe-area-inset-bottom,0px))] pt-4 sm:px-6 sm:py-8">
          <header className="flex flex-wrap items-center justify-between gap-3 border-b border-fg-line pb-3.5 sm:pb-4">
            <Link
              href="/"
              className="inline-flex min-h-[44px] items-center gap-2 text-fg-forest no-underline"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src="/brand/leaf.svg"
                alt=""
                width={28}
                height={28}
                className="h-7 w-7 shrink-0"
              />
              <span className="font-heading text-2xl font-semibold tracking-[-0.05em] text-fg-forest">
                Wonderdive
              </span>
            </Link>

            <span className="font-label text-xs font-semibold uppercase tracking-[0.07em] text-fg-muted">
              Field Guide · Shared Lesson
            </span>
          </header>

          <div className="flex flex-1 flex-col justify-center [&_strong]:max-w-full [&_strong]:truncate [&_strong]:align-bottom">
            <JoinGate slug={slug} onJoined={handleJoined} />
          </div>
        </div>
      </main>
    );
  }

  const safeBadge = sanitizeLeaderboardName(session.player.display_name);

  return (
    <div
      data-theme-scope="theatre"
      className="theatre min-h-dvh selection:bg-hud-gold selection:text-ink-paper"
    >
      <PlayerConfigProvider showInfoCard={false}>
        <div className="lesson-field-guide">
          <LessonShell
            lessonId={session.lesson_id}
            mode="player"
            player={session.player}
            playerBadge={safeBadge}
          />
          <div id="lesson-overlays">
            <VoiceLayer lessonId={session.lesson_id} />
          </div>
        </div>
      </PlayerConfigProvider>
    </div>
  );
}

export default PlaySharedLesson;
