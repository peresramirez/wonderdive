"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getLeaderboard, shareLesson } from "@/lib/api";
import { isFixtureMode } from "@/lib/env";
import { useFlags } from "@/lib/flags";
import { usePlayerStore } from "@/lib/player-store";
import { subscribe } from "@/lib/realtime";
import type { LeaderboardEntry, PlayerInfo } from "@/lib/types";
import { sanitizeLeaderboardName, sanitizeSlugText } from "./sanitize";
import {
  getJoinedSession,
  subscribeJoinedSession,
  type JoinedLessonSession,
} from "./session";

const FIXTURE_STORAGE_KEY = "wonderdive:fixture:leaderboard";

export interface LeaderboardPanelProps {
  lessonId?: string;
  shareSlug?: string | null;
  currentPlayer?: PlayerInfo | null;
  maxVisible?: number;
  collapsible?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

interface MeIdentity {
  userId?: string | null;
  name?: string | null;
}

function matchesIdentity(
  entry: { user_id?: string | null; name: string; is_me?: boolean },
  me: MeIdentity | null
): boolean {
  if (!me) return Boolean(entry.is_me);
  if (me.userId && entry.user_id) {
    return entry.user_id === me.userId;
  }
  if (me.name) {
    return (
      sanitizeLeaderboardName(entry.name).toLowerCase() ===
      sanitizeLeaderboardName(me.name).toLowerCase()
    );
  }
  return Boolean(entry.is_me);
}

function normalizeEntries(
  entries: LeaderboardEntry[],
  me: MeIdentity | null,
  resortByScore: boolean
): LeaderboardEntry[] {
  const cleaned = entries.map((entry) => {
    const safeName = sanitizeLeaderboardName(entry.name);
    const isMe = matchesIdentity({ ...entry, name: safeName }, me);
    return {
      rank: Math.max(1, entry.rank || 1),
      user_id: entry.user_id ?? null,
      name: safeName,
      points: Math.max(0, Number.isFinite(entry.points) ? entry.points : 0),
      streak: Math.max(0, Number.isFinite(entry.streak) ? entry.streak : 0),
      is_me: isMe,
    };
  });

  if (resortByScore) {
    cleaned.sort(
      (a, b) =>
        b.points - a.points ||
        b.streak - a.streak ||
        a.rank - b.rank ||
        a.name.localeCompare(b.name)
    );
    return cleaned.map((item, idx) => ({
      ...item,
      rank: idx + 1,
    }));
  }

  return cleaned;
}

function mergeFixtureAndIncoming(
  freshPlayers: LeaderboardEntry[],
  incomingPlayers: LeaderboardEntry[],
  me: MeIdentity | null
): LeaderboardEntry[] {
  const byKey = new Map<string, LeaderboardEntry>();

  for (const p of freshPlayers) {
    const safeName = sanitizeLeaderboardName(p.name);
    const key = p.user_id ? `id:${p.user_id}` : `name:${safeName.toLowerCase()}`;
    byKey.set(key, {
      ...p,
      name: safeName,
      is_me: matchesIdentity({ ...p, name: safeName }, me),
    });
  }

  for (const inc of incomingPlayers) {
    const safeName = sanitizeLeaderboardName(inc.name);
    // Ignore another window's default unjoined "You" placeholder unless this window IS "You"
    if (
      safeName === "You" &&
      me?.name &&
      sanitizeLeaderboardName(me.name) !== "You" &&
      inc.points === 0
    ) {
      continue;
    }

    const byNameKey = `name:${safeName.toLowerCase()}`;
    const key =
      inc.user_id && byKey.has(`id:${inc.user_id}`)
        ? `id:${inc.user_id}`
        : byKey.has(byNameKey)
          ? byNameKey
          : inc.user_id
            ? `id:${inc.user_id}`
            : byNameKey;

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        ...inc,
        name: safeName,
        is_me: matchesIdentity({ ...inc, name: safeName }, me),
      });
    } else if (inc.points > existing.points) {
      byKey.set(key, {
        ...existing,
        points: inc.points,
        streak: inc.streak,
        is_me: matchesIdentity({ ...existing, name: safeName }, me),
      });
    }
  }

  return normalizeEntries([...byKey.values()], me, true);
}

