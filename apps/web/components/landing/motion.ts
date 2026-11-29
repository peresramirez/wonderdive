"use client";

import { useEffect, useState, type RefObject } from "react";

const EASE = "cubic-bezier(.22,.72,.24,1)";
const activeAnimations = new WeakMap<HTMLElement, Animation[]>();

export function isReducedMotionPreferred(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() =>
    isReducedMotionPreferred()
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(mq.matches);
    const onChange = () => setReduced(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  return reduced;
}

function runKeyframes(
  node: Element,
  keyframes: Keyframe[],
  durationMs: number,
  delayMs = 0
): Animation | null {
  if (typeof (node as HTMLElement).animate !== "function") {
    return null;
  }
  try {
    return (node as HTMLElement).animate(keyframes, {
      duration: durationMs,
      delay: delayMs,
      easing: EASE,
      fill: "backwards",
    });
  } catch {
    return null;
  }
}

function findParts(svg: SVGSVGElement, names: string[]): SVGGElement[] {
  return Array.from(svg.querySelectorAll<SVGGElement>("g[data-part]")).filter(
    (g) => Boolean(g.dataset.part && names.includes(g.dataset.part))
  );
}

export const WonderMotion = {
  stop(host: HTMLElement | null): void {
    if (!host) return;
    const tracks = activeAnimations.get(host);
    if (tracks) {
      for (const anim of tracks) {
        try {
          anim.cancel();
        } catch {
          // Ignore cancelled animation errors in test environments
        }
      }
      activeAnimations.delete(host);
    }
  },

  play(host: HTMLElement | null): void {
    if (!host) return;
    WonderMotion.stop(host);
    if (isReducedMotionPreferred()) return;

    const svg = host.querySelector<SVGSVGElement>("svg[data-asset]");
    if (!svg) return;

    const tracks: Animation[] = [];
    activeAnimations.set(host, tracks);

    const motion = (
      nodes: SVGElement[],
      keyframes: Keyframe[],
      ms: number,
      delay = 0,
      stagger = 0
    ) => {
      nodes.forEach((n, i) => {
        n.style.transformBox = "fill-box";
        n.style.transformOrigin = "center";
        const anim = runKeyframes(n, keyframes, ms, delay + i * stagger);
        if (anim) tracks.push(anim);
      });
    };

    const asset = svg.dataset.asset;
    if (asset === "lumbar" || asset === "disctop" || asset === "medal") {
      Array.from(svg.querySelectorAll<SVGPathElement>("path")).forEach(
        (p, i) => {
          if (typeof p.getTotalLength !== "function") return;
          let length = 0;
          try {
            length = p.getTotalLength();
          } catch {
            return;
          }
          if (!length) return;
          const anim = runKeyframes(
            p,
            [
              {
                stroke: "#435a48",
                strokeWidth: "1.4",
                strokeDasharray: `${length} ${length}`,
                strokeDashoffset: String(length),
                fillOpacity: 0,
              },
              {
                offset: 0.66,
                stroke: "#435a48",
                strokeWidth: "1.1",
                strokeDasharray: `${length} ${length}`,
                strokeDashoffset: "0",
                fillOpacity: 0.12,
              },
              {
                stroke: "transparent",
                strokeWidth: "0",
                strokeDasharray: `${length} ${length}`,
                strokeDashoffset: "0",
                fillOpacity: 1,
              },
            ],
            1250,
            10 * i
          );
          if (anim) tracks.push(anim);
        }
      );
    } else if (asset === "trophy") {
      motion(
        [svg],
        [
          { transform: "translateY(12%) scale(.91)" },
          { offset: 0.6, transform: "translateY(-4%) scale(1.025)" },
          { transform: "none" },
        ],
        1000
      );
      motion(
        findParts(svg, ["cup body", "cup interior", "handle"]),
        [
          { filter: "brightness(1)" },
          { filter: "brightness(1.32)" },
          { filter: "brightness(1)" },
        ],
        850,
        650,
        40
      );
    }
  },

  pause(host: HTMLElement | null): void {
    if (!host) return;
    for (const anim of activeAnimations.get(host) ?? []) {
      try {
        anim.pause();
      } catch {
        // no-op
      }
    }
  },

  resume(host: HTMLElement | null): void {
    if (!host) return;
    for (const anim of activeAnimations.get(host) ?? []) {
      if (anim.playState === "paused") {
        try {
          anim.play();
        } catch {
          // no-op
        }
      }
    }
  },
};

/**
 * Subtle graphite paper-rubbing sheen on fine pointer devices when reduced motion is off.
 */
export function usePaperRubbing(
  rootRef: RefObject<HTMLElement | null>,
  rubbingClassName: string
): void {
  useEffect(() => {
    const root = rootRef.current;
    if (
      !root ||
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }

    const enabled = window.matchMedia(
      "(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)"
    );
    let host: HTMLElement | null = null;
    let x = 0;
    let y = 0;
    let fx = 0;
    let fy = 0;
    let rafId = 0;

    const clear = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      if (host) {
        host.classList.remove(rubbingClassName);
        host = null;
      }
    };

    const paint = () => {
      rafId = 0;
      if (!host) return;
      fx += (x - fx) * 0.3;
      fy += (y - fy) * 0.3;
      host.style.setProperty("--rub-x", `${fx}px`);
      host.style.setProperty("--rub-y", `${fy}px`);
      if (Math.abs(x - fx) + Math.abs(y - fy) > 0.5) {
        rafId = requestAnimationFrame(paint);
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!enabled.matches || e.pointerType !== "mouse") {
        clear();
        return;
      }
      const target = e.target as Element | null;
      if (!target || !root.contains(target)) {
        clear();
        return;
      }
      if (
        target.closest(
          "a,button,form,input,select,textarea,label,dialog,[data-no-rub]"
        )
      ) {
        clear();
        return;
      }
      const next = target.closest<HTMLElement>("[data-rub-surface]");
      if (!next) {
        clear();
        return;
      }
      const rect = next.getBoundingClientRect();
      x = e.clientX - rect.left;
      y = e.clientY - rect.top;
      if (next !== host) {
        clear();
        host = next;
        fx = x;
        fy = y;
        host.classList.add(rubbingClassName);
      }
      if (!rafId) {
        rafId = requestAnimationFrame(paint);
      }
    };

    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.documentElement.addEventListener("pointerleave", clear);
    window.addEventListener("blur", clear);
    document.addEventListener("scroll", clear, { passive: true });
    enabled.addEventListener("change", clear);

    return () => {
      clear();
      document.removeEventListener("pointermove", onPointerMove);
      document.documentElement.removeEventListener("pointerleave", clear);
      window.removeEventListener("blur", clear);
      document.removeEventListener("scroll", clear);
      enabled.removeEventListener("change", clear);
    };
  }, [rootRef, rubbingClassName]);
}
