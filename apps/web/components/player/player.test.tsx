import fs from "node:fs";
import path from "node:path";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import eventsHeartJson from "@/fixtures/events-heart.json";
import lessonHeartJson from "@/fixtures/lesson-heart.json";
import {
  HOVER_OUT_LISTEN_GRACE_MS,
  playerEvents,
  usePlayerStore,
} from "@/lib/player-store";
import {
  isSafeSvgUrl,
  parseSafeSvgElement,
  sanitizeSvgMarkup,
} from "@/lib/svg-sanitize";
import type {
  ExplainerReadyEvent,
  LessonResponse,
  RealtimeEvent,
  TimedRealtimeEvent,
} from "@/lib/types";
import {
  applyLayerTransitionFrame,
   buildPlayerChapters,
  buildSubtitleCues,
  canPushCameraTowardTarget,
  evaluateZoomTarget,
  getActiveSubtitleState,
  Player,
  resetPlateProofStore,
  resetPlayerChapters,
  resolveEffectiveCameraTransition,
  usePlateProofStore,
  usePlayerChapters,
} from "./index";
import { MAX_SUBTITLE_CHARS, MAX_SUBTITLE_WORDS } from "./subtitles";
import {
  applyRealtimeEvent,
  canFinishLessonQueue,
  createInitialQueueState,
  flushDeferredHotSwaps,
  getContiguousReadyMs,
  insertBonusExplainer,
  interpolateScaleLabel,
  READY_BUFFER_THRESHOLD_MS,
  shouldAutoStartPlayback,
} from "./queue";
import {
  applyCameraDrift,
  applyCameraPan,
  applyCameraZoom,
  applyDiveFrame,
  applyDrawProgress,
  applyStepRevealProgress,
  DEFAULT_DRIFT_ZOOM,
  MAX_PAUSED_DIVE_U,
  mountSceneSvg,
} from "./svg-stage";

const HEART_LESSON = lessonHeartJson as unknown as LessonResponse;
const HEART_EVENTS = eventsHeartJson as unknown as TimedRealtimeEvent[];

const FIXTURE_SVG = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">
  <rect x="0" y="0" width="640" height="360" fill="#ffffff" data-role="background"/>
  <g data-part="heart">
    <path d="M 100 100 L 200 100 L 200 200 Z" fill="#e84b4b" />
  </g>
  <g data-label="heart">
    <circle cx="150" cy="140" r="4" fill="#1b1b1b"/>
    <line x1="150" y1="140" x2="240" y2="90" stroke="#1b1b1b"/>
    <text x="246" y="92">Heart</text>
  </g>
  <g data-label="left-ventricle">
    <circle cx="180" cy="170" r="4" fill="#1b1b1b"/>
    <line x1="180" y1="170" x2="270" y2="170" stroke="#1b1b1b"/>
    <text x="276" y="174">Left ventricle</text>
  </g>
</svg>`;

describe("lib/svg-sanitize (DOMPurify SVG profile)", () => {
  it("strips scripts, event handlers, foreignObject, and unsafe hrefs while keeping F13 labels", () => {
    const hostile = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" onload="alert(1)">
        <script>alert("xss")</script>
        <foreignObject width="100" height="100"><div>bad</div></foreignObject>
        <a href="javascript:alert(2)"><rect width="10" height="10"/></a>
        <use href="https://evil.example/payload.svg#x"/>
        <image href="data:image/svg+xml;base64,PHN2Zy8+" xlink:href="vbscript:msgbox(1)" width="10" height="10"/>
        <defs><linearGradient id="safe-grad"><stop offset="0%" stop-color="#ffcf22"/></linearGradient></defs>
        <g data-label="left-ventricle" onclick="evil()">
          <circle cx="50" cy="50" r="5" fill="url(#safe-grad)" onmouseover="evil()"/>
          <text x="60" y="54">Left ventricle</text>
        </g>
      </svg>`;

    const sanitized = sanitizeSvgMarkup(hostile);
    expect(sanitized).toContain("left-ventricle");
    expect(sanitized).not.toMatch(/<script/i);
    expect(sanitized).not.toMatch(/foreignObject/i);
    expect(sanitized).not.toMatch(/onload/i);
    expect(sanitized).not.toMatch(/onclick/i);
    expect(sanitized).not.toMatch(/onmouseover/i);
    expect(sanitized).not.toMatch(/javascript:/i);
    expect(sanitized).not.toMatch(/vbscript:/i);
    expect(sanitized).not.toMatch(/data:/i);
    expect(sanitized).not.toContain("evil.example");
    expect(sanitized).toContain('fill="url(#safe-grad)"');

    const el = parseSafeSvgElement(hostile);
    expect(el.nodeName.toLowerCase()).toBe("svg");
    expect(el.querySelector("script")).toBeNull();
    expect(el.querySelector("foreignObject")).toBeNull();
    expect(el.querySelector('g[data-label="left-ventricle"]')).not.toBeNull();
  });

  it("sanitizes every real fixture SVG cleanly without losing data-label groups", () => {
    const dir = path.resolve(process.cwd(), "public/fixtures/heart");
    const svgFiles = fs.readdirSync(dir).filter((f) => f.endsWith(".svg"));
    expect(svgFiles.length).toBeGreaterThanOrEqual(7);

    for (const file of svgFiles) {
      const raw = fs.readFileSync(path.join(dir, file), "utf8");
      const svg = parseSafeSvgElement(raw);
      expect(svg.querySelectorAll("g[data-label]").length).toBeGreaterThan(0);
      expect(svg.getAttribute("viewBox")).toBeTruthy();
    }
  });

  it("validates safe SVG URLs and rejects javascript:, vbscript:, and data: schemes", () => {
    expect(isSafeSvgUrl("/fixtures/heart/b1-body.svg")).toBe(true);
    expect(isSafeSvgUrl("https://cdn.example.com/a.svg")).toBe(true);
    expect(isSafeSvgUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeSvgUrl("vbscript:msgbox(1)")).toBe(false);
    expect(isSafeSvgUrl("data:image/svg+xml,<svg/>")).toBe(false);
    expect(isSafeSvgUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeSvgUrl("//evil.example/a.svg")).toBe(false);
  });
});

