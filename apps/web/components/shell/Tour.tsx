"use client";

import { useEffect, useId, useRef } from "react";
import { TOUR_TOTAL_STEPS, useSessionStore } from "@/lib/session-store";
import styles from "./Tour.module.css";
import { useSpotlight, type ArrowSide } from "./useSpotlight";

export interface TourStepSpec {
  badge: string;
  headline: string;
  detail: string;
}

export const TOUR_STEPS: readonly TourStepSpec[] = [
  {
    badge: "①",
    headline: "Press Play in Controls: sound and mic on.",
    detail:
      "Play lives in the Controls sidebar — one tap unlocks narration audio and readies hands-free voice when paused.",
  },
  {
    badge: "②",
    headline: "Point at anything to pause and ask out loud.",
    detail:
      "Hover or click a part on stage — the mic listens only while paused, or type anytime.",
  },
  {
    badge: "③",
    headline: "Dive into a part, or create a new dive-in.",
    detail:
      "Click a part to open its card, enter a prepared dive-in, or generate a brand-new bonus level.",
  },
  {
    badge: "④",
    headline: "Win checkpoints for XP; the leaderboard shows at the end.",
    detail:
      "Answer boss checkpoints to build your streak and see final standings on the end screen.",
  },
] as const;

function getArrowStyleAndBorder(
  arrowSide: ArrowSide,
  arrowOffset: number
): {
  className: string;
  style: React.CSSProperties;
} {
  if (arrowSide === "top") {
    return {
      className: `${styles.arrowDiamond} border-l border-t border-hud-gold/65`,
      style: { top: -6, left: arrowOffset - 6 },
    };
  }
  if (arrowSide === "bottom") {
    return {
      className: `${styles.arrowDiamond} border-b border-r border-hud-gold/65`,
      style: { bottom: -6, left: arrowOffset - 6 },
    };
  }
  if (arrowSide === "left") {
    return {
      className: `${styles.arrowDiamond} border-b border-l border-hud-gold/65`,
      style: { left: -6, top: arrowOffset - 6 },
    };
  }
  return {
    className: `${styles.arrowDiamond} border-r border-t border-hud-gold/65`,
    style: { right: -6, top: arrowOffset - 6 },
  };
}

/**
 * Dynamic 4-step spotlight tour (Issue #83):
 * - Dims the lesson page via an SVG mask while cutting out the real target zone(s)
 *   for each step (including simultaneous Checkpoint + XP cutouts on step 4 and a
 *   pulsing sample part on step 2).
 * - Sits next to the active zone with a directional arrow, or falls back to a
 *   centered card when an anchor isn't on screen.
 * - Follows resize/scroll, supports keyboard (← / → / Esc), moves focus into the
 *   tooltip, respects `prefers-reduced-motion: reduce` (no pulse, instant moves),
 *   and remains skippable, once-per-browser, and replayable from TopBar ⓘ.
 */
