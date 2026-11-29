"use client";

import { useEffect, useId, useRef, type PointerEvent } from "react";
import { isReducedMotionPreferred, useReducedMotion } from "./motion";
import styles from "./LandingPage.module.css";

interface TraceFeature {
  name: string;
  d: string;
  x: number;
  y: number;
  sx: number;
  sy: number;
}

interface TraceGeometry {
  size: [number, number];
  paths: Array<[string, number, number, string]>;
  features: TraceFeature[];
}

type SilhouetteClip = Array<[string, string]>;

let cachedTracePromise: Promise<{
  geometry: TraceGeometry;
  silhouette: SilhouetteClip;
} | null> | null = null;

function loadTraceAssets(): Promise<{
  geometry: TraceGeometry;
  silhouette: SilhouetteClip;
} | null> {
  if (!cachedTracePromise) {
    cachedTracePromise = Promise.all([
      fetch("/landing/explorer-paths.json").then((r) =>
        r.ok ? (r.json() as Promise<TraceGeometry>) : null
      ),
      fetch("/landing/explorer-cutout-clip.json").then((r) =>
        r.ok ? (r.json() as Promise<SilhouetteClip>) : null
      ),
    ])
      .then(([geometry, silhouette]) =>
        geometry && silhouette ? { geometry, silhouette } : null
      )
      .catch(() => null);
  }
  return cachedTracePromise;
}

