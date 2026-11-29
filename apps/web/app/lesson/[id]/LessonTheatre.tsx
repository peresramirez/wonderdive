"use client";

import Link from "next/link";
import { useState } from "react";
import { Hud } from "@/components/hud/Hud";
import { WORDMARK_LETTERS } from "@/components/landing/generated-assets";
import { LeaderboardPanel } from "@/components/leaderboard/LeaderboardPanel";
import { Player } from "@/components/player/Player";
import { QuizLayer } from "@/components/quiz/QuizLayer";
import { VoiceLayer } from "@/components/voice/VoiceLayer";
import { useFlags } from "@/lib/flags";
import "../lesson-brand.css";

export interface LessonTheatreProps {
  lessonId: string;
  playerBadge?: string | null;
  defaultLeaderboardOpen?: boolean;
}

export function LessonTheatre({
  lessonId,
  playerBadge = null,
  defaultLeaderboardOpen = true,
}: LessonTheatreProps) {
  const { flags } = useFlags();
  const [leaderboardOpen, setLeaderboardOpen] = useState(defaultLeaderboardOpen);

  return (
    <main className="lesson-field-guide mx-auto flex min-h-screen w-full max-w-[1400px] flex-col gap-4 px-4 py-4 sm:px-6 sm:py-6">
      {/* Top Field Guide bar */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-fg-line pb-3">
        <div className="flex items-center gap-3">
          <Link
            href="/"
            aria-label="Wonderdive home"
            className="inline-flex items-center gap-2 text-fg-ink no-underline transition-opacity hover:opacity-85"
          >
            <svg
              viewBox="0 0 149 32"
              width={132}
              height={28}
              aria-hidden="true"
              focusable="false"
              className="block h-[28px] w-[132px] overflow-visible"
            >
              {WORDMARK_LETTERS.map((item, i) => (
                <g
                  key={`${item.letter}-${i}`}
                  transform={`translate(${item.tx.toFixed(2)} 0)`}
                  data-letter={item.letter}
                >
                  <path fill="currentColor" d={item.glyphPath} />
                </g>
              ))}
            </svg>
          </Link>
          {playerBadge && (
            <span className="inline-flex items-center rounded-md border border-[#9fb9a9] bg-[#e6f0e5] px-2.5 py-0.5 font-label text-xs font-semibold text-fg-forest">
              Playing as {playerBadge}
            </span>
          )}
        </div>

        {flags.FLAG_LEADERBOARD && (
          <button
            type="button"
            data-testid="toggle-leaderboard"
            aria-expanded={leaderboardOpen}
            onClick={() => setLeaderboardOpen((prev) => !prev)}
            className="btn-console px-3.5 py-1.5 text-xs"
          >
            🏆 {leaderboardOpen ? "Hide Leaderboard" : "Show Leaderboard"}
          </button>
        )}
      </header>

      {/* HUD strip */}
      {flags.FLAG_GAME_HUD && <Hud lessonId={lessonId} />}

      {/* Main stage plate + collapsible right-hand LeaderboardPanel */}
      <div
        className={`grid items-start gap-4 ${
          flags.FLAG_LEADERBOARD && leaderboardOpen
            ? "lg:grid-cols-[minmax(0,1fr)_320px]"
            : "grid-cols-1"
        }`}
      >
        <div className="fg-tape-card flex flex-col gap-3 rounded-xl border border-fg-line bg-fg-sheet p-3 shadow-[4px_6px_0_rgba(36,86,66,0.08)]">
          <Player lessonId={lessonId} />
          {flags.FLAG_VOICE_AGENT && (
            <div id="lesson-overlays">
              <VoiceLayer lessonId={lessonId} />
            </div>
          )}
          {flags.FLAG_QUIZ && <QuizLayer lessonId={lessonId} />}
        </div>

        {flags.FLAG_LEADERBOARD && leaderboardOpen && (
          <LeaderboardPanel lessonId={lessonId} />
        )}
      </div>
    </main>
  );
}
