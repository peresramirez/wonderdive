"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useCountUp } from "@/components/hud/useCountUp";
import { WORDMARK_LETTERS } from "@/components/landing/generated-assets";
import { LeaderboardPanel } from "@/components/leaderboard/LeaderboardPanel";
import { sanitizeLeaderboardName } from "@/components/leaderboard/sanitize";
import { getJoinedSession } from "@/components/leaderboard/session";
import { shareLesson } from "@/lib/api";
import { useFlags } from "@/lib/flags";
import { usePlayerStore } from "@/lib/player-store";
import { useSessionStore } from "@/lib/session-store";
import type { PlayerInfo } from "@/lib/types";

export interface TopBarProps {
  lessonId: string;
  mode?: "creator" | "player";
  player?: PlayerInfo | null;
  playerBadge?: string | null;
}

/**
 * Minimalist top bar (v2):
 * Keeps ONLY logo (+ "Playing as <name>" in player mode), level/scale, XP/streak,
 * tour (ⓘ), and overflow menu (⋯: Leaderboard + Share link).
 * Playback, sound, mic, speed, and Talk to AI controls live in the right Controls panel.
 */
export function TopBar({
  lessonId,
  mode = "creator",
  player = null,
  playerBadge = null,
}: TopBarProps) {
  const { flags } = useFlags();

  const sceneIndex = usePlayerStore((s) => s.sceneIndex);
  const totalScenes = usePlayerStore((s) => s.totalScenes);
  const scaleLabel = usePlayerStore((s) => s.scaleLabel);
  const points = usePlayerStore((s) => s.points);
  const streak = usePlayerStore((s) => s.streak);
  const events = usePlayerStore((s) => s.events);

  const openTour = useSessionStore((s) => s.openTour);

  const displayedPoints = useCountUp(points, 320);

  const rawBadge = player?.display_name ?? playerBadge;
  const resolvedBadge =
    rawBadge && rawBadge.trim() ? sanitizeLeaderboardName(rawBadge) : null;

  const [recentDelta, setRecentDelta] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [leaderboardModalOpen, setLeaderboardModalOpen] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [shareCopied, setShareCopied] = useState(false);
  const [sharePath, setSharePath] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);

  const menuRef = useRef<HTMLDivElement | null>(null);

  // Flash +XP delta badge on points gain
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = events.on("points", ({ delta }) => {
      if (delta > 0) {
        setRecentDelta(delta);
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => setRecentDelta(null), 1800);
      }
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [events]);

  // Close overflow menu or leaderboard modal on Escape
  useEffect(() => {
    if (!menuOpen && !leaderboardModalOpen) return;
    function onPointerDown(e: MouseEvent) {
      if (menuOpen && menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setMenuOpen(false);
        setLeaderboardModalOpen(false);
      }
    }
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen, leaderboardModalOpen]);

  const clampedTotal = Math.max(1, totalScenes);
  const clampedLevel = Math.min(clampedTotal, Math.max(1, sceneIndex + 1));

  async function handleShareClick() {
    if (sharing) return;
    setSharing(true);
    setShareError(null);
    try {
      const origin =
        typeof window !== "undefined" && window.location?.origin
          ? window.location.origin
          : "http://localhost:3000";
      const joinedSlug =
        mode === "player" ? getJoinedSession(lessonId)?.slug ?? null : null;

      let path: string;
      let fullUrl: string;
      if (joinedSlug) {
        path = `/play/${encodeURIComponent(joinedSlug)}`;
        fullUrl = `${origin}${path}`;
      } else {
        const res = await shareLesson(lessonId, { visibility: "unlisted" });
        path = `/play/${encodeURIComponent(res.slug)}`;
        fullUrl =
          res.url &&
          (res.url.startsWith("http://") || res.url.startsWith("https://"))
            ? res.url
            : `${origin}${path}`;
      }
      setSharePath(path);
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(fullUrl);
          setShareCopied(true);
          setTimeout(() => setShareCopied(false), 2400);
        } catch {
          setShareCopied(false);
        }
      }
    } catch (err) {
      setShareError(
        err instanceof Error ? err.message : "Could not create share link."
      );
    } finally {
      setSharing(false);
    }
  }

  return (
    <header
      data-testid="lesson-topbar"
      className="relative z-30 flex min-h-12 w-full shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-fg-line bg-fg-paper/95 px-2.5 py-1 backdrop-blur-sm sm:gap-2 sm:px-4 lg:h-12 lg:flex-nowrap lg:py-0"
    >
      {/* Left: Field Guide Wonderdive wordmark (matches Landing & Dashboard nav) */}
      <div className="flex min-w-0 items-center gap-2">
        <Link
          href="/"
          aria-label="Wonderdive home"
          title="Back to Wonderdive"
          className="inline-flex min-h-[44px] items-center gap-2 rounded-md py-1 text-fg-ink no-underline transition-opacity hover:opacity-85 lg:min-h-0"
        >
          <svg
            viewBox="0 0 149 32"
            width={126}
            height={27}
            aria-hidden="true"
            focusable="false"
            className="block h-[19px] w-[88px] shrink-0 overflow-visible sm:h-[28px] sm:w-[130px]"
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

        {resolvedBadge && (
          <span
            data-testid="topbar-player-badge"
            title={`Playing as ${resolvedBadge}`}
            className="inline-flex max-w-[92px] items-center truncate rounded-md border border-[#9fb9a9] bg-[#e6f0e5] px-2 py-0.5 font-label text-[11px] font-semibold text-fg-forest sm:max-w-[220px] sm:px-2.5 sm:text-xs"
          >
            <span className="max-[420px]:sr-only">Playing as </span>
            {resolvedBadge}
          </span>
        )}
      </div>

      {/* Right: Level/Scale, XP/Streak paper tags, Tour (i), Share Menu (⋯) */}
      <div className="flex shrink-0 items-center gap-1 sm:gap-2">
        <div
          data-testid="topbar-level-scale"
          className="inline-flex h-8 items-center gap-1 rounded-lg border border-[#c6c9b8] bg-fg-sheet px-1.5 font-label text-[11px] tabular-nums text-fg-ink shadow-[0_1px_0_rgba(35,54,45,0.06)] sm:gap-1.5 sm:px-2.5 sm:text-xs"
        >
          <span data-testid="topbar-level" className="text-fg-muted">
            L<strong className="font-bold text-fg-ink">{clampedLevel}</strong>/{clampedTotal}
          </span>
          <span
            aria-hidden="true"
            className={`text-fg-line ${resolvedBadge ? "hidden sm:inline" : ""}`}
          >
            ·
          </span>
          <span
            data-testid="topbar-scale"
            className={`font-heading text-[11px] font-bold text-fg-forest sm:text-sm ${
              resolvedBadge ? "hidden sm:inline" : ""
            }`}
          >
            {scaleLabel}
          </span>
        </div>

        <div
          data-tour="xp"
          className="inline-flex h-8 items-center gap-1 rounded-lg border border-[#c6c9b8] bg-fg-sheet px-1.5 font-label text-[11px] tabular-nums text-fg-ink shadow-[0_1px_0_rgba(35,54,45,0.06)] sm:gap-2 sm:px-2.5 sm:text-xs"
        >
          <span
            data-testid="topbar-points"
            data-points={points}
            className="inline-flex items-center gap-1 text-fg-ink"
          >
            <span aria-hidden="true" className="text-[#c59023]">
              ★
            </span>
            <strong className="font-bold text-fg-ink">{displayedPoints}</strong>
            <span className="hidden text-fg-muted sm:inline">XP</span>
          </span>

          {recentDelta !== null && recentDelta > 0 && (
            <span
              data-testid="topbar-points-delta"
              className="rounded-md border border-fg-forest/25 bg-fg-ochre px-1.5 py-0.5 text-[10px] font-bold text-fg-forest"
            >
              +{recentDelta}
            </span>
          )}

          <span aria-hidden="true" className="text-fg-line">
            ·
          </span>

          <span
            data-testid="topbar-streak"
            data-streak={streak}
            className={`inline-flex items-center gap-0.5 font-bold ${
              streak > 0 ? "text-fg-russet" : "text-fg-muted"
            }`}
            title={`${streak} checkpoint streak`}
          >
            <span aria-hidden="true">🔥</span>
            <span>{streak}</span>
          </span>
        </div>

        {/* ⓘ Tour replay */}
        <button
          type="button"
          data-testid="topbar-tour"
          onClick={() => openTour(0)}
          aria-label="Replay 4-step tour"
          title="Replay quick tour"
          className="inline-flex h-11 w-11 items-center justify-center rounded-lg border border-[#8c9a8b] bg-fg-sheet font-heading text-xs font-bold text-fg-forest transition hover:border-fg-forest hover:bg-fg-ochre/25 lg:h-8 lg:w-8"
        >
          i
        </button>

        {/* Overflow menu (Leaderboard + Share link) */}
        {(flags.FLAG_SHARE || flags.FLAG_LEADERBOARD) && (
          <div ref={menuRef} className="relative">
            <button
              type="button"
              data-testid="topbar-menu"
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              aria-label="More options and share"
              title="More options"
              onClick={() => setMenuOpen((prev) => !prev)}
              className="inline-flex h-11 w-11 items-center justify-center rounded-lg border border-[#8c9a8b] bg-fg-sheet text-sm font-bold text-fg-forest transition hover:border-fg-forest hover:bg-fg-ochre/25 lg:h-8 lg:w-8"
            >
              ⋯
            </button>

            {menuOpen && (
              <div
                role="menu"
                data-testid="topbar-share-menu"
                className="absolute right-0 top-12 z-50 w-60 max-w-[calc(100vw-1.5rem)] rounded-xl border border-fg-line bg-fg-sheet p-2.5 text-xs text-fg-ink shadow-[3px_5px_0_rgba(36,86,66,0.10),0_12px_24px_-12px_rgba(35,54,45,0.2)] lg:top-10"
              >
                {flags.FLAG_LEADERBOARD && (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="topbar-leaderboard-action"
                    onClick={() => {
                      setMenuOpen(false);
                      setLeaderboardModalOpen(true);
                    }}
                    className="flex min-h-[44px] w-full items-center justify-between rounded-lg px-2.5 py-2 text-left font-semibold text-fg-ink transition hover:bg-fg-ochre/25 hover:text-fg-forest lg:min-h-0"
                  >
                    <span>🏆 Leaderboard</span>
                  </button>
                )}

                {flags.FLAG_SHARE && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="topbar-share-action"
                      disabled={sharing}
                      onClick={() => void handleShareClick()}
                      className="flex min-h-[44px] w-full items-center justify-between rounded-lg px-2.5 py-2 text-left font-semibold text-fg-ink transition hover:bg-fg-ochre/25 hover:text-fg-forest disabled:opacity-50 lg:min-h-0"
                    >
                      <span>
                        {sharing
                          ? "Creating link…"
                          : shareCopied
                            ? "✓ Share link copied"
                            : "🔗 Share lesson link"}
                      </span>
                    </button>
                    {sharePath && (
                      <p
                        data-testid="topbar-share-path"
                        className="mt-1.5 truncate rounded-lg border border-[#c6c9b8] bg-fg-paper px-2.5 py-1.5 font-label text-[11px] font-semibold text-fg-forest"
                      >
                        {sharePath}
                      </p>
                    )}
                    {shareError && (
                      <p
                        role="alert"
                        className="mt-1.5 px-2 text-[11px] font-medium text-fg-russet"
                      >
                        {shareError}
                      </p>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {leaderboardModalOpen && flags.FLAG_LEADERBOARD && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Lesson leaderboard"
          data-testid="topbar-leaderboard-modal"
          data-player-ui="true"
          onClick={() => setLeaderboardModalOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-fg-ink/35 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="fg-tape-card relative w-full max-w-md rounded-xl border border-fg-line bg-fg-sheet p-4 shadow-[4px_6px_0_rgba(36,86,66,0.12)]"
          >
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <span className="font-label text-[11px] font-semibold uppercase tracking-wider text-fg-muted">
                Live Standings
              </span>
              <button
                type="button"
                data-testid="topbar-leaderboard-close"
                aria-label="Close leaderboard"
                onClick={() => setLeaderboardModalOpen(false)}
                className="inline-flex h-11 w-11 items-center justify-center rounded-md border border-[#8c9a8b] bg-fg-paper text-xs font-bold text-fg-forest transition hover:border-fg-forest hover:bg-fg-ochre/25 lg:h-7 lg:w-7"
              >
                ✕
              </button>
            </div>
            <LeaderboardPanel
              lessonId={lessonId}
              currentPlayer={player}
              maxVisible={5}
              className="border-[#c6c9b8] bg-[#faf7eb] p-3 shadow-none"
            />
          </div>
        </div>
      )}
    </header>
  );
}

export default TopBar;
