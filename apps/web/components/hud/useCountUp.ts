"use client";

import { useEffect, useRef, useState } from "react";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Smoothly counts from the previous integer value to `target` over `durationMs`,
 * snapping immediately when `prefers-reduced-motion` is active or `durationMs <= 0`.
 */
export function useCountUp(target: number, durationMs = 320): number {
  const [displayed, setDisplayed] = useState<number>(target);
  const currentRef = useRef<number>(target);

  useEffect(() => {
    const from = currentRef.current;
    if (from === target) {
      setDisplayed(target);
      return;
    }

    if (
      durationMs <= 0 ||
      prefersReducedMotion() ||
      typeof window === "undefined" ||
      typeof window.requestAnimationFrame !== "function"
    ) {
      currentRef.current = target;
      setDisplayed(target);
      return;
    }

    let startTime: number | null = null;
    let rafId = 0;

    const step = (now: number) => {
      if (startTime === null) {
        startTime = now;
      }
      const elapsed = Math.max(0, now - startTime);
      const t = Math.min(1, elapsed / durationMs);
      // Cubic ease-out for crisp arcade score roll
      const eased = 1 - Math.pow(1 - t, 3);
      const nextValue = Math.round(from + (target - from) * eased);
      currentRef.current = nextValue;
      setDisplayed(nextValue);

      if (t < 1) {
        rafId = window.requestAnimationFrame(step);
      } else {
        currentRef.current = target;
        setDisplayed(target);
      }
    };

    rafId = window.requestAnimationFrame(step);

    return () => {
      if (rafId && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [target, durationMs]);

  return displayed;
}