function resolveShareLinks(res: { slug: string; url: string }): {
  sharePath: string;
  copyUrl: string;
} {
  const cleanedSlug = sanitizeSlugText(res.slug);
  const safePathSegment = encodeURIComponent(cleanedSlug);
  const sharePath = `/play/${safePathSegment}`;
  const origin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "http://localhost:3000";

  if (
    res.url &&
    (res.url.startsWith("http://") || res.url.startsWith("https://"))
  ) {
    return { sharePath, copyUrl: res.url };
  }
  if (res.url && res.url.startsWith("/play/")) {
    return { sharePath: res.url, copyUrl: `${origin}${res.url}` };
  }
  return { sharePath, copyUrl: `${origin}${sharePath}` };
}

export function LeaderboardPanel({
  lessonId = "heart",
  shareSlug = null,
  currentPlayer = null,
  maxVisible,
  collapsible = false,
  defaultOpen = true,
  onOpenChange,
  className = "",
}: LeaderboardPanelProps) {
  const { flags } = useFlags();
  const [open, setOpen] = useState(defaultOpen);
  const [joinedSession, setJoinedSessionState] =
    useState<JoinedLessonSession | null>(() => getJoinedSession(lessonId));
  const [players, setPlayers] = useState<LeaderboardEntry[]>([]);
  const [pinnedMe, setPinnedMe] = useState<LeaderboardEntry | null>(null);
  const [loading, setLoading] = useState(true);

  const [sharing, setSharing] = useState(false);
  const [sharePath, setSharePath] = useState<string | null>(null);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);

  const apiMeRef = useRef<MeIdentity | null>(null);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setJoinedSessionState(getJoinedSession(lessonId));
    return subscribeJoinedSession(() => {
      setJoinedSessionState(getJoinedSession(lessonId));
    });
  }, [lessonId]);

  const effectivePlayer = currentPlayer ?? joinedSession?.player ?? null;
  const effectiveSlug = shareSlug ?? joinedSession?.slug ?? null;

  const resolveMeIdentity = useCallback(
    (fallbackMe?: LeaderboardEntry | null): MeIdentity | null => {
      if (effectivePlayer) {
        return {
          userId: effectivePlayer.user_id,
          name: sanitizeLeaderboardName(effectivePlayer.display_name),
        };
      }
      if (fallbackMe) {
        const next: MeIdentity = {
          userId: fallbackMe.user_id ?? null,
          name: sanitizeLeaderboardName(fallbackMe.name),
        };
        apiMeRef.current = next;
        return next;
      }
      return apiMeRef.current;
    },
    [effectivePlayer]
  );

  const applyApiLeaderboard = useCallback(
    (
      resPlayers: LeaderboardEntry[],
      resMe?: LeaderboardEntry | null
    ): LeaderboardEntry[] => {
      const detectedMe =
        resMe ?? resPlayers.find((entry) => entry.is_me) ?? null;
      const meIdentity = resolveMeIdentity(detectedMe);
      const normalized = normalizeEntries(
        resPlayers,
        meIdentity,
        isFixtureMode()
      );
      setPlayers(normalized);

      if (resMe && !normalized.some((p) => p.is_me)) {
        setPinnedMe({
          rank: Math.max(1, resMe.rank || normalized.length + 1),
          user_id: resMe.user_id ?? null,
          name: sanitizeLeaderboardName(resMe.name),
          points: Math.max(0, resMe.points),
          streak: Math.max(0, resMe.streak),
          is_me: true,
        });
      } else {
        setPinnedMe(null);
      }

      setLoading(false);
      return normalized;
    },
    [resolveMeIdentity]
  );

  useEffect(() => {
    let active = true;

    const refresh = async (): Promise<LeaderboardEntry[] | null> => {
      try {
        const res = await getLeaderboard(lessonId);
        if (!active) return null;
        return applyApiLeaderboard(res.players, res.me);
      } catch {
        if (active) setLoading(false);
        return null;
      }
    };

    void refresh();

    const unsubscribeRealtime = subscribe(lessonId, (event) => {
      if (!active) return;
      if (event.type !== "leaderboard.updated") return;
      if (event.lesson_id && event.lesson_id !== lessonId) return;

      const isCannedFixtureReplay =
        isFixtureMode() &&
        "at_ms" in event &&
        typeof event.at_ms === "number";

      if (isCannedFixtureReplay) {
        void refresh();
        return;
      }

      if (isFixtureMode()) {
        void getLeaderboard(lessonId)
          .then((res) => {
            if (!active) return;
            const detectedMe =
              res.me ?? res.players.find((entry) => entry.is_me) ?? null;
            const meIdentity = resolveMeIdentity(detectedMe);
            if (Array.isArray(event.players) && event.players.length > 0) {
              const merged = mergeFixtureAndIncoming(
                res.players,
                event.players,
                meIdentity
              );
              setPlayers(merged);
              setPinnedMe(null);
              setLoading(false);
            } else {
              applyApiLeaderboard(res.players, res.me);
            }
          })
          .catch(() => {
            if (!active) return;
            if (Array.isArray(event.players)) {
              setPlayers(
                normalizeEntries(event.players, resolveMeIdentity(), true)
              );
              setLoading(false);
            }
          });
        return;
      }

      // Live mode: apply incoming broadcast immediately for low latency, then reconcile /leaderboard
      if (Array.isArray(event.players) && event.players.length > 0) {
        const meIdentity = resolveMeIdentity();
        setPlayers(normalizeEntries(event.players, meIdentity, false));
        setLoading(false);
      }
      void refresh();
    });

    const unsubscribePoints = usePlayerStore
      .getState()
      .events.on("points", () => {
        if (!active) return;
        void refresh();
      });

    const handleStorage = (ev: StorageEvent) => {
      if (!active) return;
      if (ev.key === FIXTURE_STORAGE_KEY || ev.key === null) {
        void refresh();
      }
    };

    if (typeof window !== "undefined") {
      window.addEventListener("storage", handleStorage);
    }

    return () => {
      active = false;
      unsubscribeRealtime();
      unsubscribePoints();
      if (typeof window !== "undefined") {
        window.removeEventListener("storage", handleStorage);
      }
    };
  }, [lessonId, applyApiLeaderboard, resolveMeIdentity]);

  useEffect(() => {
    return () => {
      if (copyResetTimerRef.current) {
        clearTimeout(copyResetTimerRef.current);
      }
    };
  }, []);

  async function copyToClipboard(text: string): Promise<boolean> {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  function scheduleCopyReset() {
    if (copyResetTimerRef.current) {
      clearTimeout(copyResetTimerRef.current);
    }
    copyResetTimerRef.current = setTimeout(() => {
      setCopied(false);
    }, 2500);
  }

  async function handleShare() {
    if (sharing) return;
    setSharing(true);
    setShareError(null);

    try {
      if (joinedSession?.slug) {
        const direct = resolveShareLinks({ slug: joinedSession.slug, url: "" });
        setSharePath(direct.sharePath);
        setShareUrl(direct.copyUrl);
        const didCopy = await copyToClipboard(direct.copyUrl);
        setCopied(didCopy);
        if (didCopy) scheduleCopyReset();
        return;
      }
      const res = await shareLesson(lessonId, { visibility: "unlisted" });
      const links = resolveShareLinks(res);
      setSharePath(links.sharePath);
      setShareUrl(links.copyUrl);
      const didCopy = await copyToClipboard(links.copyUrl);
      setCopied(didCopy);
      if (didCopy) scheduleCopyReset();
    } catch (err) {
      if (effectiveSlug) {
        const fallback = resolveShareLinks({ slug: effectiveSlug, url: "" });
        setSharePath(fallback.sharePath);
        setShareUrl(fallback.copyUrl);
        const didCopy = await copyToClipboard(fallback.copyUrl);
        setCopied(didCopy);
        if (didCopy) scheduleCopyReset();
      } else {
        setShareError(
          err instanceof Error ? err.message : "Could not create share link."
        );
      }
    } finally {
      setSharing(false);
    }
  }

  function handleToggle() {
    setOpen((prev) => {
      const next = !prev;
      onOpenChange?.(next);
      return next;
    });
  }

  function renderPlayerRow(player: LeaderboardEntry, keyPrefix = "row") {
    const medal =
      player.rank === 1
        ? "🥇"
        : player.rank === 2
          ? "🥈"
          : player.rank === 3
            ? "🥉"
            : null;

    return (
      <li
        key={`${keyPrefix}-${player.rank}-${player.user_id ?? player.name}`}
        data-testid={`leaderboard-row-${player.rank}`}
        data-player-name={player.name}
        data-is-me={player.is_me ? "true" : "false"}
        aria-current={player.is_me ? "true" : undefined}
        className={`flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-sm transition-colors ${
          player.is_me
            ? "border border-hud-gold/70 bg-hud-gold/15 font-bold text-ink"
            : "border border-transparent bg-stage-void/60 text-ink-muted"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="w-7 shrink-0 font-mono text-xs font-bold tabular-nums text-hud-gold"
            aria-label={`Rank ${player.rank}`}
          >
            {medal ?? `#${player.rank}`}
          </span>
          <span className="truncate text-ink">{player.name}</span>
          {player.is_me && (
            <span className="shrink-0 rounded-full bg-hud-gold px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-ink-paper">
              You
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2 font-mono text-xs tabular-nums">
          {player.streak > 0 && (
            <span
              title={`${player.streak} answer streak`}
              className="text-hud-ember"
            >
              🔥{player.streak}
            </span>
          )}
          <strong className="text-ink">{player.points} XP</strong>
        </div>
      </li>
    );
  }

  const visiblePlayers =
    typeof maxVisible === "number" && maxVisible > 0
      ? players.slice(0, maxVisible)
      : players;
  const meInFullList = players.find((p) => p.is_me) ?? null;
  const effectivePinnedMe = !visiblePlayers.some((p) => p.is_me)
    ? (meInFullList ?? pinnedMe)
    : null;

  if (collapsible && !open) {
    return (
      <div className={`flex justify-end ${className}`}>
        <button
          type="button"
          data-testid="leaderboard-panel-toggle"
          aria-expanded={false}
          onClick={handleToggle}
          className="btn-console px-3.5 py-2 text-xs"
        >
          🏆 Show Leaderboard ({players.length})
        </button>
      </div>
    );
  }

  return (
    <aside
      data-stub="LeaderboardPanel"
      aria-label="Live lesson leaderboard"
      className={`hud-panel flex flex-col gap-4 p-4 ${className}`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="font-display text-base font-extrabold tracking-tight text-ink">
            🏆 Leaderboard
          </h2>
          <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-wider text-hud-mint">
            <span className="h-1.5 w-1.5 rounded-full bg-hud-mint" />
            <span>Live · {players.length} playing</span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {flags.FLAG_SHARE && (
            <button
              type="button"
              data-testid="share-lesson-button"
              disabled={sharing}
              onClick={() => void handleShare()}
              className="btn-console px-3 py-1.5 text-xs"
            >
              {sharing ? "Sharing…" : copied ? "✓ Copied" : "🔗 Share"}
            </button>
          )}

          {collapsible && (
            <button
              type="button"
              data-testid="leaderboard-panel-toggle"
              aria-expanded={true}
              aria-label="Hide leaderboard"
              onClick={handleToggle}
              className="btn-console px-2.5 py-1.5 text-xs"
            >
              ✕
            </button>
          )}
        </div>
      </div>

      {shareUrl && sharePath && (
        <div
          data-testid="share-link-banner"
          role="status"
          aria-live="polite"
          className="flex flex-col gap-1 rounded-xl border border-hud-gold/40 bg-hud-gold/10 px-3 py-2 font-mono text-xs text-hud-gold"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold uppercase tracking-wider">
              {copied ? "Copied to clipboard" : "Share link ready"}
            </span>
            <span className="rounded bg-stage-void/70 px-1.5 py-0.5 text-[11px] text-ink">
              {sharePath}
            </span>
          </div>
          <span className="break-all text-[11px] text-ink-muted">
            {shareUrl}
          </span>
        </div>
      )}

      {shareError && (
        <p role="alert" className="text-xs font-medium text-hud-coral">
          {shareError}
        </p>
      )}

      {loading && players.length === 0 ? (
        <p className="py-4 text-center font-mono text-xs text-ink-muted">
          Loading standings…
        </p>
      ) : players.length === 0 ? (
        <p className="py-4 text-center font-mono text-xs text-ink-muted">
          No scores yet — answer a checkpoint to take #1!
        </p>
      ) : (
        <ol className="flex flex-col gap-1.5" aria-live="polite">
          {visiblePlayers.map((player) => renderPlayerRow(player, "top"))}
        </ol>
      )}

      {effectivePinnedMe && (
        <div className="flex flex-col gap-1.5 border-t border-stage-line pt-2">
          <span className="px-1 font-mono text-[10px] uppercase tracking-wider text-ink-dim">
            Your Rank
          </span>
          <ol className="flex flex-col gap-1.5">
            {renderPlayerRow(effectivePinnedMe, "me")}
          </ol>
        </div>
      )}
    </aside>
  );
}

export default LeaderboardPanel;
