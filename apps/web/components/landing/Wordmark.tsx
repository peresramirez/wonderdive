"use client";

import { useEffect, useId, useRef, type PointerEvent } from "react";
import { ARTWORKS, WORDMARK_LETTERS } from "./generated-assets";
import { isReducedMotionPreferred } from "./motion";
import styles from "./LandingPage.module.css";

export function Wordmark() {
  const rawId = useId().replace(/:/g, "");
  const linkRef = useRef<HTMLAnchorElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const stylusRef = useRef<SVGGElement | null>(null);
  const animStateRef = useRef<{ frame: number; start: number }>({
    frame: 0,
    start: 0,
  });

  useEffect(() => {
    const link = linkRef.current;
    const svg = svgRef.current;
    const stylus = stylusRef.current;
    if (!link || !svg || !stylus) return;

    const letterGroups = Array.from(
      svg.querySelectorAll<SVGGElement>("g[data-letter]")
    );
    const letters = letterGroups
      .map((g, i) => {
        const route = g.querySelector<SVGPathElement>("mask path");
        const glyph = g.querySelector<SVGPathElement>("[data-glyph]");
        if (!route || !glyph || typeof route.getTotalLength !== "function") {
          return null;
        }
        let length = 0;
        try {
          length = route.getTotalLength();
        } catch {
          return null;
        }
        if (!length) return null;
        const tx = WORDMARK_LETTERS[i]?.tx ?? 0;
        return { route, glyph, length, tx, i };
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item));

    if (letters.length === 0) return;

    const total = letters.reduce((sum, item) => sum + item.length, 0);

    const finish = () => {
      if (animStateRef.current.frame) {
        cancelAnimationFrame(animStateRef.current.frame);
        animStateRef.current.frame = 0;
      }
      for (const l of letters) {
        l.glyph.removeAttribute("mask");
      }
      stylus.setAttribute("visibility", "hidden");
    };

    const draw = (now: number) => {
      const ms = now - animStateRef.current.start;
      const end = total * Math.min(1, ms / 1740);
      let at = 0;
      let tip: [number, number] | null = null;

      for (const { route, glyph, length, tx, i } of letters) {
        const p = Math.max(0, Math.min(1, (end - at) / length));
        at += length;
        if (p === 1) {
          glyph.removeAttribute("mask");
          continue;
        }
        glyph.setAttribute("mask", `url(#word-ink-${rawId}-${i})`);
        route.style.strokeDasharray = "1 1";
        route.style.strokeDashoffset = String(1 - p);
        if (!tip && typeof route.getPointAtLength === "function") {
          try {
            const v = route.getPointAtLength(p * length);
            tip = [v.x + tx, v.y];
          } catch {
            // ignore in non-geometry DOMs
          }
        }
      }

      if (tip) {
        stylus.setAttribute(
          "transform",
          `translate(${tip[0]} ${tip[1]}) scale(.026) translate(-80 -973)`
        );
      }
      stylus.setAttribute("visibility", "visible");
      stylus.style.opacity = String(
        Math.min(1, ms / 70, Math.max(0, (1950 - ms) / 210))
      );

      if (ms < 1950) {
        animStateRef.current.frame = requestAnimationFrame(draw);
      } else {
        finish();
      }
    };

    const replay = () => {
      if (
        isReducedMotionPreferred() ||
        document.hidden ||
        !link.offsetWidth
      ) {
        return;
      }
      const now = performance.now();
      if (animStateRef.current.frame && now - animStateRef.current.start < 350) {
        return;
      }
      if (animStateRef.current.frame) {
        cancelAnimationFrame(animStateRef.current.frame);
      }
      animStateRef.current.start = now;
      draw(now);
    };

    // Attach replay trigger onto element for event handlers
    (link as HTMLAnchorElement & { __replayWordmark?: () => void }).__replayWordmark =
      replay;

    const mq =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    const onVisibility = () => {
      if (document.hidden) finish();
    };

    mq?.addEventListener("change", finish);
    document.addEventListener("visibilitychange", onVisibility);

    if (
      !window.location.hash ||
      window.location.hash === "#top" ||
      window.location.hash === "#question"
    ) {
      replay();
    }

    return () => {
      finish();
      mq?.removeEventListener("change", finish);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [rawId]);

  function handlePointerEnter(e: PointerEvent<HTMLAnchorElement>) {
    if (e.pointerType === "mouse") {
      (
        linkRef.current as
          | (HTMLAnchorElement & { __replayWordmark?: () => void })
          | null
      )?.__replayWordmark?.();
    }
  }

  function handleFocus() {
    const el = linkRef.current;
    if (el && typeof el.matches === "function" && el.matches(":focus-visible")) {
      (
        el as HTMLAnchorElement & { __replayWordmark?: () => void }
      ).__replayWordmark?.();
    }
  }

  const pencil = ARTWORKS.pencil;

  return (
    <a
      ref={linkRef}
      id="home-mark"
      href="#top"
      aria-label="Wonderdive home"
      className={styles.logo}
      onPointerEnter={handlePointerEnter}
      onFocus={handleFocus}
    >
      <svg
        ref={svgRef}
        viewBox="0 0 149 32"
        width={149}
        height={32}
        aria-hidden="true"
        focusable="false"
        className={styles.markSvg}
      >
        {WORDMARK_LETTERS.map((item, i) => (
          <g
            key={`${item.letter}-${i}`}
            transform={`translate(${item.tx.toFixed(2)} 0)`}
            data-letter={item.letter}
          >
            <defs>
              <mask
                id={`word-ink-${rawId}-${i}`}
                maskUnits="userSpaceOnUse"
                x="-3"
                y="0"
                width="36"
                height="32"
              >
                <path
                  d={item.maskPath}
                  pathLength={1}
                  fill="none"
                  stroke="white"
                  strokeWidth="6.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </mask>
            </defs>
            <path data-glyph="" fill="currentColor" d={item.glyphPath} />
          </g>
        ))}
        <g ref={stylusRef} className={styles.markStylus} visibility="hidden">
          <svg
            width={1024}
            height={1024}
            viewBox={pencil.viewBox}
            aria-hidden="true"
            focusable="false"
          >
            {pencil.groups.map((g, gi) => (
              <g key={`p-${gi}`} data-part={g.part}>
                {g.paths.map((p, pi) => (
                  <path
                    key={`p-${gi}-${pi}`}
                    d={p.d}
                    fill={p.fill}
                    fillRule={p.fillRule}
                  />
                ))}
              </g>
            ))}
          </svg>
        </g>
      </svg>
    </a>
  );
}
