"use client";

import {
  useCallback,
  useEffect,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { usePlayerStore } from "@/lib/player-store";
import type { Scene, ScenePart } from "@/lib/types";
import {
  resetActiveDiveBadges,
  syncActiveDiveBadges,
  type ActiveDiveBadge,
} from "./badge-store";
import { computeDiveBadgeLayout, type PositionedDiveBadge } from "./layout";
import styles from "./DiveBadges.module.css";

const EMPTY_PARTS: ScenePart[] = [];

export interface DiveBadgesProps {
  stageRef: RefObject<HTMLDivElement | null>;
  scene: Scene | null;
  sceneIndex: number;
  allParts?: ScenePart[];
  isBonus?: boolean;
  svgUrl: string | null;
  /** True only after the current scene has finished drawing-on and settled. */
  settled: boolean;
  /** False while building, diving, in a checkpoint quiz, or ended. */
  visible: boolean;
  selectedPart: string | null;
  readyExplainerParts?: ReadonlySet<string> | string[];
  onBadgeClick?: (
    partKey: string,
    label: string,
    point: { clientX: number; clientY: number }
  ) => void;
}

function findActiveStageSvg(stageEl: HTMLDivElement | null): SVGSVGElement | null {
  if (!stageEl) return null;
  const layers = Array.from(
    stageEl.querySelectorAll<HTMLElement>(
      '[data-testid="stage-layer-a"], [data-testid="stage-layer-b"]'
    )
  );
  const activeLayer = layers.find(
    (layer) =>
      layer.style.opacity !== "0" && layer.style.pointerEvents !== "none"
  );
  return (
    activeLayer?.querySelector<SVGSVGElement>("svg[data-stage-svg], svg") ??
    stageEl.querySelector<SVGSVGElement>("svg[data-stage-svg], svg") ??
    null
  );
}

/**
 * Renders reading-order `D1`, `D2`, `D3`… dive badges anchored to each named
 * part on the stage once the scene has settled:
 * - Hidden while drawing-on (`settled === false`) or diving/building/ended.
 * - Parts with a dive-in ready get a soft pulsing wave around the badge.
 * - Parts without a dive-in get a plain badge (still clickable / voice-targetable).
 */
export function DiveBadges({
  stageRef,
  scene,
  sceneIndex,
  allParts = EMPTY_PARTS,
  isBonus,
  svgUrl,
  settled,
  visible,
  selectedPart,
  readyExplainerParts,
  onBadgeClick,
}: DiveBadgesProps) {
  const storeSceneIndex = usePlayerStore((s) => s.sceneIndex);
  const [badges, setBadges] = useState<PositionedDiveBadge[]>([]);

  const effectiveIsBonus = isBonus ?? scene === null;
  const effectiveSceneIndex = scene
    ? scene.idx
    : sceneIndex !== 0
      ? sceneIndex
      : storeSceneIndex;

  const recompute = useCallback(() => {
    const stageEl = stageRef.current;
    const svg = findActiveStageSvg(stageEl);
    if (!stageEl || !svg) {
      setBadges([]);
      return;
    }

    const rect = stageEl.getBoundingClientRect();
    const stageRect =
      rect.width > 0 && rect.height > 0
        ? {
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
          }
        : { left: 0, top: 0, width: 640, height: 360 };

    const layout = computeDiveBadgeLayout({
      svg,
      stageRect,
      scene,
      allParts,
      isBonus: effectiveIsBonus,
      readyExplainerParts,
    });

    setBadges((prev) => {
      if (
        prev.length === layout.length &&
        prev.every(
          (item, i) =>
            item.label === layout[i].label &&
            item.partKey === layout[i].partKey &&
            item.x === layout[i].x &&
            item.y === layout[i].y &&
            item.hasDive === layout[i].hasDive
        )
      ) {
        return prev;
      }
      return layout;
    });
    const storeEntries: ActiveDiveBadge[] = layout.map((b) => ({
      label: b.label,
      index: b.index,
      partKey: b.partKey,
      name: b.name,
      hasDive: b.hasDive,
      isSceneDiveDoor: b.isSceneDiveDoor,
    }));
    syncActiveDiveBadges(effectiveSceneIndex, storeEntries, {
      isBonus: effectiveIsBonus,
      svgUrl,
    });
  }, [
    allParts,
    effectiveIsBonus,
    effectiveSceneIndex,
    readyExplainerParts,
    scene,
    stageRef,
    svgUrl,
  ]);

  useEffect(() => {
    if (!visible || !svgUrl) {
      setBadges([]);
      resetActiveDiveBadges();
      return;
    }

    recompute();

    const stageEl = stageRef.current;
    let rafPending = 0;
    const scheduleRecompute = () => {
      if (rafPending) return;
      rafPending = window.requestAnimationFrame(() => {
        rafPending = 0;
        recompute();
      });
    };

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && stageEl) {
      resizeObserver = new ResizeObserver(scheduleRecompute);
      resizeObserver.observe(stageEl);
    }

    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined" && stageEl) {
      mutationObserver = new MutationObserver(scheduleRecompute);
      mutationObserver.observe(stageEl, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["viewBox", "style"],
      });
    }

    window.addEventListener("resize", scheduleRecompute);

    return () => {
      if (rafPending) window.cancelAnimationFrame(rafPending);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", scheduleRecompute);
    };
  }, [recompute, settled, stageRef, svgUrl, visible]);

  if (!visible || !settled || badges.length === 0) {
    return null;
  }

  const handleClick = (
    e: ReactMouseEvent<HTMLButtonElement>,
    badge: PositionedDiveBadge
  ) => {
    e.stopPropagation();
    onBadgeClick?.(badge.partKey, badge.label, {
      clientX: e.clientX,
      clientY: e.clientY,
    });
  };

  return (
    <div
      data-testid="dive-badges-layer"
      data-player-ui="true"
      aria-label="Part dive badges"
      className={styles.badgesLayer}
    >
      {badges.map((badge) => {
        const isSelected = selectedPart === badge.partKey;
        return (
          <button
            key={`${sceneIndex}-${badge.label}-${badge.partKey}`}
            type="button"
            data-testid={`dive-badge-${badge.label}`}
            data-badge-label={badge.label}
            data-part-key={badge.partKey}
            data-has-dive={badge.hasDive ? "true" : "false"}
            data-player-ui="true"
            aria-label={`${badge.label}: ${badge.name}${badge.hasDive ? " (dive-in ready)" : ""}`}
            title={`${badge.label} · ${badge.name}${badge.hasDive ? " — Dive-in ready" : ""}`}
            onClick={(e) => handleClick(e, badge)}
            style={{
              left: `${badge.x}px`,
              top: `${badge.y}px`,
              width: `${badge.width}px`,
              height: `${badge.height}px`,
            }}
            className={`${styles.badgeBtn} ${
              badge.hasDive ? styles.badgeDive : styles.badgePlain
            } ${isSelected ? styles.badgeSelected : ""}`}
          >
            {badge.hasDive && (
              <>
                <span
                  aria-hidden="true"
                  data-testid={`dive-badge-wave-${badge.label}`}
                  className={styles.waveRing}
                />
                <span
                  aria-hidden="true"
                  className={`${styles.waveRing} ${styles.waveRingDelayed}`}
                />
              </>
            )}
            <span className={styles.badgeLabel}>{badge.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export default DiveBadges;