describe("components/player/queue (progressive buffer & bonus slotting)", () => {
  it("reaches >= 15 s auto-start threshold right when seg-0 and seg-1 are ready", () => {
    let state = createInitialQueueState(HEART_LESSON, {
      simulateProgressive: true,
    });
    expect(shouldAutoStartPlayback(state)).toBe(false);
    expect(getContiguousReadyMs(state.blocks)).toBe(0);

    for (const ev of HEART_EVENTS) {
      if (ev.at_ms > 3500) break;
      state = applyRealtimeEvent(state, ev, 0);
    }
    // After seg-0 (7498 ms) only -> below 15 s threshold
    expect(getContiguousReadyMs(state.blocks)).toBe(7498);
    expect(shouldAutoStartPlayback(state)).toBe(false);

    for (const ev of HEART_EVENTS) {
      if (ev.at_ms <= 3500 || ev.at_ms > 10000) continue;
      state = applyRealtimeEvent(state, ev, 0);
    }
    // After seg-1 (8870 ms) -> 16368 ms >= 15000 ms!
    expect(getContiguousReadyMs(state.blocks)).toBe(7498 + 8870);
    expect(getContiguousReadyMs(state.blocks)).toBeGreaterThanOrEqual(
      READY_BUFFER_THRESHOLD_MS
    );
    expect(shouldAutoStartPlayback(state)).toBe(true);
  });

  it("inserts fixture explainer.ready after placement.after_segment_id without disturbing story order", () => {
    const base = createInitialQueueState(HEART_LESSON, {
      simulateProgressive: false,
    });
    const explainerEvent = HEART_EVENTS.find(
      (e): e is ExplainerReadyEvent & { at_ms: number } =>
        e.type === "explainer.ready"
    );
    expect(explainerEvent).toBeDefined();

    // While playing seg-2 (index 2), placement asks for after_segment_id: "seg-3"
    const next = insertBonusExplainer(base, explainerEvent!, 2);
    const ids = next.blocks.map((b) => b.id);
    expect(ids).toEqual([
      "seg-0",
      "seg-1",
      "seg-2",
      "seg-3",
      "bonus-rbc-0",
      "bonus-rbc-1",
      "seg-4",
      "seg-5",
      "seg-6",
    ]);
    expect(next.blocks[4].isBonus).toBe(true);
    expect(next.blocks[5].isBonus).toBe(true);
    expect(next.pendingToast?.placedAtEnd).toBe(false);

    // Idempotent on duplicate delivery
    const dedup = insertBonusExplainer(next, explainerEvent!, 2);
    expect(dedup.blocks.length).toBe(next.blocks.length);
  });

  it("never inserts a bonus level inside a multi-segment scene", () => {
    const base = createInitialQueueState(HEART_LESSON, {
      simulateProgressive: false,
    });
    const explainerEvent = HEART_EVENTS.find(
      (e): e is ExplainerReadyEvent & { at_ms: number } =>
        e.type === "explainer.ready"
    )!;

    // seg-5 and seg-6 both belong to scene 5; requesting after seg-5 must slide to end of scene 5 (after seg-6)
    const midSceneEvent: ExplainerReadyEvent = {
      ...explainerEvent,
      job_id: "job-mid-scene",
      placement: {
        after_segment_id: "seg-5",
        at_end: false,
        reason: "Mid-scene test",
      },
    };
    const next = insertBonusExplainer(base, midSceneEvent, 4);
    const ids = next.blocks.map((b) => b.id);
    expect(ids).toEqual([
      "seg-0",
      "seg-1",
      "seg-2",
      "seg-3",
      "seg-4",
      "seg-5",
      "seg-6",
      "bonus-rbc-0",
      "bonus-rbc-1",
    ]);
  });

  it("appends bonus block at the end when placement.at_end is true", () => {
    const base = createInitialQueueState(HEART_LESSON, {
      simulateProgressive: false,
    });
    const explainerEvent = HEART_EVENTS.find(
      (e): e is ExplainerReadyEvent & { at_ms: number } =>
        e.type === "explainer.ready"
    )!;
    const atEndEvent: ExplainerReadyEvent = {
      ...explainerEvent,
      job_id: "job-at-end",
      placement: {
        after_segment_id: null,
        at_end: true,
        reason: "Bonus round at end of lesson.",
      },
    };
    const next = insertBonusExplainer(base, atEndEvent, 1);
    const ids = next.blocks.map((b) => b.id);
    expect(ids.slice(-2)).toEqual(["bonus-rbc-0", "bonus-rbc-1"]);
    expect(ids.slice(0, 7)).toEqual([
      "seg-0",
      "seg-1",
      "seg-2",
      "seg-3",
      "seg-4",
      "seg-5",
      "seg-6",
    ]);
    expect(next.pendingToast?.placedAtEnd).toBe(true);
  });

  it("interpolates logarithmic scale labels across orders of magnitude", () => {
    expect(interpolateScaleLabel("1.7 m", "12 cm", 0)).toBe("1.7 m");
    expect(interpolateScaleLabel("1.7 m", "12 cm", 1)).toBe("12 cm");
    expect(interpolateScaleLabel("1 µm", "1.5 nm", 1)).toBe("1.5 nm");
  });

  it("never shrinks queue length to partial segments while building and blocks finish until lesson.ready (#136)", () => {
    const partialBuilding: LessonResponse = {
      ...HEART_LESSON,
      status: "building",
      scenes: HEART_LESSON.scenes,
      segments: HEART_LESSON.segments.slice(0, 2),
    };

    const q = createInitialQueueState(partialBuilding, {
      simulateProgressive: false,
    });
    expect(q.blocks.length).toBeGreaterThanOrEqual(6);
    expect(q.lessonReady).toBe(false);
    expect(canFinishLessonQueue(q, -1)).toBe(false);

    const readyQ = applyRealtimeEvent(
      q,
      {
        type: "lesson.ready",
        lesson_id: partialBuilding.id,
        segments_count: 2,
      },
      1
    );
    expect(readyQ.lessonReady).toBe(true);
    expect(canFinishLessonQueue(readyQ, -1)).toBe(true);
  });
});

