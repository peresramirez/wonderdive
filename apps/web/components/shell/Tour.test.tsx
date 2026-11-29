import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaySharedLesson } from "@/app/play/[slug]/PlaySharedLesson";
import { clearJoinedSessions } from "@/components/leaderboard/session";
import { resetAuthSessionState } from "@/lib/auth";
import { resetFlagsCache } from "@/lib/flags";
import { usePlayerStore } from "@/lib/player-store";
import { TOUR_STORAGE_KEY, useSessionStore } from "@/lib/session-store";
import { TopBar } from "./TopBar";
import { Tour } from "./Tour";

interface RectInit {
  left: number;
  top: number;
  width: number;
  height: number;
}

function makeDomRect({ left, top, width, height }: RectInit): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

function mockElementRect(el: Element, rect: RectInit): void {
  vi.spyOn(el, "getBoundingClientRect").mockImplementation(() =>
    makeDomRect(rect)
  );
}

describe("Spotlight Tour & useSpotlight (Issue #83)", () => {
  const originalInnerWidth = window.innerWidth;
  const originalInnerHeight = window.innerHeight;
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    window.localStorage.clear();
    useSessionStore.getState().resetSession();
    usePlayerStore.getState().reset("heart");

    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, "innerHeight", {
      value: 900,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(window, "innerWidth", {
      value: originalInnerWidth,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, "innerHeight", {
      value: originalInnerHeight,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, "matchMedia", {
      value: originalMatchMedia,
      configurable: true,
      writable: true,
    });
  });

  it("anchors all 4 steps to their data-tour zones, pulses a sample stage part on step 2, cuts out checkpoint + XP on step 4, and places an arrow tooltip next to each target", () => {
    const { container } = render(
      <div>
        {/* TopBar XP anchor */}
        <div data-testid="anchor-xp" data-tour="xp">
          0 XP
        </div>

        {/* ChaptersStrip checkpoint & dive anchors */}
        <button type="button" data-testid="anchor-checkpoint" data-tour="checkpoint">
          Q1 +10
        </button>

        {/* Stage with a labelled SVG part */}
        <div data-testid="anchor-stage" data-tour="stage">
          <svg viewBox="0 0 640 360">
            <g data-testid="svg-part-heart" data-label="heart">
              <circle cx="320" cy="180" r="6" />
              <text x="332" y="184">
                Heart
              </text>
            </g>
          </svg>
        </div>

        {/* Part card Dive-in CTA */}
        <button type="button" data-testid="anchor-part-dive" data-tour="part-dive">
          Dive in ↓
        </button>

        {/* Sidebar Controls Play CTA (no stage Play button) */}
        <button
          type="button"
          data-testid="anchor-controls-play"
          data-tour="controls-play"
        >
          ▶ Play
        </button>

        {/* Legacy stage attributes ignored by tour Step 1 (#165) */}
        <div data-testid="legacy-stage-play" data-tour="play" />
        <div data-testid="legacy-start-gate" data-tour="start-gate" />

        <Tour />
      </div>
    );

    mockElementRect(screen.getByTestId("anchor-controls-play"), {
      left: 1164,
      top: 158,
      width: 260,
      height: 40,
    });
    mockElementRect(screen.getByTestId("legacy-stage-play"), {
      left: 500,
      top: 680,
      width: 156,
      height: 44,
    });
    mockElementRect(screen.getByTestId("legacy-start-gate"), {
      left: 16,
      top: 140,
      width: 1120,
      height: 630,
    });
    mockElementRect(screen.getByTestId("anchor-stage"), {
      left: 16,
      top: 140,
      width: 1120,
      height: 630,
    });
    mockElementRect(screen.getByTestId("svg-part-heart"), {
      left: 480,
      top: 410,
      width: 96,
      height: 36,
    });
    mockElementRect(screen.getByTestId("anchor-part-dive"), {
      left: 620,
      top: 440,
      width: 120,
      height: 34,
    });
    mockElementRect(screen.getByTestId("anchor-checkpoint"), {
      left: 880,
      top: 54,
      width: 82,
      height: 28,
    });
    mockElementRect(screen.getByTestId("anchor-xp"), {
      left: 1230,
      top: 10,
      width: 110,
      height: 32,
    });

    // Open tour at Step 1
    act(() => {
      useSessionStore.getState().hydrateTourDone();
    });

    // Step 1: Sidebar ▶ Play anchored to the left of ControlsPanel with rightward arrow
    const tooltip = screen.getByTestId("lesson-tour");
    expect(tooltip).toHaveAttribute("data-tour-step", "1");
    expect(tooltip).toHaveAttribute("data-tour-anchor", "controls-play");
    expect(tooltip).toHaveAttribute("data-fallback", "false");
    expect(tooltip).toHaveAttribute("data-placement", "left");
    expect(screen.getByTestId("tour-arrow")).toHaveAttribute(
      "data-arrow-side",
      "right"
    );

    const step1Holes = screen.getAllByTestId("tour-cutout-hole");
    expect(step1Holes).toHaveLength(1);
    expect(step1Holes[0]).toHaveAttribute("data-tour-target", "controls-play");
    expect(Number(step1Holes[0]!.getAttribute("x"))).toBe(1158);
    expect(Number(step1Holes[0]!.getAttribute("y"))).toBe(152);
    expect(screen.queryByTestId("tour-sample-part-pulse")).not.toBeInTheDocument();

    // Step 2: Stage cut out + sample SVG part ("Heart") softly pulsing + tooltip in right gutter
    fireEvent.click(screen.getByTestId("tour-next"));
    expect(tooltip).toHaveAttribute("data-tour-step", "2");
    expect(tooltip).toHaveAttribute("data-tour-anchor", "stage");
    expect(tooltip).toHaveAttribute("data-fallback", "false");
    expect(tooltip).toHaveAttribute("data-placement", "right");
    expect(screen.getByTestId("tour-arrow")).toHaveAttribute(
      "data-arrow-side",
      "left"
    );

    const samplePulse = screen.getByTestId("tour-sample-part-pulse");
    expect(samplePulse).toHaveAttribute("data-pulsing", "true");
    expect(samplePulse).toHaveTextContent(/Heart/);

    // Step 3: Part card's Dive in button cut out + tooltip to the left with rightward arrow
    fireEvent.click(screen.getByTestId("tour-next"));
    expect(tooltip).toHaveAttribute("data-tour-step", "3");
    expect(tooltip).toHaveAttribute("data-tour-anchor", "part-dive");
    expect(tooltip).toHaveAttribute("data-placement", "left");
    expect(screen.getByTestId("tour-arrow")).toHaveAttribute(
      "data-arrow-side",
      "right"
    );
    expect(screen.queryByTestId("tour-sample-part-pulse")).not.toBeInTheDocument();

    // Step 4: Simultaneous SVG mask cutouts for BOTH Checkpoint marker AND TopBar XP!
    fireEvent.click(screen.getByTestId("tour-next"));
    expect(tooltip).toHaveAttribute("data-tour-step", "4");
    expect(tooltip).toHaveAttribute("data-tour-anchor", "checkpoint");
    expect(tooltip).toHaveAttribute("data-placement", "bottom");
    expect(screen.getByTestId("tour-arrow")).toHaveAttribute(
      "data-arrow-side",
      "top"
    );

    const step4Holes = screen.getAllByTestId("tour-cutout-hole");
    expect(step4Holes).toHaveLength(2);
    expect(step4Holes.map((h) => h.getAttribute("data-tour-target"))).toEqual([
      "checkpoint",
      "xp",
    ]);
    expect(screen.getAllByTestId("tour-spotlight-ring")).toHaveLength(2);

    // SVG mask is wired up with valid URL reference (no unescaped colons)
    const backdropMask = container.querySelector("svg mask");
    expect(backdropMask?.id).toMatch(/^tour-spotlight-mask-[a-zA-Z0-9_-]+$/);
  });

  it("falls back to a centered card without an arrow when the step's anchor is missing or off-screen", () => {
    let playRect: RectInit = {
      left: 2200, // completely off-screen horizontally (viewport width = 1440)
      top: -320, // completely off-screen vertically
      width: 140,
      height: 44,
    };

    render(
      <div>
        <button
          type="button"
          data-testid="offscreen-play"
          data-tour="controls-play"
        >
          ▶ Play
        </button>
        <Tour />
      </div>
    );

    vi.spyOn(
      screen.getByTestId("offscreen-play"),
      "getBoundingClientRect"
    ).mockImplementation(() => makeDomRect(playRect));

    act(() => {
      useSessionStore.getState().openTour(0);
    });

    const tooltip = screen.getByTestId("lesson-tour");
    expect(tooltip).toHaveAttribute("data-fallback", "true");
    expect(tooltip).toHaveAttribute("data-placement", "center");
    expect(tooltip).toHaveAttribute("data-tour-anchor", "none");
    expect(tooltip.style.left).toBe("50%");
    expect(tooltip.style.top).toBe("50%");
    expect(screen.queryByTestId("tour-arrow")).not.toBeInTheDocument();
    expect(screen.queryAllByTestId("tour-cutout-hole")).toHaveLength(0);

    // Scrolling the anchor back onto the screen dynamically restores spotlight + arrow!
    playRect = { left: 520, top: 420, width: 140, height: 44 };
    act(() => {
      fireEvent.scroll(window);
    });

    expect(tooltip).toHaveAttribute("data-fallback", "false");
    expect(tooltip).toHaveAttribute("data-tour-anchor", "controls-play");
    expect(tooltip).toHaveAttribute("data-placement", "left");
    expect(screen.getByTestId("tour-arrow")).toBeInTheDocument();
    expect(screen.getAllByTestId("tour-cutout-hole")).toHaveLength(1);
  });

  it("follows window resize and updates cutout & tooltip coordinates", () => {
    let playRect: RectInit = { left: 1160, top: 160, width: 250, height: 40 };

    render(
      <div>
        <button
          type="button"
          data-testid="resizable-play"
          data-tour="controls-play"
        >
          ▶ Play
        </button>
        <Tour />
      </div>
    );

    vi.spyOn(
      screen.getByTestId("resizable-play"),
      "getBoundingClientRect"
    ).mockImplementation(() => makeDomRect(playRect));

    act(() => {
      useSessionStore.getState().openTour(0);
    });

    const holeBefore = screen.getByTestId("tour-cutout-hole");
    expect(holeBefore).toHaveAttribute("x", "1154");
    expect(holeBefore).toHaveAttribute("y", "154");

    // Simulate viewport shrink + anchor moving near top
    Object.defineProperty(window, "innerWidth", {
      value: 768,
      configurable: true,
      writable: true,
    });
    playRect = { left: 200, top: 80, width: 140, height: 44 };

    act(() => {
      fireEvent(window, new Event("resize"));
    });

    const holeAfter = screen.getByTestId("tour-cutout-hole");
    expect(holeAfter).toHaveAttribute("x", "194");
    expect(holeAfter).toHaveAttribute("y", "74");
    // Since left=200 & top=80 has no room on left or above for tooltip, placement flips cleanly to bottom!
    expect(screen.getByTestId("lesson-tour")).toHaveAttribute(
      "data-placement",
      "bottom"
    );
    expect(screen.getByTestId("tour-arrow")).toHaveAttribute(
      "data-arrow-side",
      "top"
    );
  });

  it("supports ← / → / Esc keyboard navigation, moves focus into the tooltip, and replays from TopBar ⓘ", () => {
    render(
      <div>
        <TopBar lessonId="heart" />
        <Tour />
      </div>
    );

    const replayBtn = screen.getByTestId("topbar-tour");
    replayBtn.focus();
    expect(replayBtn).toHaveFocus();

    // Open from TopBar ⓘ -> focus moves to the tour dialog
    fireEvent.click(replayBtn);
    const tooltip = screen.getByTestId("lesson-tour");
    expect(tooltip).toHaveFocus();
    expect(tooltip).toHaveAttribute("data-tour-step", "1");

    // ArrowLeft at Step 1 stays at Step 1
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(tooltip).toHaveAttribute("data-tour-step", "1");

    // ArrowRight advances 1 -> 2 -> 3 -> 4 and stops safely at 4
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(tooltip).toHaveAttribute("data-tour-step", "2");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(tooltip).toHaveAttribute("data-tour-step", "3");

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(tooltip).toHaveAttribute("data-tour-step", "2");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(tooltip).toHaveAttribute("data-tour-step", "4");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(tooltip).toHaveAttribute("data-tour-step", "4");

    // Escape skips/closes the tour, persists localStorage, and restores focus to ⓘ
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("lesson-tour")).not.toBeInTheDocument();
    expect(window.localStorage.getItem(TOUR_STORAGE_KEY)).toBe("1");
    expect(replayBtn).toHaveFocus();
  });

  it("disables pulse and transitions when prefers-reduced-motion: reduce is active", () => {
    Object.defineProperty(window, "matchMedia", {
      value: vi.fn((query: string) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
      configurable: true,
      writable: true,
    });

    render(
      <div>
        <div data-testid="rm-stage" data-tour="stage" />
        <Tour />
      </div>
    );

    mockElementRect(screen.getByTestId("rm-stage"), {
      left: 20,
      top: 120,
      width: 960,
      height: 540,
    });

    act(() => {
      useSessionStore.getState().openTour(1); // Step 2 (stage + sample part)
    });

    const tooltip = screen.getByTestId("lesson-tour");
    expect(tooltip).toHaveAttribute("data-reduced-motion", "true");
    expect(screen.getByTestId("tour-spotlight-ring")).toHaveAttribute(
      "data-pulsing",
      "false"
    );
    expect(screen.getByTestId("tour-sample-part-pulse")).toHaveAttribute(
      "data-pulsing",
      "false"
    );
  });

  it("auto-advances from Step 1 to Step 2 when the learner clicks Play (audioUnlocked becomes true)", () => {
    render(<Tour />);

    act(() => {
      useSessionStore.getState().hydrateTourDone();
    });
    expect(screen.getByTestId("lesson-tour")).toHaveAttribute(
      "data-tour-step",
      "1"
    );

    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
    });
    expect(screen.getByTestId("lesson-tour")).toHaveAttribute(
      "data-tour-step",
      "2"
    );
  });

  it("cascades through fallback selectors (e.g. chapter-dive when no part card is open, and xp alone when checkpoint is clipped)", () => {
    render(
      <div>
        <div
          data-testid="strip-clip"
          style={{ overflowX: "auto" }}
        >
          <button
            type="button"
            data-testid="clipped-checkpoint"
            data-tour="checkpoint"
          >
            Q2 +15
          </button>
          <button
            type="button"
            data-testid="visible-chapter-dive"
            data-tour="chapter-dive"
          >
            ✦ Bonus
          </button>
        </div>
        <div data-testid="visible-xp" data-tour="xp">
          10 XP
        </div>
        <Tour />
      </div>
    );

    mockElementRect(screen.getByTestId("strip-clip"), {
      left: 40,
      top: 50,
      width: 600,
      height: 40,
    });
    // Checkpoint is scrolled beyond strip-clip's right edge (640), even though < 1440 viewport
    mockElementRect(screen.getByTestId("clipped-checkpoint"), {
      left: 720,
      top: 54,
      width: 80,
      height: 28,
    });
    mockElementRect(screen.getByTestId("visible-chapter-dive"), {
      left: 320,
      top: 54,
      width: 110,
      height: 28,
    });
    mockElementRect(screen.getByTestId("visible-xp"), {
      left: 1220,
      top: 10,
      width: 100,
      height: 32,
    });

    // Step 3 falls back to `chapter-dive` when `part-dive` and `controls-dive` are absent
    act(() => {
      useSessionStore.getState().openTour(2);
    });
    expect(screen.getByTestId("lesson-tour")).toHaveAttribute(
      "data-tour-anchor",
      "chapter-dive"
    );
    expect(screen.getByTestId("lesson-tour")).toHaveAttribute(
      "data-fallback",
      "false"
    );

    // Step 4 skips the horizontally-clipped checkpoint and anchors cleanly to visible `xp`
    act(() => {
      useSessionStore.getState().openTour(3);
    });
    const holes = screen.getAllByTestId("tour-cutout-hole");
    expect(holes).toHaveLength(1);
    expect(holes[0]).toHaveAttribute("data-tour-target", "xp");
    expect(screen.getByTestId("lesson-tour")).toHaveAttribute(
      "data-tour-anchor",
      "xp"
    );
  });

  it("starts the spotlight tour on /play/<slug> after joining (once per browser, skip/close works, points at sidebar Play) (#165)", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "");
    clearJoinedSessions();
    resetAuthSessionState();
    resetFlagsCache();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    try {
      const { unmount } = render(<PlaySharedLesson slug="heart-demo" />);

      // Tour is NOT shown during the JoinGate nickname step
      expect(screen.queryByTestId("lesson-tour")).not.toBeInTheDocument();

      fireEvent.change(screen.getByLabelText(/your name/i), {
        target: { value: "Nova" },
      });
      fireEvent.click(screen.getByRole("button", { name: /enter match/i }));

      await waitFor(() => {
        expect(screen.getByTestId("lesson-shell")).toHaveAttribute(
          "data-shell-mode",
          "player"
        );
      });

      // Mock sidebar Play button layout rect so useSpotlight measures it cleanly in jsdom
      mockElementRect(screen.getByTestId("controls-play-pause"), {
        left: 1164,
        top: 158,
        width: 260,
        height: 40,
      });
      act(() => {
        fireEvent(window, new Event("resize"));
      });

      // Tour starts automatically at Step 1 pointing at Controls sidebar Play button
      const tour = await screen.findByTestId("lesson-tour");
      expect(tour).toHaveAttribute("data-tour-step", "1");
      expect(tour).toHaveAttribute("data-tour-anchor", "controls-play");
      expect(screen.queryByTestId("start-gate-play")).not.toBeInTheDocument();

      // Skip closes the tour and persists once-per-browser flag
      fireEvent.click(screen.getByTestId("tour-skip"));
      expect(screen.queryByTestId("lesson-tour")).not.toBeInTheDocument();
      expect(window.localStorage.getItem(TOUR_STORAGE_KEY)).toBe("1");

      unmount();

      // Re-opening /play/<slug> in the same browser does NOT auto-open the tour again
      render(<PlaySharedLesson slug="heart-demo" />);
      fireEvent.change(screen.getByLabelText(/your name/i), {
        target: { value: "Nova" },
      });
      fireEvent.click(screen.getByRole("button", { name: /enter match/i }));

      await waitFor(() => {
        expect(screen.getByTestId("lesson-shell")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("lesson-tour")).not.toBeInTheDocument();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
