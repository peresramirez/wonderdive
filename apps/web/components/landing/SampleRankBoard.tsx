"use client";

import { useEffect, useRef, useState } from "react";
import { F13Artwork } from "./F13Artwork";
import { isReducedMotionPreferred, useReducedMotion, WonderMotion } from "./motion";
import styles from "./LandingPage.module.css";

export interface SampleRankBoardProps {
  playerName?: string;
  clockSeconds?: number;
  autoCycle?: boolean;
  caption?: string;
  ariaLabel?: string;
}

interface RankRow {
  key: "mila" | "tariq" | "you";
  name: string;
  points: number;
  isYou?: boolean;
}

const STATUS_LINES = [
  "Joined the sample lesson · 0 points",
  "Correct answer · +10 points",
  "Two in a row · +10 points and a +5 streak bonus",
] as const;

function computeBoardState(t: number, playerName: string): {
  stage: 0 | 1 | 2;
  rows: RankRow[];
  status: string;
} {
  const stage: 0 | 1 | 2 = t >= 5 ? 2 : t >= 1.2 ? 1 : 0;
  const delta = stage === 2 ? 15 : 10;
  const base = stage === 2 ? 10 : 0;
  const elapsed = t - (stage === 2 ? 5 : 1.2);
  const youPoints = stage
    ? base + Math.round(delta * Math.min(1, Math.max(0, elapsed) / 0.75))
    : 0;

  const baseRows: RankRow[] = [
    { key: "mila", name: "Mila", points: 20 },
    { key: "tariq", name: "Tariq", points: 10 },
    { key: "you", name: playerName || "You", points: youPoints, isYou: true },
  ];

  // Stable sort descending by points (preserves prototype order on ties: Mila, Tariq, You)
  const rows = [...baseRows].sort((a, b) => b.points - a.points);

  return {
    stage,
    rows,
    status: STATUS_LINES[stage],
  };
}

export function SampleRankBoard({
  playerName = "You",
  clockSeconds,
  autoCycle = false,
  caption = "Sample leaderboard",
  ariaLabel,
}: SampleRankBoardProps) {
  const reducedMotion = useReducedMotion();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const medalRef = useRef<HTMLSpanElement | null>(null);
  const prevStageRef = useRef<number>(-1);

  const [internalClock, setInternalClock] = useState<number>(0);
  const [focused, setFocused] = useState<boolean>(false);
  const [visible, setVisible] = useState<boolean>(false);

  useEffect(() => {
    if (!autoCycle) return;
    const host = hostRef.current;
    if (!host || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        setVisible(Boolean(entries[0]?.isIntersecting));
      },
      { threshold: 0 }
    );
    observer.observe(host);
    return () => observer.disconnect();
  }, [autoCycle]);

  useEffect(() => {
    if (!autoCycle || reducedMotion || !visible || focused) return;
    let rafId = 0;
    let last = performance.now();
    const cycle = 11;

    const tick = (now: number) => {
      if (!document.hidden) {
        const dt = Math.min(0.1, (now - last) / 1000);
        setInternalClock((prev) => (prev + dt) % cycle);
      }
      last = now;
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [autoCycle, reducedMotion, visible, focused]);

  const effectiveT = reducedMotion
    ? 7
    : clockSeconds !== undefined
      ? clockSeconds
      : internalClock;

  const { stage, rows, status } = computeBoardState(effectiveT, playerName);

  useEffect(() => {
    if (stage === prevStageRef.current) return;
    prevStageRef.current = stage;
    const medalHost = medalRef.current;
    if (!medalHost) return;
    if (stage > 0 && !isReducedMotionPreferred()) {
      WonderMotion.play(medalHost);
    } else {
      WonderMotion.stop(medalHost);
    }
  }, [stage]);

  return (
    <div
      ref={hostRef}
      data-no-rub=""
      className={styles.rankBoard}
      role={ariaLabel ? "region" : undefined}
      tabIndex={ariaLabel ? 0 : undefined}
      aria-label={ariaLabel}
      onFocus={ariaLabel ? () => setFocused(true) : undefined}
      onBlur={ariaLabel ? () => setFocused(false) : undefined}
    >
      <table>
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Rank</th>
            <th scope="col">Player</th>
            <th scope="col">Points</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, idx) => (
            <tr key={row.key} className={row.isYou ? styles.youRow : undefined}>
              <td>{idx + 1}</td>
              <td>
                <span>{row.name}</span>
                {row.isYou && (
                  <span
                    ref={medalRef}
                    className={styles.rankMedal}
                    aria-hidden="true"
                    style={{ visibility: stage > 0 ? "visible" : "hidden" }}
                  >
                    <F13Artwork name="medal" />
                  </span>
                )}
              </td>
              <td>{row.points}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className={styles.rankStatus}>{status}</p>
    </div>
  );
}