export function ExplorerHeroArt() {
  const clipId = `explorer-silhouette-${useId().replace(/:/g, "")}`;
  const reducedMotion = useReducedMotion();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const mountRef = useRef<HTMLSpanElement | null>(null);
  const stateRef = useRef<{
    prepared: boolean;
    seen: boolean;
    started: number;
    building: Promise<boolean> | null;
  }>({
    prepared: false,
    seen: false,
    started: 0,
    building: null,
  });

  useEffect(() => {
    const button = buttonRef.current;
    const mount = mountRef.current;
    if (!button || !mount) return;

    let cancelled = false;

    const ensureBuilt = (): Promise<boolean> => {
      if (stateRef.current.prepared) return Promise.resolve(true);
      if (stateRef.current.building) return stateRef.current.building;

      stateRef.current.building = loadTraceAssets().then((bundle) => {
        if (cancelled || !bundle || !mountRef.current) return false;
        const { geometry, silhouette } = bundle;
        const ns = "http://www.w3.org/2000/svg";
        const svg = document.createElementNS(ns, "svg");
        svg.setAttribute("viewBox", `0 0 ${geometry.size.join(" ")}`);
        svg.setAttribute("aria-hidden", "true");

        const defs = document.createElementNS(ns, "defs");
        const clip = document.createElementNS(ns, "clipPath");
        clip.id = clipId;
        clip.setAttribute("clipPathUnits", "userSpaceOnUse");
        for (const [shape, transform] of silhouette) {
          const p = document.createElementNS(ns, "path");
          p.setAttribute("d", shape);
          p.setAttribute("transform", transform);
          p.setAttribute("clip-rule", "evenodd");
          clip.append(p);
        }
        defs.append(clip);

        const surface = document.createElementNS(ns, "g");
        surface.setAttribute("clip-path", `url(#${clipId})`);
        svg.append(defs, surface);

        // Preserve tracer paint order; schedule prominent contours before fine detail.
        const layers = geometry.paths.slice(1).map(([color, x, y, d], i) => {
          const hexParts = color.slice(1).match(/../g) ?? ["00", "00", "00"];
          const rgb = hexParts.map((v) => parseInt(v, 16));
          const paper =
            Math.min(...rgb) > 170 && Math.max(...rgb) - Math.min(...rgb) < 56;
          return { color, x, y, d, i, paper, weight: paper ? 0 : d.length };
        });

        const order = new Map(
          [...layers]
            .sort((a, b) => b.weight - a.weight)
            .map((o, k) => [o.i, k] as const)
        );

        for (const { color, x, y, d, i, paper } of layers) {
          const p = document.createElementNS(ns, "path");
          const rank = order.get(i) ?? 0;
          p.setAttribute("d", d);
          p.setAttribute("transform", `translate(${x} ${y})`);
          p.setAttribute("fill", color);
          const ink = !paper && rank < 180;
          p.setAttribute("class", ink ? styles.inkline : styles.pigment);
          if (ink) {
            p.setAttribute("pathLength", "1");
            p.setAttribute("stroke-linejoin", "round");
            p.setAttribute("stroke-linecap", "round");
          }
          const startMs = ink
            ? Math.round(rank * 15)
            : Math.round(1650 + rank * 2.65);
          p.style.setProperty("--start", `${startMs}ms`);
          surface.append(p);
        }

        for (const { name, d, x, y, sx, sy } of geometry.features) {
          const p = document.createElementNS(ns, "path");
          const eye = name.startsWith("eye");
          p.setAttribute("d", d);
          p.setAttribute("data-feature", name);
          p.setAttribute("transform", `translate(${x} ${y}) scale(${sx} ${sy})`);
          p.setAttribute("fill", eye ? "#3b302a" : "#564031");
          p.setAttribute("stroke", eye ? "#3b302a" : "#564031");
          p.setAttribute("stroke-width", eye ? ".55" : ".18");
          p.setAttribute("vector-effect", "non-scaling-stroke");
          p.setAttribute("class", styles.faceDetail);
          surface.append(p);
        }

        mountRef.current.replaceChildren(svg);
        stateRef.current.prepared = true;
        return true;
      });

      return stateRef.current.building;
    };

    const draw = async (force = false) => {
      if (isReducedMotionPreferred()) {
        button.classList.remove(styles.sketching);
        return;
      }
      const ok = await ensureBuilt();
      if (!ok || cancelled || !buttonRef.current || !mountRef.current) return;
      const now = performance.now();
      if (
        !force &&
        stateRef.current.seen &&
        now - stateRef.current.started < 5100
      ) {
        return;
      }
      stateRef.current.seen = true;
      stateRef.current.started = now;
      buttonRef.current.classList.remove(styles.sketching);
      void mountRef.current.offsetWidth;
      buttonRef.current.classList.add(styles.sketching);
    };

    (
      button as HTMLButtonElement & {
        __drawExplorer?: (force?: boolean) => void;
      }
    ).__drawExplorer = (force = false) => {
      void draw(force);
    };

    if (isReducedMotionPreferred()) {
      button.classList.remove(styles.sketching);
      return () => {
        cancelled = true;
      };
    }

    if (typeof IntersectionObserver !== "undefined") {
      const observer = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          if (!stateRef.current.seen) {
            void draw(false);
          }
          observer.disconnect();
        }
      });
      observer.observe(button);
      return () => {
        cancelled = true;
        observer.disconnect();
      };
    } else {
      void draw(false);
    }

    return () => {
      cancelled = true;
    };
  }, [clipId, reducedMotion]);

  function triggerDraw(force = false) {
    (
      buttonRef.current as
        | (HTMLButtonElement & { __drawExplorer?: (f?: boolean) => void })
        | null
    )?.__drawExplorer?.(force);
  }

  function handlePointerEnter(e: PointerEvent<HTMLButtonElement>) {
    if (e.pointerType === "mouse" && !stateRef.current.seen) {
      triggerDraw(false);
    }
  }

  function handleFocus() {
    const btn = buttonRef.current;
    if (
      btn &&
      !stateRef.current.seen &&
      typeof btn.matches === "function" &&
      btn.matches(":focus-visible")
    ) {
      triggerDraw(false);
    }
  }

  return (
    <figure className={styles.art}>
      <button
        ref={buttonRef}
        type="button"
        data-cover="cutout"
        data-reduced-motion={reducedMotion ? "true" : "false"}
        aria-label="Draw the explorer illustration again"
        className={styles.artFrame}
        onPointerEnter={handlePointerEnter}
        onFocus={handleFocus}
        onClick={() => triggerDraw(true)}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/landing/explorer-cutout.webp"
          width={1184}
          height={880}
          alt=""
          className={styles.raster}
        />
        <span ref={mountRef} className={styles.traceMount} aria-hidden="true" />
      </button>
    </figure>
  );
}