export function Tour() {
  const tourOpen = useSessionStore((s) => s.tourOpen);
  const tourStep = useSessionStore((s) => s.tourStep);
  const audioUnlocked = useSessionStore((s) => s.audioUnlocked);
  const nextTourStep = useSessionStore((s) => s.nextTourStep);
  const prevTourStep = useSessionStore((s) => s.prevTourStep);
  const skipTour = useSessionStore((s) => s.skipTour);
  const completeTour = useSessionStore((s) => s.completeTour);

  const tooltipRef = useRef<HTMLElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const prevAudioUnlockedRef = useRef<boolean>(audioUnlocked);

  const rawId = useId();
  const maskId = `tour-spotlight-mask-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const clampedIdx = Math.max(0, Math.min(TOUR_TOTAL_STEPS - 1, tourStep));

  const { cutouts, primaryCutout, samplePart, tooltip, reducedMotion } =
    useSpotlight({
      open: tourOpen,
      stepIndex: clampedIdx,
      tooltipRef,
    });

  // If the learner clicks ▶ Play while on Step 1 ("Press play: sound and mic on."),
  // smoothly advance the spotlight tour to Step 2 on the newly unlocked stage.
  useEffect(() => {
    const justUnlocked = !prevAudioUnlockedRef.current && audioUnlocked;
    prevAudioUnlockedRef.current = audioUnlocked;
    if (justUnlocked && tourOpen && clampedIdx === 0) {
      nextTourStep();
    }
  }, [audioUnlocked, clampedIdx, nextTourStep, tourOpen]);

  // Move focus to the tooltip when the tour opens (and keep focus inside on step changes)
  useEffect(() => {
    if (!tourOpen) {
      if (
        previousFocusRef.current &&
        typeof document !== "undefined" &&
        document.contains(previousFocusRef.current)
      ) {
        try {
          previousFocusRef.current.focus({ preventScroll: true });
        } catch {
          // Ignore focus errors in detached nodes
        }
      }
      previousFocusRef.current = null;
      return;
    }

    if (
      typeof document !== "undefined" &&
      !previousFocusRef.current &&
      document.activeElement instanceof HTMLElement &&
      !tooltipRef.current?.contains(document.activeElement)
    ) {
      previousFocusRef.current = document.activeElement;
    }

    const tooltipEl = tooltipRef.current;
    if (!tooltipEl) return;
    if (
      typeof document === "undefined" ||
      !tooltipEl.contains(document.activeElement)
    ) {
      try {
        tooltipEl.focus({ preventScroll: true });
      } catch {
        tooltipEl.focus();
      }
    }
  }, [clampedIdx, tourOpen]);

  // Keyboard navigation: ← (previous), → (next), Esc (skip)
  useEffect(() => {
    if (!tourOpen) return;

    function onKeyDown(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        skipTour();
        return;
      }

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

      if (e.key === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        const step = useSessionStore.getState().tourStep;
        if (step < TOUR_TOTAL_STEPS - 1) {
          nextTourStep();
        }
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        const step = useSessionStore.getState().tourStep;
        if (step > 0) {
          prevTourStep();
        }
      }
    }

    // Capture phase prevents Player's window ArrowRight shortcut from firing while tour is open
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [nextTourStep, prevTourStep, skipTour, tourOpen]);

  if (!tourOpen) return null;

  const current = TOUR_STEPS[clampedIdx] ?? TOUR_STEPS[0];
  const isLast = clampedIdx === TOUR_TOTAL_STEPS - 1;
  const activeAnchorAttr = primaryCutout?.anchorAttr ?? "none";

  const arrowVisual =
    !tooltip.isFallback &&
    tooltip.arrowSide !== null &&
    tooltip.arrowOffset !== null
      ? getArrowStyleAndBorder(tooltip.arrowSide, tooltip.arrowOffset)
      : null;

  return (
    <div
      data-tour-overlay-root="true"
      data-reduced-motion={reducedMotion ? "true" : "false"}
      className={styles.overlayRoot}
    >
      {/* Dimmed backdrop with dynamic SVG mask cutouts */}
      <svg
        data-testid="tour-spotlight-backdrop"
        aria-hidden="true"
        className={styles.backdropSvg}
      >
        <defs>
          <mask id={maskId}>
            <rect x="0" y="0" width="100%" height="100%" fill="white" />
            {cutouts.map((cutout) => (
              <rect
                key={cutout.id}
                data-testid="tour-cutout-hole"
                data-tour-target={cutout.anchorAttr}
                x={cutout.left}
                y={cutout.top}
                width={cutout.width}
                height={cutout.height}
                rx={cutout.borderRadius}
                ry={cutout.borderRadius}
                fill="black"
                className={reducedMotion ? undefined : styles.cutoutTransition}
              />
            ))}
          </mask>
        </defs>
        <rect
          x="0"
          y="0"
          width="100%"
          height="100%"
          fill="rgba(9, 9, 8, 0.74)"
          mask={`url(#${maskId})`}
        />
      </svg>

      {/* Highlighted spotlight ring(s) around each cut-out zone */}
      {cutouts.map((cutout) => (
        <div
          key={`ring-${cutout.id}`}
          data-testid="tour-spotlight-ring"
          data-tour-target={cutout.anchorAttr}
          data-pulsing={reducedMotion ? "false" : "true"}
          aria-hidden="true"
          style={{
            left: cutout.left,
            top: cutout.top,
            width: cutout.width,
            height: cutout.height,
            borderRadius: cutout.borderRadius,
          }}
          className={`${styles.spotlightRing} ${
            reducedMotion
              ? ""
              : `${styles.ringTransition} ${styles.spotlightPulse}`
          }`}
        />
      ))}

      {/* Step 2 sample part soft pulse inside the stage */}
      {samplePart && (
        <div
          data-testid="tour-sample-part-pulse"
          data-pulsing={reducedMotion ? "false" : "true"}
          aria-hidden="true"
          style={{
            left: samplePart.rect.left,
            top: samplePart.rect.top,
            width: samplePart.rect.width,
            height: samplePart.rect.height,
          }}
          className={`${styles.samplePartBeacon} ${
            reducedMotion
              ? ""
              : `${styles.ringTransition} ${styles.samplePartPulse}`
          }`}
        >
          {samplePart.hasSvgLabel ? (
            <span className="sr-only">{samplePart.label}</span>
          ) : (
            <span className={`${styles.samplePartTag} font-mono`}>
              ✦ {samplePart.label}
            </span>
          )}
        </div>
      )}

      {/* Spotlight tooltip dialog with directional arrow (or centered fallback card) */}
      <aside
        ref={tooltipRef}
        tabIndex={-1}
        data-testid="lesson-tour"
        data-tour-step={clampedIdx + 1}
        data-tour-anchor={activeAnchorAttr}
        data-placement={tooltip.placement}
        data-fallback={tooltip.isFallback ? "true" : "false"}
        data-reduced-motion={reducedMotion ? "true" : "false"}
        role="dialog"
        aria-label={`Quick tour step ${clampedIdx + 1} of ${TOUR_TOTAL_STEPS}`}
        style={
          tooltip.isFallback
            ? {
                width: tooltip.width,
                left: "50%",
                top: "50%",
                transform: "translate(-50%, -50%)",
              }
            : {
                width: tooltip.width,
                left: tooltip.left,
                top: tooltip.top,
              }
        }
        className={`${styles.tooltipCard} ${
          reducedMotion || tooltip.isFallback ? "" : styles.tooltipTransition
        } rounded-2xl border border-hud-gold/65 bg-stage-panel p-4 text-ink shadow-hud`}
      >
        {arrowVisual && (
          <span
            data-testid="tour-arrow"
            data-arrow-side={tooltip.arrowSide ?? undefined}
            aria-hidden="true"
            style={arrowVisual.style}
            className={arrowVisual.className}
          />
        )}

        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-hud-gold font-display text-sm font-black text-ink-paper">
              {current.badge}
            </span>
            <span className="font-mono text-[10px] font-semibold uppercase tracking-widest text-hud-gold">
              Quick Tour · {clampedIdx + 1}/{TOUR_TOTAL_STEPS}
            </span>
          </div>

          <button
            type="button"
            data-testid="tour-skip"
            onClick={skipTour}
            className="rounded-full px-2 py-0.5 font-mono text-[11px] text-ink-muted transition hover:text-ink"
          >
            Skip
          </button>
        </div>

        <h2
          data-testid="tour-headline"
          className="mt-2.5 font-display text-sm font-bold leading-snug text-ink sm:text-base"
        >
          {current.badge} {current.headline}
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-ink-muted">
          {current.detail}
        </p>

        <div className="mt-3.5 flex items-center justify-between gap-2">
          {/* Progress dots */}
          <div className="flex items-center gap-1.5" aria-hidden="true">
            {TOUR_STEPS.map((_, idx) => (
              <span
                key={idx}
                className={`h-1.5 rounded-full transition-all ${
                  idx === clampedIdx
                    ? "w-4 bg-hud-gold"
                    : idx < clampedIdx
                      ? "w-1.5 bg-hud-gold/50"
                      : "w-1.5 bg-hud-gold/20"
                }`}
              />
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            {clampedIdx > 0 && (
              <button
                type="button"
                data-testid="tour-prev"
                onClick={prevTourStep}
                className="rounded-full border border-stage-line px-3 py-1 text-xs font-medium text-ink-muted transition hover:border-hud-gold/60 hover:text-ink"
              >
                Back
              </button>
            )}
            <button
              type="button"
              data-testid={isLast ? "tour-finish" : "tour-next"}
              onClick={isLast ? completeTour : nextTourStep}
              className="btn-arcade px-3.5 py-1 text-xs"
            >
              {isLast ? "Got it" : "Next →"}
            </button>
          </div>
        </div>
      </aside>
    </div>
  );
}

export default Tour;
