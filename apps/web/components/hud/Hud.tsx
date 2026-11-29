"use client";

import { useEffect, useRef, useState } from "react";
import { getLesson, getMyPoints } from "@/lib/api";
import { isFixtureMode } from "@/lib/env";
import { useLessonMistakes } from "@/lib/mistakes-store";
import { usePlayerStore } from "@/lib/player-store";
import type { Scene, SegmentManifest } from "@/lib/types";
import { playUnmuteSound } from "./sfx";
import { useCountUp } from "./useCountUp";

export interface HudProps {
  lessonId?: string;
  className?: string;
}

const STATUS_LABELS: Record<string, string> = {
  building: "Buffering",
  playing: "Live",
  paused: "Paused",
  listening: "Listening",
  answering: "Explaining",
  quiz: "Boss Quiz",
  diving: "Diving",
  branch: "Bonus Level",
  ended: "Complete",
};

export function Hud({ lessonId = "heart", className = "" }: HudProps) {
  const status = usePlayerStore((s) => s.status);
  const sceneIndex = usePlayerStore((s) => s.sceneIndex);
  const segmentIndex = usePlayerStore((s) => s.segmentIndex);
  const totalScenes = usePlayerStore((s) => s.totalScenes);
  const scaleLabel = usePlayerStore((s) => s.scaleLabel);
  const points = usePlayerStore((s) => s.points);
  const streak = usePlayerStore((s) => s.streak);
  const buildProgress = usePlayerStore((s) => s.buildProgress);
  const activeBranchPart = usePlayerStore((s) => s.activeBranchPart);
  const muted = usePlayerStore((s) => s.muted);
  const toggleMute = usePlayerStore((s) => s.toggleMute);
  const setProgress = usePlayerStore((s) => s.setProgress);
  const setPointsAndStreak = usePlayerStore((s) => s.setPointsAndStreak);
  const events = usePlayerStore((s) => s.events);

  const { strikes } = useLessonMistakes(lessonId);
  const displayedPoints = useCountUp(points, 320);

  const [scenes, setScenes] = useState<Scene[]>([]);
  const segmentsRef = useRef<SegmentManifest[]>([]);
  const scenesRef = useRef<Scene[]>([]);
  const [recentDelta, setRecentDelta] = useState<number | null>(null);
  const [pointsPulseKey, setPointsPulseKey] = useState(0);
  const [recentStrike, setRecentStrike] = useState(false);
  const prevStrikesRef = useRef(strikes);

  // Flash brief visual emphasis when a new strike lands
  useEffect(() => {
    if (strikes > prevStrikesRef.current) {
      prevStrikesRef.current = strikes;
      setRecentStrike(true);
      const timer = setTimeout(() => setRecentStrike(false), 1800);
      return () => clearTimeout(timer);
    }
    prevStrikesRef.current = strikes;
    return undefined;
  }, [strikes]);

  // Load scene ladder metadata for level titles & seek-to-scene synchronization
  useEffect(() => {
    let active = true;
    void getLesson(lessonId)
      .then((lesson) => {
        if (!active) return;
        scenesRef.current = lesson.scenes;
        segmentsRef.current = lesson.segments;
        setScenes(lesson.scenes);
      })
      .catch(() => {
        // Fallback smoothly to store counts if lesson fetch fails
      });
    return () => {
      active = false;
    };
  }, [lessonId]);

  // Hydrate persisted server points when running against the live API
  useEffect(() => {
    if (isFixtureMode()) return;
    let active = true;
    void getMyPoints()
      .then((res) => {
        if (!active) return;
        const state = usePlayerStore.getState();
        if (state.points === 0 && state.streak === 0 && (res.total > 0 || res.streak > 0)) {
          setPointsAndStreak(res.total, res.streak);
        }
      })
      .catch(() => {
        // Optional hydration
      });
    return () => {
      active = false;
    };
  }, [lessonId, setPointsAndStreak]);

  // Keep HUD level & scale synchronized whenever `seek` jumps across segments
  useEffect(() => {
    const offSeek = events.on("seek", ({ segmentIndex: nextSegIdx }) => {
      const seg = segmentsRef.current.find((s) => s.idx === nextSegIdx) ??
        segmentsRef.current[nextSegIdx];
      const nextSceneIdx = seg ? seg.scene : nextSegIdx;
      const targetScene = scenesRef.current[nextSceneIdx];
      if (targetScene) {
        const cur = usePlayerStore.getState();
        const nextScale = targetScene.scale ?? cur.scaleLabel;
        if (cur.sceneIndex !== targetScene.idx || cur.scaleLabel !== nextScale) {
          setProgress({
            sceneIndex: targetScene.idx,
            scaleLabel: nextScale,
          });
        }
      }
    });
    return offSeek;
  }, [events, setProgress]);

  // Pop a floating +XP delta badge whenever points increase
  useEffect(() => {
    let clearTimer: ReturnType<typeof setTimeout> | null = null;
    const offPoints = events.on("points", ({ delta }) => {
      if (delta > 0) {
        setRecentDelta(delta);
        setPointsPulseKey((k) => k + 1);
        if (clearTimer) clearTimeout(clearTimer);
        clearTimer = setTimeout(() => {
          setRecentDelta(null);
        }, 1800);
      }
    });
    return () => {
      offPoints();
      if (clearTimer) clearTimeout(clearTimer);
    };
  }, [events]);

  // Keyboard shortcut `M` toggles optional SFX mute when not typing in an input
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "m" || e.key === "M") {
        const wasMuted = usePlayerStore.getState().muted;
        toggleMute();
        if (wasMuted) {
          playUnmuteSound();
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleMute]);

  const resolvedTotalScenes = Math.max(1, scenes.length || totalScenes);
  const clampedLevel = Math.min(
    resolvedTotalScenes,
    Math.max(1, sceneIndex + 1)
  );
  const currentSceneTitle =
    scenes[sceneIndex]?.title ?? scenes[segmentIndex]?.title ?? null;
  const clampedBuild = Math.min(100, Math.max(0, Math.round(buildProgress)));
  const isHotStreak = streak >= 2;

  function handleMuteClick() {
    const wasMuted = muted;
    toggleMute();
    if (wasMuted) {
      playUnmuteSound();
    }
  }

  return (
    <div
      data-stub="Hud"
      role="region"
      aria-label="Game HUD"
      className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border border-fg-line bg-fg-sheet px-4 py-3 text-fg-ink shadow-[3px_4px_0_rgba(36,86,66,0.08)] ${className}`}
    >
      {/* Left: Microscope Scale Altimeter + Level Counter & Pips + Stage Status */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-baseline gap-2 pr-1">
          <span className="font-label text-[10px] font-bold uppercase tracking-widest text-fg-muted">
            Scale
          </span>
          <span
            data-testid="hud-scale"
            className="font-heading text-2xl font-bold tracking-tight text-fg-forest tabular-nums"
          >
            {scaleLabel}
          </span>
        </div>

        <div
          data-testid="hud-level"
          className="inline-flex items-center gap-2 rounded-lg border border-[#c6c9b8] bg-fg-paper px-3 py-1 font-label text-xs font-semibold tabular-nums text-fg-ink"
          title={
            currentSceneTitle
              ? `Level ${clampedLevel} of ${resolvedTotalScenes}: ${currentSceneTitle}`
              : `Level ${clampedLevel} of ${resolvedTotalScenes}`
          }
        >
          <span className="text-fg-muted">LVL</span>
          <strong className="text-fg-ink">
            {clampedLevel}/{resolvedTotalScenes}
          </strong>
          {currentSceneTitle && (
            <span className="hidden max-w-[180px] truncate font-body text-xs font-medium text-fg-muted md:inline">
              · {currentSceneTitle}
            </span>
          )}
          <span
            aria-hidden="true"
            className="ml-0.5 inline-flex items-center gap-1"
          >
            {Array.from({ length: Math.min(resolvedTotalScenes, 8) }, (_, idx) => {
              const isCurrent = idx === clampedLevel - 1;
              const isPassed = idx < clampedLevel - 1;
              return (
                <span
                  key={idx}
                  className={`h-1.5 rounded-full transition-all duration-300 ${
                    isCurrent
                      ? "w-3.5 bg-fg-forest"
                      : isPassed
                        ? "w-1.5 bg-fg-forest/55"
                        : "w-1.5 bg-[#d5d7c6]"
                  }`}
                />
              );
            })}
          </span>
        </div>

        <span
          data-testid="hud-status"
          className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-label text-xs font-bold uppercase ${
            status === "quiz"
              ? "border-fg-forest/35 bg-[#f2cf83]/85 text-fg-forest"
              : status === "branch"
                ? "border-[#9fb9a9] bg-[#e6f0e5] text-fg-forest"
                : "border-[#c6c9b8] bg-fg-paper text-fg-ink"
          }`}
        >
          <span
            className={`h-2 w-2 rounded-full ${
              status === "playing"
                ? "bg-fg-forest"
                : status === "building"
                  ? "bg-fg-ochre animate-pulse"
                  : status === "branch"
                    ? "bg-fg-forest animate-pulse"
                    : "bg-fg-ochre"
            }`}
          />
          <span>{STATUS_LABELS[status] ?? status}</span>
          {status === "branch" && activeBranchPart && (
            <span className="max-w-[110px] truncate text-[10px] text-fg-forest/90">
              ({activeBranchPart})
            </span>
          )}
        </span>
      </div>

      {/* Right: Count-Up XP + Delta Burst, Streak Flame, Strikes Counter, Build Progress Bar, Optional SFX Toggle */}
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="relative inline-flex items-center gap-1.5">
          <span
            key={pointsPulseKey}
            data-testid="hud-points"
            data-points={points}
            aria-label={`${points} XP`}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1 font-label text-xs font-semibold tabular-nums transition-colors duration-200 ${
              recentDelta
                ? "border-fg-forest bg-fg-ochre/40 text-fg-forest"
                : "border-[#c6c9b8] bg-fg-paper text-fg-ink"
            }`}
          >
            <span aria-hidden="true" className="text-[#c59023]">
              ★
            </span>
            <strong className="text-fg-ink tabular-nums">{displayedPoints}</strong>
            <span className="text-fg-muted">XP</span>
          </span>

          {recentDelta !== null && recentDelta > 0 && (
            <span
              data-testid="hud-points-delta"
              className="rounded-md border border-fg-forest/25 bg-fg-ochre px-2 py-0.5 font-label text-[11px] font-bold text-fg-forest shadow-sm"
            >
              +{recentDelta}
            </span>
          )}
        </div>

        <span
          data-testid="hud-streak"
          data-streak={streak}
          className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1 font-label text-xs font-semibold tabular-nums transition-all duration-200 ${
            isHotStreak
              ? "border-fg-russet/65 bg-fg-russet/12 text-fg-russet"
              : streak === 1
                ? "border-fg-russet/45 bg-fg-russet/8 text-fg-ink"
                : "border-[#c6c9b8] bg-fg-paper text-fg-muted"
          }`}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${
              isHotStreak
                ? "scale-110 text-fg-russet"
                : streak >= 1
                  ? "text-fg-russet"
                  : "text-fg-muted"
            }`}
            fill="currentColor"
          >
            <path d="M8.6 1.2c.3 1.9-.6 3.1-1.6 4.2-.9 1-1.7 2-1.7 3.5 0 1.9 1.4 3.4 3.2 3.4 2.1 0 3.6-1.7 3.6-4 0-1.8-.9-3.4-2.1-4.5-.1 1-.6 1.7-1.3 2 .4-1.3.5-2.9-.1-4.6ZM8.3 14.8c-3.1 0-5.3-2.2-5.3-5.2 0-2.1 1.1-3.7 2.4-5.1C6.6 3.2 7.6 2.1 8 .6c.1-.3.5-.4.7-.1 2.2 2.2 4.3 4.8 4.3 8 0 3.6-2.2 6.3-4.7 6.3Z" />
          </svg>
          <strong className={streak > 0 ? "text-fg-ink" : "text-fg-muted"}>
            {streak}
          </strong>
          <span className="text-fg-muted">
            {isHotStreak ? `× streak` : "streak"}
          </span>
        </span>

        <span
          data-testid="hud-strikes"
          data-strikes={strikes}
          aria-label={`${strikes} ${strikes === 1 ? "strike" : "strikes"}`}
          className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1 font-label text-xs font-semibold tabular-nums transition-colors duration-200 ${
            strikes > 0
              ? recentStrike
                ? "border-fg-russet bg-fg-russet/20 text-fg-russet"
                : "border-fg-russet/65 bg-fg-russet/12 text-fg-russet"
              : "border-[#c6c9b8] bg-fg-paper text-fg-muted"
          }`}
        >
          <span
            aria-hidden="true"
            className={`font-bold ${strikes > 0 ? "text-fg-russet" : "text-fg-muted"}`}
          >
            ✗
          </span>
          <strong className={strikes > 0 ? "text-fg-russet" : "text-fg-muted"}>
            {strikes}
          </strong>
          <span className={strikes > 0 ? "text-fg-russet/90" : "text-fg-muted"}>
            {strikes === 1 ? "strike" : "strikes"}
          </span>
        </span>

        <div
          data-testid="hud-build-progress"
          data-progress={clampedBuild}
          aria-label={`Lesson build progress ${clampedBuild}%`}
          className="inline-flex items-center gap-2 rounded-lg border border-[#c6c9b8] bg-fg-paper px-3 py-1 font-label text-xs font-semibold tabular-nums text-fg-ink"
        >
          <span className="text-fg-muted">
            {clampedBuild >= 100 ? "Ready" : "Build"}
          </span>
          <span
            aria-hidden="true"
            className="h-1.5 w-12 overflow-hidden rounded-full bg-[#dcd8c5]"
          >
            <span
              style={{ width: `${clampedBuild}%` }}
              className={`block h-full rounded-full transition-all duration-300 ${
                clampedBuild >= 100
                  ? "bg-fg-forest"
                  : "bg-fg-ochre animate-pulse-block"
              }`}
            />
          </span>
          <strong
            className={`tabular-nums ${
              clampedBuild >= 100 ? "text-fg-forest" : "text-fg-ink"
            }`}
          >
            {clampedBuild}%
          </strong>
        </div>

        <button
          type="button"
          data-testid="hud-mute-toggle"
          onClick={handleMuteClick}
          aria-pressed={!muted}
          aria-label={
            muted ? "Enable game sound effects" : "Mute game sound effects"
          }
          title="Toggle optional game sound effects (M)"
          className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1 text-xs font-semibold transition ${
            !muted
              ? "border-fg-forest/60 bg-[#e6f0e5] text-fg-forest hover:border-fg-forest"
              : "border-[#8c9a8b] bg-fg-sheet text-fg-muted hover:border-fg-forest hover:bg-fg-ochre/20 hover:text-fg-forest"
          }`}
        >
          <span aria-hidden="true">{muted ? "🔇" : "🔊"}</span>
          <span>{muted ? "Muted" : "SFX On"}</span>
        </button>
      </div>
    </div>
  );
}

export default Hud;