describe("components/player/svg-stage (draw-on & camera zoom)", () => {
  it("mounts sanitized SVG, strips background rect, reveals draw progress, and zooms on anchor", () => {
    const layer = document.createElement("div");
    document.body.appendChild(layer);

    const rt = mountSceneSvg(FIXTURE_SVG, "/fixtures/heart/b1-body.svg", layer, {
      targetPartSlug: "heart",
      hasDiveDoor: true,
    });

    expect(rt.svg.querySelector('[data-role="background"]')).toBeNull();
    expect(rt.door?.slug).toBe("heart");
    expect(rt.anchor).toEqual({ x: 150, y: 140 });

    applyDrawProgress(rt, 0.5, null);
    expect(rt.p).toBe(0.5);
    applyDrawProgress(rt, 1, null);
    expect(rt.p).toBe(1);

    applyCameraZoom(rt, 2);
    expect(rt.z).toBe(2);
    expect(rt.svg.getAttribute("viewBox")).toContain("320 180");

    layer.remove();
  });

  it("computes camera frame from drawing + label boxes (with padding) and keeps drift inside that box across all heart scenes", () => {
    const layer = document.createElement("div");
    document.body.appendChild(layer);

    // 1. Tight authored viewBox where left & right labels extend outside the drawing box
    const tightLabelSvg = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="-140 -120 280 240">
        <rect x="-140" y="-120" width="280" height="240" fill="#ffffff" data-role="background"/>
        <g data-part="myocardium">
          <rect x="-90" y="-60" width="180" height="120" fill="#d9d9d9" stroke="#000000" stroke-width="1.5"/>
        </g>
        <g data-label="coronary-artery">
          <circle cx="-70" cy="-40" r="2" fill="#000000"/>
          <line x1="-110" y1="-55" x2="-70" y2="-40" stroke="#000000"/>
          <text x="-116" y="-51" font-size="13" text-anchor="end">Coronary artery</text>
        </g>
        <g data-label="myocardium">
          <circle cx="80" cy="25" r="2" fill="#000000"/>
          <line x1="115" y1="20" x2="80" y2="25" stroke="#000000"/>
          <text x="120" y="24" font-size="13">Epicardium (visceral layer)</text>
        </g>
      </svg>`;

    const tightRt = mountSceneSvg(tightLabelSvg, "/test/tight.svg", layer, {
      targetPartSlug: "myocardium",
      hasDiveDoor: true,
    });

    // Camera frame expands beyond [-140..140] to fit both left & right labels with padding
    const [x0, y0, w0, h0] = tightRt.vb0;
    expect(x0).toBeLessThan(tightRt.contentBox.x - 10);
    expect(x0 + w0).toBeGreaterThan(tightRt.contentBox.x2 + 10);
    expect(y0).toBeLessThan(tightRt.contentBox.y - 10);
    expect(y0 + h0).toBeGreaterThan(tightRt.contentBox.y2 + 10);

    // Gentle push (1.22) stays inside vb0 AND keeps all labels inside the active viewBox
    applyCameraDrift(tightRt, DEFAULT_DRIFT_ZOOM);
    const [dvx, dvy, dvw, dvh] = tightRt.currentVb;
    expect(dvx).toBeGreaterThanOrEqual(x0 - 1e-6);
    expect(dvx + dvw).toBeLessThanOrEqual(x0 + w0 + 1e-6);
    expect(dvy).toBeGreaterThanOrEqual(y0 - 1e-6);
    expect(dvy + dvh).toBeLessThanOrEqual(y0 + h0 + 1e-6);
    expect(dvx).toBeLessThanOrEqual(tightRt.contentBox.x);
    expect(dvx + dvw).toBeGreaterThanOrEqual(tightRt.contentBox.x2);
    expect(dvy).toBeLessThanOrEqual(tightRt.contentBox.y);
    expect(dvy + dvh).toBeGreaterThanOrEqual(tightRt.contentBox.y2);

    // 2. Verify every real fixture scene in /lesson/heart (including Level 3 b3-wall.svg)
    const dir = path.resolve(process.cwd(), "public/fixtures/heart");
    for (const scene of HEART_LESSON.scenes) {
      const svgUrl = scene.svg_url!;
      const svgFile = path.basename(svgUrl);
      const raw = fs.readFileSync(path.join(dir, svgFile), "utf8");
      const rt = mountSceneSvg(raw, svgUrl, layer, {
        targetPartSlug: scene.dive_into,
        hasDiveDoor: Boolean(scene.dive_into),
      });

      // Full-hold frame includes all labels + padding
      expect(rt.vb0[0]).toBeLessThan(rt.contentBox.x);
      expect(rt.vb0[0] + rt.vb0[2]).toBeGreaterThan(rt.contentBox.x2);
      expect(rt.vb0[1]).toBeLessThan(rt.contentBox.y);
      expect(rt.vb0[1] + rt.vb0[3]).toBeGreaterThan(rt.contentBox.y2);

      // Peak 1.22 drift keeps every label inside the viewBox and inside vb0
      applyCameraDrift(rt, DEFAULT_DRIFT_ZOOM);
      const [vx, vy, vw, vh] = rt.currentVb;
      expect(vx).toBeGreaterThanOrEqual(rt.vb0[0] - 1e-6);
      expect(vx + vw).toBeLessThanOrEqual(rt.vb0[0] + rt.vb0[2] + 1e-6);
      expect(vx).toBeLessThanOrEqual(rt.contentBox.x);
      expect(vx + vw).toBeGreaterThanOrEqual(rt.contentBox.x2);
      expect(vy).toBeLessThanOrEqual(rt.contentBox.y);
      expect(vy + vh).toBeGreaterThanOrEqual(rt.contentBox.y2);
    }

    layer.remove();
  });

  it("clamps paused mid-dive frames so strokes, labels, and the target part remain visible", () => {
    const layer = document.createElement("div");
    document.body.appendChild(layer);

    const wallPath = path.resolve(
      process.cwd(),
      "public/fixtures/heart/b3-wall.svg"
    );
    const wallRaw = fs.readFileSync(wallPath, "utf8");
    const rt = mountSceneSvg(wallRaw, "/fixtures/heart/b3-wall.svg", layer, {
      targetPartSlug: "myocardium",
      hasDiveDoor: true,
      alreadyDrawn: true,
    });
    applyCameraDrift(rt, DEFAULT_DRIFT_ZOOM);
    const fromVb = [...rt.currentVb] as [number, number, number, number];
    const fromZ = rt.z;

    // Active late dive (u = 0.88): zoomed to 70x with faded strokes & labels
    const activeLate = applyDiveFrame(rt, fromVb, fromZ, 0.88, {
      paused: false,
    });
    expect(activeLate.z).toBeGreaterThan(50);
    expect(Number(rt.svg.style.strokeOpacity)).toBeLessThan(0.1);

    // Pausing at that exact moment rewinds/clamps to a readable frame showing the part
    const stabilized = applyDiveFrame(rt, fromVb, fromZ, 0.88, {
      paused: true,
    });
    expect(stabilized.u).toBeLessThanOrEqual(MAX_PAUSED_DIVE_U);
    expect(stabilized.z).toBeLessThan(2);
    expect(rt.svg.style.strokeOpacity).toBe("1");
    expect(rt.p).toBe(1);
    for (const label of rt.labels) {
      expect(label.g.style.opacity).toBe("1");
    }
    // Anchor (myocardium) sits squarely inside the stabilized viewBox
    const [vx, vy, vw, vh] = rt.currentVb;
    expect(rt.anchor.x).toBeGreaterThan(vx);
    expect(rt.anchor.x).toBeLessThan(vx + vw);
    expect(rt.anchor.y).toBeGreaterThan(vy);
    expect(rt.anchor.y).toBeLessThan(vy + vh);

    layer.remove();
  });
});

describe("Player integration (progressive events, hover pause, bonus insertion & Watch now)", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetPlayerChapters();
    usePlayerStore.getState().reset("heart");
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve()
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    globalThis.fetch = vi.fn(async () => {
      return new Response(FIXTURE_SVG, {
        status: 200,
        headers: { "Content-Type": "image/svg+xml" },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("auto-starts playback from simulated progressive events at >= 15 s, pauses on part hover (<100ms), and respects voice/quiz takeover on mouse out", async () => {
    render(<Player lessonId="heart" realtimeSpeedMultiplier={0.004} />);

    // Initially renders dark building canvas
    expect(screen.getByTestId("building-canvas")).toBeInTheDocument();
    expect(usePlayerStore.getState().status).toBe("building");

    // Once simulated events buffer >= 15 s (at ~40 ms with 0.004 multiplier), playback starts
    await waitFor(
      () => {
        expect(usePlayerStore.getState().status).toBe("playing");
      },
      { timeout: 2000 }
    );

    // Wait for sanitized SVG to mount into layer A
    const stage = screen.getByTestId("player-stage");
    await waitFor(() => {
      expect(stage.querySelector('g[data-label="heart"]')).not.toBeNull();
    });

    // Hover a named part -> highlights & pauses immediately (< 100 ms)
    const heartGroup = stage.querySelector('g[data-label="heart"]')!;
    const t0 = performance.now();
    fireEvent.pointerMove(heartGroup, { clientX: 150, clientY: 140 });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(100);
    expect(usePlayerStore.getState().status).toBe("paused");
    expect(usePlayerStore.getState().selectedPart).toBe("heart");

    // Mouse out while paused -> resumes automatically
    fireEvent.pointerLeave(stage);
    expect(usePlayerStore.getState().status).toBe("playing");

    // Hover again, then voice takes over (`listening`) -> mouse out MUST NOT resume
    fireEvent.pointerMove(heartGroup, { clientX: 150, clientY: 140 });
    expect(usePlayerStore.getState().status).toBe("paused");
    act(() => {
      usePlayerStore.getState().setStatus("listening");
    });
    fireEvent.pointerLeave(stage);
    expect(usePlayerStore.getState().status).toBe("listening");

    // Same for quiz takeover
    act(() => {
      usePlayerStore.getState().play();
    });
    fireEvent.pointerMove(heartGroup, { clientX: 150, clientY: 140 });
    expect(usePlayerStore.getState().status).toBe("paused");
    act(() => {
      usePlayerStore.getState().enterQuiz("quiz-heart-1");
    });
    fireEvent.pointerLeave(stage);
    expect(usePlayerStore.getState().status).toBe("quiz");
  });

  it("handles pointer-leave across voiceEngagement none, listening (6s grace + countdown + cancel), and engaged with fake timers (#129)", async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    try {
      render(<Player lessonId="heart" realtimeSpeedMultiplier={0.004} />);

      await act(async () => {
        vi.advanceTimersByTime(250);
      });
      await waitFor(() => {
        expect(usePlayerStore.getState().status).toBe("playing");
      });

      const stage = screen.getByTestId("player-stage");
      await waitFor(() => {
        expect(stage.querySelector('g[data-label="heart"]')).not.toBeNull();
      });

      // 1. Leave with `none` -> resumes immediately
      expect(usePlayerStore.getState().voiceEngagement).toBe("none");
      fireEvent.pointerMove(stage, { clientX: 40, clientY: 40 });
      expect(usePlayerStore.getState().status).toBe("paused");
      fireEvent.pointerLeave(stage);
      expect(usePlayerStore.getState().status).toBe("playing");
      expect(usePlayerStore.getState().hoverListenGraceMs).toBeNull();

      // Let hover re-arm
      act(() => {
        vi.advanceTimersByTime(300);
      });

      // 2. Leave with `listening` -> keeps paused for HOVER_OUT_LISTEN_GRACE_MS (6000 ms), ticks 3s/2s/1s, then resumes
      fireEvent.pointerMove(stage, { clientX: 40, clientY: 40 });
      expect(usePlayerStore.getState().status).toBe("paused");
      act(() => {
        usePlayerStore.getState().setVoiceEngagement("listening");
      });

      fireEvent.pointerLeave(stage);
      expect(usePlayerStore.getState().status).toBe("paused");
      expect(usePlayerStore.getState().hoverListenGraceMs).toBe(
        HOVER_OUT_LISTEN_GRACE_MS
      );

      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(usePlayerStore.getState().status).toBe("paused");
      expect(usePlayerStore.getState().hoverListenGraceMs).toBe(3000);

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(usePlayerStore.getState().hoverListenGraceMs).toBe(2000);

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(usePlayerStore.getState().hoverListenGraceMs).toBe(1000);

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(usePlayerStore.getState().status).toBe("playing");
      expect(usePlayerStore.getState().hoverListenGraceMs).toBeNull();

      // 3. Hovering back in cancels the grace window; `keepListening()` cancels auto-resume permanently
      act(() => {
        vi.advanceTimersByTime(300);
      });
      fireEvent.pointerMove(stage, { clientX: 40, clientY: 40 });
      act(() => {
        usePlayerStore.getState().setVoiceEngagement("listening");
      });
      fireEvent.pointerLeave(stage);
      act(() => {
        vi.advanceTimersByTime(3200);
      });
      expect(usePlayerStore.getState().hoverListenGraceMs).toBe(3000);

      // Hover back in -> grace cancelled, still paused
      fireEvent.pointerEnter(stage, { clientX: 40, clientY: 40 });
      expect(usePlayerStore.getState().hoverListenGraceMs).toBeNull();
      expect(usePlayerStore.getState().status).toBe("paused");

      // Leave again -> grace restarts -> `keepListening()` cancels auto-resume
      fireEvent.pointerLeave(stage);
      act(() => {
        vi.advanceTimersByTime(3200);
      });
      expect(usePlayerStore.getState().hoverListenGraceMs).toBe(3000);
      act(() => {
        usePlayerStore.getState().keepListening();
      });
      expect(usePlayerStore.getState().hoverListenGraceMs).toBeNull();
      act(() => {
        vi.advanceTimersByTime(20_000);
      });
      expect(usePlayerStore.getState().status).toBe("paused");

      // Space resumes even from `listening` / `answering` / pinned pause
      act(() => {
        usePlayerStore.getState().setStatus("listening");
      });
      fireEvent.keyDown(window, { code: "Space", key: " " });
      expect(usePlayerStore.getState().status).toBe("playing");

      // 4. Leave with `engaged` -> never auto-resumes
      act(() => {
        vi.advanceTimersByTime(300);
      });
      fireEvent.pointerMove(stage, { clientX: 40, clientY: 40 });
      act(() => {
        usePlayerStore.getState().setVoiceEngagement("engaged");
      });
      fireEvent.pointerLeave(stage);
      expect(usePlayerStore.getState().hoverListenGraceMs).toBeNull();
      act(() => {
        vi.advanceTimersByTime(20_000);
      });
      expect(usePlayerStore.getState().status).toBe("paused");
    } finally {
      vi.useRealTimers();
    }
  });

  it("inserts fixture explainer.ready bonus blocks on timeline, supports Watch now & return, and handles seek", async () => {
    const onSeek = vi.fn();
    const offSeek = playerEvents.on("seek", onSeek);

    render(<Player lessonId="heart" realtimeSpeedMultiplier={0.004} />);

    // Wait until fixture explainer.ready fires (~140 ms at 0.004x)
    await waitFor(
      () => {
        expect(screen.getByTestId("bonus-ready-toast")).toBeInTheDocument();
      },
      { timeout: 3000 }
    );

    // Bonus blocks are inserted on the timeline right after seg-3 with bonus styling
    const timeline = screen.getByTestId("block-timeline");
    const blockEls = Array.from(
      timeline.querySelectorAll<HTMLButtonElement>("button[data-block-id]")
    );
    const ids = blockEls.map((el) => el.dataset.blockId);
    expect(ids).toEqual([
      "seg-0",
      "seg-1",
      "seg-2",
      "seg-3",
      "bonus-rbc-0",
      "bonus-rbc-1",
      "seg-4",
      "seg-5",
      "seg-6",
    ]);
    expect(blockEls[4].dataset.blockBonus).toBe("true");
    expect(blockEls[5].dataset.blockBonus).toBe("true");

    // Clicking "Watch now" opens the short "Bonus Level" title card in branch mode
    fireEvent.click(screen.getByTestId("bonus-watch-now"));
    expect(usePlayerStore.getState().status).toBe("branch");
    expect(screen.getByTestId("bonus-title-card")).toBeInTheDocument();

    // Returning from bonus restores the lesson seamlessly
    fireEvent.click(screen.getByRole("button", { name: /return to lesson/i }));
    await waitFor(() => {
      expect(usePlayerStore.getState().status).toBe("playing");
    });

    // External seek (e.g. quiz replay) jumps cleanly to segment 1
    act(() => {
      usePlayerStore.getState().seek(7.5, 1);
    });
    expect(onSeek).toHaveBeenCalledWith({ time: 7.5, segmentIndex: 1 });
    await waitFor(() => {
      expect(usePlayerStore.getState().segmentIndex).toBe(1);
    });

    offSeek();
  });

  it("handles BroadcastChannel fixture explainer.ready with at_end=true", async () => {
    render(<Player lessonId="heart" realtimeSpeedMultiplier={0.004} />);

    await waitFor(
      () => {
        expect(usePlayerStore.getState().status).toBe("playing");
      },
      { timeout: 2000 }
    );

    const explainerFixture = HEART_EVENTS.find(
      (e): e is ExplainerReadyEvent & { at_ms: number } =>
        e.type === "explainer.ready"
    )!;

    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel("wonderdive:fixture-events");
      const atEndEvent: RealtimeEvent = {
        ...explainerFixture,
        job_id: "job-exp-end-round",
        title: "Bonus Round: Heartbeat Rhythm",
        segments: explainerFixture.segments.map((s, i) => ({
          ...s,
          id: `bonus-end-${i}`,
        })),
        placement: {
          after_segment_id: null,
          at_end: true,
          reason: "Appended at the end as a bonus round.",
        },
      };
      act(() => {
        ch.postMessage(atEndEvent);
      });
      ch.close();

      await waitFor(() => {
        const timeline = screen.getByTestId("block-timeline");
        const ids = Array.from(
          timeline.querySelectorAll<HTMLButtonElement>("button[data-block-id]")
        ).map((el) => el.dataset.blockId);
        expect(ids.slice(-2)).toEqual(["bonus-end-0", "bonus-end-1"]);
      });
    }
  });

  it("shows 'Building the next chapter… ~Ns' catch-up state when playback catches up to a building block", async () => {
    render(<Player lessonId="heart" realtimeSpeedMultiplier={0.05} />);

    // Wait until seg-0 and seg-1 are ready (~490 ms at 0.05x) while seg-2 is still building
    await waitFor(
      () => {
        expect(usePlayerStore.getState().status).toBe("playing");
      },
      { timeout: 3000 }
    );

    // Seek directly to seg-2 while it is not ready yet
    act(() => {
      usePlayerStore.getState().seek(16.4, 2);
    });

    await waitFor(() => {
      expect(screen.getByTestId("drawing-next-state")).toHaveTextContent(
        /building the next chapter…\s*~\d+s/i
      );
      expect(screen.getByTestId("waiting-next-spinner")).toBeInTheDocument();
    });
  });

  it("never ends early after early blocks while lesson is still building; waits in 'Building the next chapter… ~Ns' and finishes only after lesson.ready (#136)", async () => {
    let nowMs = 1000;
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafCallbacks.delete(id);
    });

    const stepFrames = (count: number, stepMs = 100) => {
      for (let i = 0; i < count; i++) {
        nowMs += stepMs;
        const batch = Array.from(rafCallbacks.entries());
        rafCallbacks.clear();
        for (const [, cb] of batch) {
          cb(nowMs);
        }
      }
    };

    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");

    const shortSeg0 = {
      ...HEART_LESSON.segments[0]!,
      duration_ms: 900,
      camera: { hold: "full" as const, dive_at_end: false },
    };
    const shortSeg1 = {
      ...HEART_LESSON.segments[1]!,
      duration_ms: 900,
      camera: { hold: "full" as const, dive_at_end: false },
    };
    const shortSeg2 = {
      ...HEART_LESSON.segments[2]!,
      duration_ms: 900,
      camera: { hold: "full" as const, dive_at_end: false },
    };

    let currentLesson: LessonResponse = {
      ...HEART_LESSON,
      id: "live-never-end-early",
      status: "building",
      checkpoints: [],
      scenes: HEART_LESSON.scenes.slice(0, 3),
      segments: [shortSeg0, shortSeg1],
    };

    const baseEpoch = 1_700_000_000_000;
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.endsWith(".svg")) {
        return new Response(FIXTURE_SVG, {
          status: 200,
          headers: { "Content-Type": "image/svg+xml" },
        });
      }
      if (url.endsWith("/build")) {
        return new Response(
          JSON.stringify({
            lesson_id: "live-never-end-early",
            status: currentLesson.status,
            job_active: currentLesson.status !== "ready",
            started_at: baseEpoch,
            blocks_started_at: baseEpoch + 1000,
            planned_total: 3,
            blocks: currentLesson.segments.map((seg, i) => ({
              idx: i,
              scene: seg.scene,
              status: "ready",
              duration_ms: seg.duration_ms,
              started_at: baseEpoch + 1000 + i * 6000,
              ready_at: baseEpoch + 7000 + i * 6000,
            })),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify(currentLesson), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      render(
        <Player
          lessonId="live-never-end-early"
          bufferThresholdMs={1000}
        />
      );

      await waitFor(() => {
        expect(usePlayerStore.getState().status).toBe("playing");
      });

      // Wait until stage SVG mounts so enterBlock finished async setup, then advance frames
      const stage = screen.getByTestId("player-stage");
      await waitFor(() => {
        expect(stage.querySelector("svg")).not.toBeNull();
      });

      // Play all the way through block 0 and block 1 while block 2 is still building
      // (RAF clamps dt <= 50ms and enforces min draw+hold duration, so 90 x 45ms = ~4.05s)
      act(() => {
        stepFrames(90, 45);
      });
      await waitFor(() => {
        expect(usePlayerStore.getState().segmentIndex).toBe(1);
      });

      // Wait for block 1's async enterBlock SVG mount, then advance past block 1
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      act(() => {
        stepFrames(90, 45);
      });

      // Must wait in "Building the next chapter… ~Ns", NEVER status="ended"!
      await waitFor(() => {
        expect(screen.getByTestId("drawing-next-state")).toHaveTextContent(
          /building the next chapter…\s*~\d+s/i
        );
      });
      expect(usePlayerStore.getState().status).not.toBe("ended");
      expect(screen.queryByTestId("lesson-ended-overlay")).not.toBeInTheDocument();

      // Now block 2 and lesson.ready complete on the backend; trigger poll/realtime
      currentLesson = {
        ...currentLesson,
        status: "ready",
        segments: [shortSeg0, shortSeg1, shortSeg2],
      };

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 2600));
      });

      // Automatically resumes into block 2 and clears waiting banner
      await waitFor(() => {
        expect(usePlayerStore.getState().segmentIndex).toBe(2);
        expect(screen.queryByTestId("drawing-next-state")).not.toBeInTheDocument();
      });

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      // Play through final block 2 -> NOW lesson is ready & last block played -> status="ended"
      act(() => {
        stepFrames(90, 45);
      });
      await waitFor(() => {
        expect(usePlayerStore.getState().status).toBe("ended");
        expect(screen.getByTestId("lesson-ended-overlay")).toBeInTheDocument();
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never shows an empty frame when a checkpoint or pause triggers mid-dive", async () => {
    let nowMs = 1000;
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafCallbacks.delete(id);
    });

    const stepFrames = (count: number, stepMs = 45) => {
      for (let i = 0; i < count; i++) {
        nowMs += stepMs;
        const batch = Array.from(rafCallbacks.entries());
        rafCallbacks.clear();
        for (const [, cb] of batch) {
          cb(nowMs);
        }
      }
    };

    render(<Player lessonId="heart" realtimeSpeedMultiplier={0.002} />);

    await waitFor(
      () => {
        expect(usePlayerStore.getState().status).toBe("playing");
      },
      { timeout: 2000 }
    );

    const stage = screen.getByTestId("player-stage");
    await waitFor(() => {
      expect(stage.querySelector('g[data-label="heart"]')).not.toBeNull();
    });

    // Start diving into the next level
    const diveBtn = screen.getByRole("button", { name: /dive next level/i });
    await waitFor(() => {
      expect(diveBtn).not.toBeDisabled();
    });
    fireEvent.click(diveBtn);
    expect(usePlayerStore.getState().status).toBe("diving");

    // Advance ~2.43 s into the 2.8 s dive (u ≈ 0.87, deep inside the 70x blank-fill zone)
    act(() => {
      stepFrames(54, 45);
    });

    const svgBeforePause = stage.querySelector("svg")!;
    expect(Number(svgBeforePause.style.strokeOpacity)).toBeLessThan(0.1);

    // Trigger a Boss Checkpoint mid-dive -> stage must restore a clear, non-empty frame showing the part
    act(() => {
      usePlayerStore.getState().enterQuiz("quiz-heart-1");
    });

    expect(usePlayerStore.getState().status).toBe("quiz");
    const svgDuringQuiz = stage.querySelector("svg")!;
    expect(svgDuringQuiz).not.toBeNull();
    expect(svgDuringQuiz.style.strokeOpacity).toBe("1");

    const heartLabel = svgDuringQuiz.querySelector(
      'g[data-label="heart"]'
    ) as SVGGElement | null;
    expect(heartLabel).not.toBeNull();
    expect(heartLabel!.style.opacity).toBe("1");

    const vb = svgDuringQuiz
      .getAttribute("viewBox")!
      .trim()
      .split(/\s+/)
      .map(Number);
    // Zoomed viewBox still frames a substantial part of the scene (not a 9px 70x blank patch)
    expect(vb[2]).toBeGreaterThan(300);
    expect(vb[3]).toBeGreaterThan(180);
    // Heart anchor (150, 140) stays clearly inside the visible viewBox
    expect(150).toBeGreaterThan(vb[0]);
    expect(150).toBeLessThan(vb[0] + vb[2]);
    expect(140).toBeGreaterThan(vb[1]);
    expect(140).toBeLessThan(vb[1] + vb[3]);
    // HUD scale matches the visible scene ("1.7 m"), not the next scene's scale prematurely
    expect(usePlayerStore.getState().scaleLabel).toBe("1.7 m");

    // Passing the checkpoint resumes the dive cleanly without losing the frame
    act(() => {
      usePlayerStore.getState().exitQuiz({ correct: true, pointsDelta: 10 });
    });
    expect(usePlayerStore.getState().status).toBe("diving");
  });

  it("hides the built-in control row when showControls={false} while keeping Space and ArrowRight keyboard shortcuts active", async () => {
    const { rerender } = render(
      <Player lessonId="heart" realtimeSpeedMultiplier={0.002} />
    );

    // Default showControls=true renders transport buttons + hint
    expect(screen.getByTestId("player-controls")).toBeInTheDocument();
    expect(screen.getByText(/hover stage to pause/i)).toBeInTheDocument();

    await waitFor(
      () => {
        expect(usePlayerStore.getState().status).toBe("playing");
      },
      { timeout: 2000 }
    );

    // Hiding controls removes the row + hint text from the DOM
    rerender(
      <Player
        lessonId="heart"
        showControls={false}
        realtimeSpeedMultiplier={0.002}
      />
    );
    expect(screen.queryByTestId("player-controls")).toBeNull();
    expect(screen.queryByRole("button", { name: /dive next level/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /unmute|audio on/i })).toBeNull();
    expect(screen.queryByText(/hover stage to pause/i)).toBeNull();

    // Keyboard shortcuts remain active: Space pauses and resumes, ArrowRight dives
    fireEvent.keyDown(window, { code: "Space", key: " " });
    expect(usePlayerStore.getState().status).toBe("paused");

    fireEvent.keyDown(window, { code: "Space", key: " " });
    expect(usePlayerStore.getState().status).toBe("playing");

    await waitFor(() => {
      const seg1 = document.querySelector(
        '[data-testid="block-timeline"] button[data-block-id="seg-1"]'
      );
      expect(seg1?.getAttribute("data-block-status")).toBe("ready");
    });

    fireEvent.keyDown(window, { code: "ArrowRight", key: "ArrowRight" });
    await waitFor(() => {
      expect(["diving", "playing"]).toContain(usePlayerStore.getState().status);
    });
  });

  it("exposes chapters (title, scale, startMs, currentIndex) and jumpToChapter(i) via usePlayerChapters()", async () => {
    const pureChapters = buildPlayerChapters(HEART_LESSON, null);
    expect(pureChapters.map((c) => ({ title: c.title, scale: c.scale, startMs: c.startMs }))).toEqual([
      { title: "Human circulatory system", scale: "1.7 m", startMs: 0 },
      { title: "The human heart", scale: "12 cm", startMs: 7498 },
      { title: "Layers of the heart wall", scale: "2 cm", startMs: 16368 },
      { title: "Cardiac muscle cell", scale: "100 µm", startMs: 25124 },
      { title: "Mitochondrion", scale: "1 µm", startMs: 34093 },
      { title: "ATP molecule", scale: "1.5 nm", startMs: 43747 },
    ]);

    function SiblingChaptersPanel() {
      const { chapters, currentIndex, jumpToChapter } = usePlayerChapters();
      return (
        <nav data-testid="chapters-panel" data-current-index={currentIndex}>
          {chapters.map((ch) => (
            <button
              key={ch.sceneIdx}
              type="button"
              data-testid={`chapter-btn-${ch.index}`}
              onClick={() => jumpToChapter(ch.index)}
            >
              {ch.title} · {ch.scale} · {ch.startMs}
            </button>
          ))}
        </nav>
      );
    }

    const onSeek = vi.fn();
    const offSeek = playerEvents.on("seek", onSeek);

    render(
      <>
        <SiblingChaptersPanel />
        <Player
          lessonId="heart"
          showControls={false}
          realtimeSpeedMultiplier={0.002}
        />
      </>
    );

    await waitFor(
      () => {
        expect(screen.getByTestId("chapter-btn-2")).toHaveTextContent(
          "Layers of the heart wall · 2 cm · 16368"
        );
      },
      { timeout: 2000 }
    );

    expect(screen.getByTestId("chapters-panel")).toHaveAttribute(
      "data-current-index",
      "0"
    );

    // Wait until seg-2 is ready, then jump to chapter 2 (Level 3: Layers of the heart wall)
    await waitFor(() => {
      const seg2 = document.querySelector(
        '[data-testid="block-timeline"] button[data-block-id="seg-2"]'
      );
      expect(seg2?.getAttribute("data-block-status")).toBe("ready");
    });

    fireEvent.click(screen.getByTestId("chapter-btn-2"));

    expect(onSeek).toHaveBeenCalledWith({ time: 16.368, segmentIndex: 2 });
    await waitFor(() => {
      expect(usePlayerStore.getState().sceneIndex).toBe(2);
      expect(usePlayerStore.getState().scaleLabel).toBe("2 cm");
      expect(screen.getByTestId("chapters-panel")).toHaveAttribute(
        "data-current-index",
        "2"
      );
    });

    offSeek();
  });

  it("splits narrations into <=2-line subtitle cues and highlights the current spoken word in theatre accent", async () => {
    for (const seg of HEART_LESSON.segments) {
      const cues = buildSubtitleCues(seg);
      expect(cues.length).toBeGreaterThanOrEqual(1);
      for (const cue of cues) {
        expect(cue.words.length).toBeLessThanOrEqual(MAX_SUBTITLE_WORDS);
        expect(cue.text.length).toBeLessThanOrEqual(MAX_SUBTITLE_CHARS);
      }
    }

    const seg0Cues = buildSubtitleCues(HEART_LESSON.segments[0]);
    expect(seg0Cues.map((c) => c.text)).toEqual([
      "Rivers of blood race constantly through your body to keep every cell alive.",
      "Let's dive straight into the engine driving it all: your heart.",
    ]);
    // At 1200ms ("constantly" starts at 1082ms), cue 0 is active and word 4 ("constantly") is highlighted
    expect(getActiveSubtitleState(seg0Cues, 1200)).toEqual({
      activeCueIndex: 0,
      activeWordIndex: 4,
    });
    // At 5500ms ("engine" starts at 5354ms), cue 1 is active and word 18 ("engine") is highlighted
    expect(getActiveSubtitleState(seg0Cues, 5500)).toEqual({
      activeCueIndex: 1,
      activeWordIndex: 18,
    });

    render(<Player lessonId="heart" realtimeSpeedMultiplier={0.002} />);

    await waitFor(
      () => {
        expect(screen.getByTestId("player-captions")).toBeInTheDocument();
      },
      { timeout: 2000 }
    );

    const captionPill = screen.getByTestId("player-captions");
    const activeCues = captionPill.querySelectorAll('p[data-cue-active="true"]');
    expect(activeCues.length).toBe(1);
    const currentWords = captionPill.querySelectorAll('span[data-current="true"]');
    expect(currentWords.length).toBe(1);
  });

  it("defers verified animation hot-swaps until the next segment boundary — never mid-sentence (#107 Goal 3)", async () => {
    // 1. Pure queue state machine check
    const initial = createInitialQueueState(HEART_LESSON, {
      simulateProgressive: false,
    });
    expect(initial.blocks[0]!.manifest?.animation_code).toBeNull();

    const verifiedHotSwap0 = {
      ...HEART_LESSON.segments[0]!,
      animation_code: "api.loop((t) => api.set(api.root, { y: api.wave(t, 2) }));",
      animation: {
        status: "verified",
        model: "gemini-4-carbon",
        sandbox_ms: 118,
        checks_passed: 6,
      },
    } as unknown as (typeof HEART_LESSON.segments)[0];

    const verifiedHotSwap1 = {
      ...HEART_LESSON.segments[1]!,
      animation_code: "api.loop((t) => api.set(api.root, { scale: 1 + 0.03 * api.wave(t, 1.5) }));",
      animation: {
        status: "verified",
        model: "gemini-4-carbon",
        sandbox_ms: 132,
        checks_passed: 7,
      },
    } as unknown as (typeof HEART_LESSON.segments)[1];

    // While block 0 is actively playing mid-sentence (`isPlayingActiveBlock: true`),
    // block 0's live manifest stays untouched and queues into `deferredHotSwaps`
    const midSentence = applyRealtimeEvent(
      initial,
      { type: "segment.ready", idx: 0, manifest: verifiedHotSwap0 },
      0,
      { isPlayingActiveBlock: true }
    );
    expect(midSentence.blocks[0]!.manifest?.animation_code).toBeNull();
    expect(midSentence.deferredHotSwaps["seg-0"]?.animation_code).toContain(
      "api.loop"
    );

    // Upcoming block 1 is NOT active, so its hot-swap prepares immediately for the boundary
    const withNextReady = applyRealtimeEvent(
      midSentence,
      { type: "segment.ready", idx: 1, manifest: verifiedHotSwap1 },
      0,
      { isPlayingActiveBlock: true }
    );
    expect(withNextReady.blocks[0]!.manifest?.animation_code).toBeNull();
    expect(withNextReady.blocks[1]!.manifest?.animation_code).toContain(
      "api.loop"
    );

    // At the segment boundary, `flushDeferredHotSwaps` promotes block 0 cleanly
    const flushed = flushDeferredHotSwaps(withNextReady);
    expect(flushed.swappedKeys).toEqual(["seg-0"]);
    expect(flushed.state.deferredHotSwaps).toEqual({});
    expect(flushed.state.blocks[0]!.manifest?.animation_code).toContain(
      "api.loop"
    );

    // 2. Live Player check: mid-sentence BroadcastChannel hot-swap waits until next segment boundary
    resetPlateProofStore();
    render(<Player lessonId="heart" realtimeSpeedMultiplier={0.002} />);

    // Wait until initial fixture replay finishes (seg-6 ready) while Player is still narrating seg-0
    await waitFor(
      () => {
        expect(usePlayerStore.getState().status).toBe("playing");
        const seg6 = document.querySelector(
          '[data-testid="block-timeline"] button[data-block-id="seg-6"]'
        );
        expect(seg6?.getAttribute("data-block-status")).toBe("ready");
      },
      { timeout: 2000 }
    );
    expect(usePlayerStore.getState().segmentIndex).toBe(0);
    expect(usePlateProofStore.getState().snapshot?.provenance.status).toBe(
      "none"
    );

    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel("wonderdive:fixture-events");
      act(() => {
        ch.postMessage({
          type: "segment.ready",
          idx: 0,
          manifest: verifiedHotSwap0,
        } satisfies RealtimeEvent);
        ch.postMessage({
          type: "segment.ready",
          idx: 1,
          manifest: verifiedHotSwap1,
        } satisfies RealtimeEvent);
      });

      // Allow macrotask delivery on BroadcastChannel into Player's realtime listener
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      ch.close();

      // Still mid-sentence in seg-0 -> MUST NOT hot-swap seg-0 mid-sentence
      expect(usePlayerStore.getState().segmentIndex).toBe(0);
      expect(usePlateProofStore.getState().snapshot?.provenance.status).toBe(
        "none"
      );

      // Advance to the next segment boundary (seg-1) -> verified animation is now live!
      act(() => {
        usePlayerStore.getState().seek(7.5, 1);
      });
      await waitFor(() => {
        expect(usePlayerStore.getState().segmentIndex).toBe(1);
        expect(usePlateProofStore.getState().snapshot?.provenance.status).toBe(
          "verified"
        );
      });

      // Seeking back to seg-0 (another segment boundary) now shows seg-0's flushed verified animation too
      act(() => {
        usePlayerStore.getState().seek(0, 0);
      });
      await waitFor(() => {
        expect(usePlayerStore.getState().segmentIndex).toBe(0);
        expect(usePlateProofStore.getState().snapshot?.provenance.status).toBe(
          "verified"
        );
      });
    }
  });
});

describe("components/player/camera-transitions (#107 Goal 4)", () => {
  it("supports zoom_dive, step_reveal, morph, pan, fade (default) and falls back to step_reveal for lines, labels, equations, or targets < 4% of stage", () => {
    const layer = document.createElement("div");
    const layer2 = document.createElement("div");
    document.body.append(layer, layer2);

    const mixedSvg = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 600">
        <g data-part="chamber">
          <rect x="200" y="140" width="240" height="180" fill="#e84b4b" />
        </g>
        <g data-part="thin-bar">
          <rect x="520" y="120" width="28" height="220" fill="#d9d9d9" />
        </g>
        <g data-part="thin-row">
          <rect x="120" y="420" width="320" height="18" fill="#d9d9d9" />
        </g>
        <g data-part="axis-line">
          <line x1="80" y1="500" x2="900" y2="500" stroke="#1b1b1b" stroke-width="4" />
        </g>
        <g data-part="wave-stroke">
          <polyline points="100,80 220,40 340,110 460,50" fill="none" stroke="#1b1b1b" stroke-width="3" />
        </g>
        <g data-part="energy-formula">
          <rect x="600" y="200" width="200" height="90" fill="#fffdf4" />
          <text x="620" y="255">E = mc²</text>
        </g>
        <g data-label="chamber">
          <circle cx="320" cy="230" r="3" />
          <text x="340" y="234">Chamber</text>
        </g>
        <g data-label="only-a-label">
          <circle cx="700" cy="100" r="3" />
          <text x="712" y="104">Caption label</text>
        </g>
        <g data-label="thin-bar">
          <circle cx="534" cy="230" r="3" />
          <text x="550" y="234">Thin bar</text>
        </g>
      </svg>`;

    const rt = mountSceneSvg(mixedSvg, "/test/mixed.svg", layer, {
      alreadyDrawn: true,
    });

    // 1. Default transition when omitted & dive_at_end=false is `fade`
    expect(
      resolveEffectiveCameraTransition(rt, {
        hold: "full",
        dive_at_end: false,
      }).effective
    ).toBe("fade");

    // 2. Explicit `morph`, `pan`, `step_reveal`, `fade`
    for (const mode of ["morph", "pan", "step_reveal", "fade"] as const) {
      const res = resolveEffectiveCameraTransition(rt, {
        hold: "full",
        dive_at_end: false,
        transition: mode,
      });
      expect(res.effective).toBe(mode);
      expect(res.fellBackToStepReveal).toBe(false);
    }

    // 3. `zoom_dive` on a 2D filled part >= 4% (`240/1000 = 24%`, `180/600 = 30%`) succeeds
    const validZoom = resolveEffectiveCameraTransition(rt, {
      hold: "part",
      push_to: "part:chamber",
      dive_at_end: true,
      transition: "zoom_dive",
    });
    expect(validZoom.effective).toBe("zoom_dive");
    expect(validZoom.fellBackToStepReveal).toBe(false);
    expect(
      canPushCameraTowardTarget(rt, {
        hold: "part",
        push_to: "part:chamber",
        dive_at_end: true,
        zoom: 1.3,
      })
    ).toBe(true);

    // 4. Thin width (`28 / 1000 = 2.8% < 4%`) -> falls back to `step_reveal` and blocks zoom push
    const thinW = evaluateZoomTarget(rt, "part:thin-bar");
    expect(thinW.canZoom).toBe(false);
    expect(thinW.reason).toBe("thin_bbox");
    const thinWRes = resolveEffectiveCameraTransition(rt, {
      hold: "tight",
      push_to: "part:thin-bar",
      dive_at_end: true,
      transition: "zoom_dive",
    });
    expect(thinWRes.effective).toBe("step_reveal");
    expect(thinWRes.fellBackToStepReveal).toBe(true);
    expect(
      canPushCameraTowardTarget(rt, {
        hold: "tight",
        push_to: "part:thin-bar",
        dive_at_end: false,
        zoom: 2.0,
      })
    ).toBe(false);

    // 5. Thin height (`18 / 600 = 3.0% < 4%`) -> falls back to `step_reveal`
    const thinH = evaluateZoomTarget(rt, "part:thin-row");
    expect(thinH.canZoom).toBe(false);
    expect(thinH.reason).toBe("thin_bbox");

    // 6. Line / unclosed stroke-only polyline -> rejected, falls back to `step_reveal`
    expect(evaluateZoomTarget(rt, "part:axis-line").canZoom).toBe(false);
    expect(evaluateZoomTarget(rt, "part:wave-stroke").reason).toBe(
      "line_or_stroke_only"
    );

    // 7. Label-only target (no artwork group) -> rejected, falls back to `step_reveal`
    const labelOnly = evaluateZoomTarget(rt, "part:only-a-label");
    expect(labelOnly.canZoom).toBe(false);
    expect(labelOnly.reason).toBe("label_only");

    // 8. Equation / formula target -> rejected even if wrapped in a wide box
    const eqEval = evaluateZoomTarget(rt, "part:energy-formula");
    expect(eqEval.canZoom).toBe(false);
    expect(eqEval.reason).toBe("semantic_non_area");

    // 9. `step_reveal` highlights labels in reading order while keeping camera z = 1
    applyCameraZoom(rt, 1.8);
    const step0 = applyStepRevealProgress(rt, 0.1, "wd-cue");
    expect(rt.z).toBe(1);
    expect(step0).toBeGreaterThanOrEqual(0);
    expect(
      rt.svg.querySelectorAll('[data-step-reveal-active="true"]').length
    ).toBe(1);

    // 10. `pan`, `morph`, `fade` frame helpers update viewBox / layer styles deterministically
    applyCameraPan(rt, 0.5);
    expect(rt.currentVb[2]).toBeLessThanOrEqual(rt.vb0[2]);

    applyLayerTransitionFrame("morph", layer, layer2, 0.5);
    expect(layer.style.transform).toContain("scale(");
    expect(layer2.style.transform).toContain("scale(");

    applyLayerTransitionFrame("pan", layer, layer2, 0.5);
    expect(layer.style.transform).toContain("translateX(");
    expect(layer2.style.transform).toContain("translateX(");

    applyLayerTransitionFrame("fade", layer, layer2, 1);
    expect(Number.parseFloat(layer.style.opacity)).toBe(0);
    expect(Number.parseFloat(layer2.style.opacity)).toBe(1);

    layer.remove();
    layer2.remove();
  });
});

