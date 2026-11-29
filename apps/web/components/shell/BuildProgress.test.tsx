import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import eventsHeartJson from "@/fixtures/events-heart.json";
import lessonHeartJson from "@/fixtures/lesson-heart.json";
import { usePlayerStore } from "@/lib/player-store";
import * as realtime from "@/lib/realtime";
import { useSessionStore } from "@/lib/session-store";
import type { LessonResponse, RealtimeEvent, TimedRealtimeEvent } from "@/lib/types";
import { BuildProgress } from "./BuildProgress";
import {
  applyBuildProgressEvent,
  createInitialBuildProgressState,
  getBuildStepStatuses,
  hydrateBuildProgressFromLesson,
  parseBlockCountsFromMessage,
  parseChapterTitlesFromMessage,
  parseSourceTitlesFromMessage,
} from "./BuildProgress.model";
import { ControlsPanel } from "./ControlsPanel";
import { StartGate } from "./StartGate";

function TestControlsSidebar() {
  return (
    <ControlsPanel
      scenes={[]}
      mobileSheetOpen={false}
      onMobileSheetOpenChange={() => {}}
    />
  );
}

const HEART_EVENTS = eventsHeartJson as unknown as TimedRealtimeEvent[];
const HEART_LESSON = lessonHeartJson as unknown as LessonResponse;

describe("BuildProgress.model (pure state machine & parsers)", () => {
  it("parses Tavily source titles, chapter titles, and block counts from job.progress messages", () => {
    expect(
      parseSourceTitlesFromMessage(
        "Found 3 sources: How the Heart Works — NHLBI, NIH · Heart Wall — Cleveland Clinic · Mitochondria — NCBI"
      )
    ).toEqual([
      "How the Heart Works — NHLBI, NIH",
      "Heart Wall — Cleveland Clinic",
      "Mitochondria — NCBI",
    ]);

    expect(
      parseChapterTitlesFromMessage(
        "Scripting chapters (3/6): Human circulatory system · The human heart · Layers of the heart wall"
      )
    ).toEqual({
      titles: [
        "Human circulatory system",
        "The human heart",
        "Layers of the heart wall",
      ],
      totalChapters: 6,
      totalBlocks: undefined,
    });

    expect(
      parseChapterTitlesFromMessage(
        "Planned 4 chapters (7 blocks): Circulation · Heart · Wall · Cells"
      )
    ).toEqual({
      titles: ["Circulation", "Heart", "Wall", "Cells"],
      totalChapters: 4,
      totalBlocks: 7,
    });

    expect(
      parseBlockCountsFromMessage(
        "Building video (2/7 blocks ready · 16.4 s buffered) — ready to play!"
      )
    ).toEqual({ ready: 2, total: 7 });

    expect(parseBlockCountsFromMessage("5 of 7 blocks ready…")).toEqual({
      ready: 5,
      total: 7,
    });
  });

  it("progresses through Researching → Checking your content → Building units across events-heart.json and unlocks Play after 30% of units (3/7)", () => {
    let state = createInitialBuildProgressState({
      title: "Interactive Lesson",
      chapterCount: 6,
    });

    expect(state.step).toBe("researching");
    expect(state.canPlay).toBe(false);
    expect(state.canPlayNowAnyway).toBe(false);

    let unlockedAtEventIdx = -1;
    let firstDrawingSeenBeforeUnlock = false;
    let sawPlayAnywayBeforeUnlock = false;
    let sawThreeSources = false;
    let sawSixChapters = false;

    for (let i = 0; i < HEART_EVENTS.length; i++) {
      const ev = HEART_EVENTS[i];
      state = applyBuildProgressEvent(state, ev);

      if (state.sources.length >= 3) {
        sawThreeSources = true;
      }
      if (state.chapters.length >= 6) {
        sawSixChapters = true;
      }
      if (state.firstDrawingUrl && !state.canPlay) {
        firstDrawingSeenBeforeUnlock = true;
      }
      if (state.canPlayNowAnyway && !state.canPlay) {
        sawPlayAnywayBeforeUnlock = true;
      }
      if (state.canPlay && unlockedAtEventIdx === -1) {
        unlockedAtEventIdx = i;
        expect(ev.type).toBe("segment.ready");
        if (ev.type === "segment.ready") {
          // 7 total blocks -> ceil(7 * 0.3) = 3 units (idx 2)
          expect(ev.idx).toBe(2);
        }
        expect(state.readyBlocks).toBe(3);
        expect(state.avgBlockBuildMs).not.toBeNull();
      }
    }

    expect(sawThreeSources).toBe(true);
    expect(sawSixChapters).toBe(true);
    expect(firstDrawingSeenBeforeUnlock).toBe(true);
    expect(sawPlayAnywayBeforeUnlock).toBe(true);
    expect(unlockedAtEventIdx).toBeGreaterThan(0);
    expect(state.firstDrawingUrl).toBe("/fixtures/heart/b1-body.svg");
    expect(state.lessonReady).toBe(true);
    expect(state.canPlay).toBe(true);
    expect(getBuildStepStatuses(state)).toEqual({
      researching: "done",
      scripting: "done",
      building: "done",
    });
  });

  it("ignores bonus explainer job.progress events and rejects unsafe SVG URLs", () => {
    let state = createInitialBuildProgressState({ title: "Heart" });

    state = applyBuildProgressEvent(state, {
      type: "segment.ready",
      idx: 0,
      manifest: {
        ...HEART_LESSON.segments[0],
        svg: "javascript:alert(1)",
      },
    });
    expect(state.firstDrawingUrl).toBeNull();
    expect(state.canPlay).toBe(false);

    // Bonus explainer progress should not overwrite main lesson message or pct
    const before = state;
    state = applyBuildProgressEvent(state, {
      type: "job.progress",
      job_id: "job-exp-rbc",
      stage: "explainer.started",
      pct: 10,
      message: "Rendering bonus level…",
    });
    expect(state).toBe(before);
  });

  it("hydrates real sources, chapters, block counts, and unlocks Play in live mode without skipping fixture replay", () => {
    const initial = createInitialBuildProgressState({
      title: "Interactive Lesson",
      chapterCount: 6,
    });

    // Fixture mode keeps progressive build locked until events arrive
    const fixtureHydrated = hydrateBuildProgressFromLesson(initial, HEART_LESSON, {
      simulateProgressive: true,
    });
    expect(fixtureHydrated.canPlay).toBe(false);
    expect(fixtureHydrated.readyBlocks).toBe(0);
    expect(fixtureHydrated.title).toBe("Journey Into a Heartbeat");

    // Live mode with 1 ready segment shows real sources/chapters/drawing while keeping Play locked
    const partialLiveLesson: LessonResponse = {
      ...HEART_LESSON,
      status: "building",
      scenes: HEART_LESSON.scenes.slice(0, 2),
      segments: [HEART_LESSON.segments[0]],
    };
    const partialLive = hydrateBuildProgressFromLesson(initial, partialLiveLesson, {
      simulateProgressive: false,
    });
    expect(partialLive.sources).toHaveLength(3);
    expect(partialLive.chapters).toEqual([
      "Human circulatory system",
      "The human heart",
    ]);
    expect(partialLive.readyBlocks).toBe(1);
    expect(partialLive.firstDrawingUrl).toBe("/fixtures/heart/b1-body.svg");
    expect(partialLive.canPlay).toBe(false);

    // Live mode with 2 ready segments immediately unlocks Play while still building
    const playableLiveLesson: LessonResponse = {
      ...HEART_LESSON,
      status: "building",
      segments: HEART_LESSON.segments.slice(0, 2),
    };
    const playableLive = hydrateBuildProgressFromLesson(
      initial,
      playableLiveLesson,
      { simulateProgressive: false }
    );
    expect(playableLive.readyBlocks).toBe(2);
    expect(playableLive.canPlay).toBe(true);
    expect(playableLive.lessonReady).toBe(false);

    // Reopened lesson with all segments ready (even if lesson.status is still "building") -> "Ready to play"
    const allSegsReadyLesson: LessonResponse = {
      ...HEART_LESSON,
      status: "building",
      segments: HEART_LESSON.segments.map((s) => ({ ...s, status: "ready" })),
    };
    const allSegsReady = hydrateBuildProgressFromLesson(
      initial,
      allSegsReadyLesson,
      { simulateProgressive: false }
    );
    expect(allSegsReady.lessonReady).toBe(true);
    expect(allSegsReady.canPlay).toBe(true);
    expect(allSegsReady.step).toBe("ready");
    expect(allSegsReady.statusMessage).toBe("You're ready to go.");

    // Reopened interrupted lesson with 1 segment ready + no job -> shows what's ready, unlocks Play, labels rest "not finished"
    const interruptedOneSeg: LessonResponse = {
      ...HEART_LESSON,
      status: "building",
      scenes: HEART_LESSON.scenes.slice(0, 2),
      segments: [HEART_LESSON.segments[0]],
    };
    const partialNoJob = hydrateBuildProgressFromLesson(
      initial,
      interruptedOneSeg,
      { simulateProgressive: false, noActiveJob: true }
    );
    expect(partialNoJob.readyBlocks).toBe(1);
    expect(partialNoJob.totalBlocks).toBe(6);
    expect(partialNoJob.unfinishedBlocks).toBe(5);
    expect(partialNoJob.noActiveJob).toBe(true);
    expect(partialNoJob.canPlay).toBe(true);
    expect(partialNoJob.lessonReady).toBe(false);
    expect(partialNoJob.statusMessage).toContain("not finished");

    // Failed lesson -> clear retry message and Play remains disabled
    const failedLesson: LessonResponse = {
      ...HEART_LESSON,
      status: "failed",
      segments: [],
    };
    const hydratedFailed = hydrateBuildProgressFromLesson(initial, failedLesson, {
      simulateProgressive: false,
    });
    expect(hydratedFailed.step).toBe("failed");
    expect(hydratedFailed.canPlay).toBe(false);
    expect(hydratedFailed.errorMessage).toMatch(/try again/i);
  });
});

describe("BuildProgress & StartGate component integration (#77)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useSessionStore.getState().resetSession();
    usePlayerStore.getState().reset("heart");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("replays /lesson/heart fixture build stages (Researching → Checking your content → The agent is building your units) with zero stage Play buttons and unlocks sidebar ▶ Play once buffered", async () => {
    const onPlay = vi.fn();

    render(
      <div>
        <BuildProgress
          lessonId="heart"
          title="Journey Into a Heartbeat"
          chapterCount={6}
          scaleSpan="1.7 m → 1.5 nm"
          realtimeSpeedMultiplier={0.015}
          onPlay={onPlay}
        />
        <TestControlsSidebar />
      </div>
    );

    // Ordered step labels from #136
    expect(screen.getByTestId("build-step-researching")).toHaveTextContent(
      /Researching/i
    );
    expect(screen.getByTestId("build-step-scripting")).toHaveTextContent(
      /Checking your content/i
    );
    expect(screen.getByTestId("build-step-building")).toHaveTextContent(
      /The agent is building your units/i
    );

    // No Play button on stage in any state (#165)
    expect(screen.queryByTestId("start-gate-play")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("start-gate-play-anyway")
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("build-progress").querySelectorAll("button")
    ).toHaveLength(0);

    // Sidebar Play initially visibly OFF in Researching
    const playBtn = screen.getByTestId("controls-play-pause");
    expect(playBtn).toBeDisabled();
    expect(playBtn).toHaveAttribute("data-play-state", "off");
    expect(screen.getByTestId("build-step-researching")).toHaveAttribute(
      "data-state",
      "active"
    );

    // Sources arrive during Researching
    await waitFor(
      () => {
        expect(screen.getAllByTestId("build-source-item").length).toBeGreaterThanOrEqual(2);
      },
      { timeout: 3000 }
    );
    expect(
      screen.getByText(/How the Heart Works — NHLBI, NIH/i)
    ).toBeInTheDocument();

    // Chapter titles arrive during Checking your content
    await waitFor(
      () => {
        expect(screen.getAllByTestId("build-chapter-item").length).toBeGreaterThanOrEqual(3);
      },
      { timeout: 3000 }
    );
    expect(screen.getByText("Human circulatory system")).toBeInTheDocument();

    // First F13 drawing fades in, unit block tiles fill, and sidebar ▶ Play turns ON ("You're ready to go · press Play in Controls →")
    await waitFor(
      () => {
        expect(screen.getByTestId("build-first-drawing")).toHaveAttribute(
          "src",
          "/fixtures/heart/b1-body.svg"
        );
        expect(screen.getByTestId("controls-play-pause")).not.toBeDisabled();
      },
      { timeout: 4000 }
    );

    expect(screen.queryByTestId("start-gate-play")).not.toBeInTheDocument();
    expect(
      screen.getByTestId("build-progress").querySelectorAll("button")
    ).toHaveLength(0);
    expect(screen.getByTestId("controls-play-pause")).toHaveAttribute(
      "data-play-state",
      "on"
    );
    expect(screen.getAllByTestId("build-unit-tile")).toHaveLength(7);
    expect(screen.getByTestId("build-avg-block-time")).toHaveTextContent(
      /~\d+(?:\.\d+)?s \/ block/i
    );
    expect(screen.getByTestId("build-ready-callout")).toHaveTextContent(
      /You[’']re ready to go · press Play in Controls →/i
    );
    expect(screen.getByTestId("build-blocks-count")).toHaveTextContent(
      /[3-7]\s*\/\s*7 blocks ready/
    );
    expect(screen.getByTestId("build-progress")).toHaveAttribute(
      "data-surface",
      "inline-stage"
    );

    fireEvent.click(screen.getByTestId("controls-play-pause"));
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it("reveals all chapter titles immediately when prefers-reduced-motion: reduce is active", () => {
    const prevMatchMedia = window.matchMedia;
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

    try {
      const scriptingState = applyBuildProgressEvent(
        createInitialBuildProgressState({ title: "Journey Into a Heartbeat", chapterCount: 6 }),
        {
          type: "job.progress",
          job_id: "job-heart-build",
          stage: "scripting",
          pct: 18,
          message:
            "Scripting chapters (6/6): Human circulatory system · The human heart · Layers of the heart wall · Cardiac muscle cell · Mitochondrion · ATP molecule",
        } as RealtimeEvent
      );

      render(
        <div>
          <BuildProgress
            title="Journey Into a Heartbeat"
            chapterCount={6}
            controlledState={scriptingState}
            onPlay={vi.fn()}
          />
          <TestControlsSidebar />
        </div>
      );

      // All 6 chapters appear immediately with no stagger timer
      expect(screen.getAllByTestId("build-chapter-item")).toHaveLength(6);
      expect(screen.queryByTestId("start-gate-play")).not.toBeInTheDocument();
      expect(screen.getByTestId("controls-play-pause")).toBeDisabled();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        value: prevMatchMedia,
        configurable: true,
        writable: true,
      });
    }
  });

  it("StartGate tracks build progress when given a lessonId and sidebar Play starts playback after ready", async () => {
    const stopMock = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: stopMock }],
        }),
      },
      configurable: true,
    });

    const onStarted = vi.fn();
    render(
      <div>
        <StartGate
          lessonId="heart"
          title="Journey Into a Heartbeat"
          chapterCount={6}
          scaleSpan="1.7 m → 1.5 nm"
          realtimeSpeedMultiplier={0.01}
          onStarted={onStarted}
        />
        <TestControlsSidebar />
      </div>
    );

    expect(screen.getByTestId("start-gate")).toBeInTheDocument();
    expect(screen.getByTestId("build-progress")).toBeInTheDocument();
    expect(screen.queryByTestId("start-gate-play")).not.toBeInTheDocument();
    expect(screen.getByTestId("controls-play-pause")).toBeDisabled();

    await waitFor(
      () => {
        expect(screen.getByTestId("controls-play-pause")).not.toBeDisabled();
      },
      { timeout: 4000 }
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId("controls-play-pause"));
    });

    await waitFor(() => {
      expect(useSessionStore.getState().audioUnlocked).toBe(true);
      expect(usePlayerStore.getState().status).toBe("playing");
      expect(onStarted).toHaveBeenCalledTimes(1);
    });
  });

  it("stops live-mode polling immediately when a lesson is already ready or failed", async () => {
    vi.useFakeTimers();
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    vi.spyOn(realtime, "subscribe").mockImplementation(() =>
      Object.assign(() => {}, { unsubscribe: () => {} })
    );

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(HEART_LESSON), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    try {
      const { unmount } = render(
        <div>
          <BuildProgress
            lessonId="heart"
            title="Journey Into a Heartbeat"
            chapterCount={6}
            onPlay={vi.fn()}
          />
          <TestControlsSidebar />
        </div>
      );

      // Flush initial hydration promise
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("controls-play-pause")).not.toBeDisabled();

      // Advancing time well past 2.5s / 30s must NOT trigger any further polls
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      unmount();

      // Same for a failed lesson
      fetchMock.mockClear();
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({
            ...HEART_LESSON,
            status: "failed",
            segments: [],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }
        )
      );

      render(
        <div>
          <BuildProgress
            lessonId="heart"
            title="Failed Lesson"
            chapterCount={6}
            onPlay={vi.fn()}
          />
          <TestControlsSidebar />
        </div>
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("polls every 2.5s while building, backs off to 5s after 30s, pauses while document.hidden, and stops once Play unlocks", async () => {
    vi.useFakeTimers();
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    vi.spyOn(realtime, "subscribe").mockImplementation(() =>
      Object.assign(() => {}, { unsubscribe: () => {} })
    );

    let currentResponse: LessonResponse = {
      ...HEART_LESSON,
      status: "building",
      segments: [HEART_LESSON.segments[0]],
    };

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(JSON.stringify(currentResponse), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    let hiddenFlag = false;
    const prevHiddenDescriptor = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "hidden"
    );
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hiddenFlag,
    });

    try {
      render(
        <div>
          <BuildProgress
            lessonId="live-building"
            title="Live Building Lesson"
            chapterCount={6}
            onPlay={vi.fn()}
          />
          <TestControlsSidebar />
        </div>
      );

      // 1. Initial hydration call at t = 0 (fetches /lessons/{id} + probes /lessons/{id}/build once)
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      const initialCalls = fetchMock.mock.calls.length;
      expect(initialCalls).toBe(2);
      expect(screen.getByTestId("controls-play-pause")).toBeDisabled();

      // 2. Polls every 2.5s while elapsed < 30s (only /lessons/{id} now that unmocked /build probe disabled itself)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });
      expect(fetchMock).toHaveBeenCalledTimes(initialCalls + 1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });
      expect(fetchMock).toHaveBeenCalledTimes(initialCalls + 2);

      // 3. Pauses completely while document.hidden is true
      hiddenFlag = true;
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      const countBeforeHidden = fetchMock.mock.calls.length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(26_000);
      });
      // Still paused — zero calls while hidden (elapsed is now > 30s)
      expect(fetchMock).toHaveBeenCalledTimes(countBeforeHidden);

      // 4. Resumes when tab becomes visible again — now backed off to 5s (> 30s elapsed)
      hiddenFlag = false;
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });

      // After 2.5s it should NOT have fired yet (backed off to 5s)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });
      expect(fetchMock).toHaveBeenCalledTimes(countBeforeHidden);

      // After the remaining 2.5s (total 5s), the backed-off poll fires
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });
      expect(fetchMock).toHaveBeenCalledTimes(countBeforeHidden + 1);

      // 5. Next poll returns 2 ready blocks -> Play unlocks -> polling stops forever
      currentResponse = {
        ...HEART_LESSON,
        status: "building",
        segments: HEART_LESSON.segments.slice(0, 2),
      };

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      const countAtUnlock = fetchMock.mock.calls.length;
      expect(countAtUnlock).toBe(countBeforeHidden + 2);
      expect(screen.getByTestId("controls-play-pause")).not.toBeDisabled();

      // No more polls ever after Play unlocks
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(countAtUnlock);
    } finally {
      if (prevHiddenDescriptor) {
        Object.defineProperty(document, "hidden", prevHiddenDescriptor);
      } else {
        delete (document as unknown as Record<string, unknown>).hidden;
      }
      vi.unstubAllEnvs();
    }
  });

  it("never stays stuck on 'Researching… 0/6' when a reopened lesson has no active build job (partial -> Play + 'not finished'; 0 blocks -> retry message)", async () => {
    vi.useFakeTimers();
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    vi.spyOn(realtime, "subscribe").mockImplementation(() =>
      Object.assign(() => {}, { unsubscribe: () => {} })
    );

    // Case A: Reopened lesson interrupted at 0 segments (status still "building", no job in API memory)
    const emptyBuilding: LessonResponse = {
      ...HEART_LESSON,
      status: "building",
      scenes: [],
      segments: [],
      sources: [],
    };
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        new Response(JSON.stringify(emptyBuilding), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );

    try {
      const { unmount } = render(
        <div>
          <BuildProgress
            lessonId="reopened-empty"
            title="Interrupted Lesson"
            chapterCount={6}
            maxUnchangedPolls={2}
            onPlay={vi.fn()}
          />
          <TestControlsSidebar />
        </div>
      );

      // Initial poll + 2 unchanged polls -> caps polling and shows clear retry message
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });

      const callsAfterCap = fetchMock.mock.calls.length;
      expect(screen.getByTestId("build-progress")).toHaveAttribute(
        "data-build-step",
        "failed"
      );
      expect(screen.getByTestId("build-error")).toHaveTextContent(/try again/i);
      expect(screen.getByTestId("build-retry-link")).toHaveAttribute("href", "/");
      expect(screen.getByTestId("controls-play-pause")).not.toHaveTextContent(
        /Researching/i
      );

      // Polling is permanently stopped
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(callsAfterCap);
      unmount();

      // Case B: Reopened lesson interrupted after 1 segment (status "building", no job)
      const partialOneBlock: LessonResponse = {
        ...HEART_LESSON,
        status: "building",
        scenes: [HEART_LESSON.scenes[0]],
        segments: [HEART_LESSON.segments[0]],
      };
      fetchMock.mockClear();
      fetchMock.mockImplementation(async () =>
        new Response(JSON.stringify(partialOneBlock), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );

      const onPlay = vi.fn();
      render(
        <div>
          <BuildProgress
            lessonId="reopened-partial"
            title="Partial Reopened Lesson"
            chapterCount={6}
            maxUnchangedPolls={2}
            onPlay={onPlay}
          />
          <TestControlsSidebar />
        </div>
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });

      // Unlocks Play in Controls for the 1 ready block and labels remaining 5 blocks "not finished"
      const playBtn = screen.getByTestId("controls-play-pause");
      expect(playBtn).not.toBeDisabled();
      expect(playBtn).toHaveTextContent("Play");
      expect(screen.getByTestId("build-blocks-count")).toHaveTextContent(
        "1 / 6 blocks ready · 5 not finished"
      );
      expect(screen.getByTestId("build-progress-pill")).toHaveTextContent(
        "1/6 ready · 5 not finished"
      );
      fireEvent.click(playBtn);
      expect(onPlay).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("hydrates per-block server timings from GET /v1/lessons/{id}/build, shows 'Play now anyway' + ETA while slow, and unlocks once ETA stays ahead", async () => {
    vi.useFakeTimers();
    const baseNow = 1_700_000_000_000;
    vi.setSystemTime(baseNow + 25_000);
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    vi.spyOn(realtime, "subscribe").mockImplementation(() =>
      Object.assign(() => {}, { unsubscribe: () => {} })
    );

    let readySegCount = 2;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.endsWith("/build")) {
        return new Response(
          JSON.stringify({
            lesson_id: "live-eta-test",
            status: "building",
            job_active: true,
            stage: "building",
            pct: readySegCount === 2 ? 48 : 80,
            has_uploads: true,
            started_at: baseNow,
            blocks_started_at: baseNow + 1_000,
            planned_total: 4,
            planned_chapters: HEART_LESSON.scenes.slice(0, 4).map((s) => s.title),
            sources: HEART_LESSON.sources.map((s) => s.title),
            blocks:
              readySegCount === 2
                ? [
                    {
                      idx: 0,
                      scene: 0,
                      status: "ready",
                      duration_ms: 8000,
                      started_at: baseNow + 1000,
                      ready_at: baseNow + 13_000,
                    },
                    {
                      idx: 1,
                      scene: 1,
                      status: "ready",
                      duration_ms: 8000,
                      started_at: baseNow + 13_000,
                      ready_at: baseNow + 25_000,
                    },
                    {
                      idx: 2,
                      scene: 2,
                      status: "building",
                      started_at: baseNow + 25_000,
                    },
                    { idx: 3, scene: 3, status: "queued" },
                  ]
                : [
                    {
                      idx: 0,
                      scene: 0,
                      status: "ready",
                      duration_ms: 8000,
                      started_at: baseNow + 1000,
                      ready_at: baseNow + 13_000,
                    },
                    {
                      idx: 1,
                      scene: 1,
                      status: "ready",
                      duration_ms: 8000,
                      started_at: baseNow + 13_000,
                      ready_at: baseNow + 25_000,
                    },
                    {
                      idx: 2,
                      scene: 2,
                      status: "ready",
                      duration_ms: 8000,
                      started_at: baseNow + 25_000,
                      ready_at: baseNow + 37_000,
                    },
                    {
                      idx: 3,
                      scene: 3,
                      status: "building",
                      started_at: baseNow + 37_000,
                    },
                  ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response(
        JSON.stringify({
          ...HEART_LESSON,
          id: "live-eta-test",
          status: "building",
          scenes: HEART_LESSON.scenes.slice(0, 4),
          segments: HEART_LESSON.segments.slice(0, readySegCount).map((s) => ({
            ...s,
            duration_ms: 8000,
          })),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const onPlay = vi.fn();
    const onPlayAnyway = vi.fn();

    try {
      render(
        <div>
          <BuildProgress
            lessonId="live-eta-test"
            title="Live Slow Build"
            chapterCount={4}
            onPlay={onPlay}
            onPlayAnyway={onPlayAnyway}
          />
          <TestControlsSidebar />
        </div>
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // 2/4 blocks ready at 12s/block vs 8s playback -> sidebar Play stays OFF with ETA, while sidebar "Play now anyway" is available
      expect(screen.queryByTestId("start-gate-play")).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("start-gate-play-anyway")
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("controls-play-pause")).toBeDisabled();
      expect(screen.getByTestId("controls-play-pause")).toHaveAttribute(
        "data-play-state",
        "off"
      );
      expect(screen.getByTestId("build-avg-block-time")).toHaveTextContent(
        "~12s / block"
      );
      expect(screen.getByTestId("build-eta-text")).toHaveTextContent(
        /Ready to play in ~\d+s/i
      );
      const playAnywayBtn = screen.getByTestId("controls-play-anyway");
      expect(playAnywayBtn).toHaveTextContent(/Play now anyway/i);
      fireEvent.click(playAnywayBtn);
      expect(onPlayAnyway).toHaveBeenCalledTimes(1);

      // Once block 3 finishes (3/4 = 24s playback > 12s + 2.5s for block 4), sidebar Play turns ON with "You're ready to go · press Play in Controls →"
      readySegCount = 3;
      vi.setSystemTime(baseNow + 37_000);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });

      expect(screen.getByTestId("controls-play-pause")).not.toBeDisabled();
      expect(screen.getByTestId("controls-play-pause")).toHaveAttribute(
        "data-play-state",
        "on"
      );
      expect(screen.getByTestId("build-ready-callout")).toHaveTextContent(
        /You[’']re ready to go · press Play in Controls →/i
      );
      expect(
        screen.queryByTestId("controls-play-anyway")
      ).not.toBeInTheDocument();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("shows upfront 'Ready to play in about 1 minute' from second 0, calibrates on full block 2 (not fast block 1), and unlocks once ahead (#167)", async () => {
    vi.useFakeTimers();
    const baseNow = 1_700_000_000_000;
    vi.setSystemTime(baseNow);
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    vi.spyOn(realtime, "subscribe").mockImplementation(() =>
      Object.assign(() => {}, { unsubscribe: () => {} })
    );

    let phase: "initial" | "block2-slow" | "unlocked" = "initial";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.endsWith("/build")) {
        if (phase === "initial") {
          return new Response(
            JSON.stringify({
              lesson_id: "pacing-167",
              status: "building",
              job_active: true,
              stage: "research",
              pct: 8,
              started_at: baseNow,
              planned_total: 6,
              blocks: [
                { idx: 0, scene: 0, status: "queued", mode: "fast" },
                { idx: 1, scene: 1, status: "queued", mode: "full" },
                { idx: 2, scene: 2, status: "queued", mode: "fast" },
                { idx: 3, scene: 3, status: "queued", mode: "full" },
                { idx: 4, scene: 4, status: "queued", mode: "full" },
                { idx: 5, scene: 5, status: "queued", mode: "full" },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (phase === "block2-slow") {
          return new Response(
            JSON.stringify({
              lesson_id: "pacing-167",
              status: "building",
              job_active: true,
              stage: "building_video",
              pct: 40,
              started_at: baseNow,
              blocks_started_at: baseNow + 2_000,
              planned_total: 6,
              blocks: [
                { idx: 0, scene: 0, status: "ready", mode: "fast", duration_ms: 8000, build_ms: 4000, started_at: baseNow + 2000, ready_at: baseNow + 6000 },
                { idx: 1, scene: 1, status: "ready", mode: "full", duration_ms: 8000, build_ms: 18000, started_at: baseNow + 2000, ready_at: baseNow + 20000 },
                { idx: 2, scene: 2, status: "ready", mode: "fast", duration_ms: 8000, build_ms: 4000, started_at: baseNow + 10000, ready_at: baseNow + 14000 },
                { idx: 3, scene: 3, status: "building", mode: "full", started_at: baseNow + 10000 },
                { idx: 4, scene: 4, status: "building", mode: "full", started_at: baseNow + 10000 },
                { idx: 5, scene: 5, status: "building", mode: "full", started_at: baseNow + 10000 },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            lesson_id: "pacing-167",
            status: "building",
            job_active: true,
            stage: "building_video",
            pct: 80,
            started_at: baseNow,
            blocks_started_at: baseNow + 2_000,
            planned_total: 6,
            blocks: [
              { idx: 0, scene: 0, status: "ready", mode: "fast", duration_ms: 8000, build_ms: 4000, started_at: baseNow + 2000, ready_at: baseNow + 6000 },
              { idx: 1, scene: 1, status: "ready", mode: "full", duration_ms: 8000, build_ms: 18000, started_at: baseNow + 2000, ready_at: baseNow + 20000 },
              { idx: 2, scene: 2, status: "ready", mode: "fast", duration_ms: 8000, build_ms: 4000, started_at: baseNow + 10000, ready_at: baseNow + 14000 },
              { idx: 3, scene: 3, status: "ready", mode: "full", duration_ms: 8000, started_at: baseNow + 10000, ready_at: baseNow + 27000 },
              { idx: 4, scene: 4, status: "ready", mode: "full", duration_ms: 8000, started_at: baseNow + 10000, ready_at: baseNow + 34000 },
              { idx: 5, scene: 5, status: "building", mode: "full", started_at: baseNow + 10000 },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      const segCount = phase === "initial" ? 0 : phase === "block2-slow" ? 3 : 5;
      return new Response(
        JSON.stringify({
          ...HEART_LESSON,
          id: "pacing-167",
          status: "building",
          scenes: HEART_LESSON.scenes.slice(0, 6),
          segments: HEART_LESSON.segments.slice(0, segCount).map((s) => ({
            ...s,
            duration_ms: 8000,
          })),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    try {
      render(
        <div>
          <BuildProgress
            lessonId="pacing-167"
            title="Honeybees"
            chapterCount={6}
            onPlay={vi.fn()}
            onPlayAnyway={vi.fn()}
          />
          <TestControlsSidebar />
        </div>
      );

      // Second 0: upfront prior displays "Ready to play in about 1 minute" (never 0s / blank)
      expect(screen.getByTestId("build-progress-pill")).toHaveTextContent(
        "Ready to play in about 1 minute"
      );
      expect(screen.getByTestId("build-eta-text")).toHaveTextContent(
        "Ready to play in about 1 minute"
      );
      expect(screen.queryByTestId("start-gate-play")).not.toBeInTheDocument();
      expect(screen.getByTestId("controls-play-pause")).toBeDisabled();

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Block 1 (fast 4s) + Block 2 (full 18s) + Block 3 (fast 4s) ready -> calibrated to 18s full block!
      phase = "block2-slow";
      vi.setSystemTime(baseNow + 20_000);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });

      expect(screen.getByTestId("build-avg-block-time")).toHaveTextContent(
        "~18s / block"
      );
      expect(screen.getByTestId("controls-play-pause")).toBeDisabled();
      expect(screen.getByTestId("controls-play-anyway")).not.toBeDisabled();
      expect(screen.getByTestId("build-eta-text")).toHaveTextContent(
        /Ready to play in ~\d+s/i
      );

      // Full blocks 4 & 5 stream in -> sidebar Play unlocks with "You're ready to go · press Play in Controls →"
      phase = "unlocked";
      vi.setSystemTime(baseNow + 34_000);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });

      expect(screen.getByTestId("controls-play-pause")).not.toBeDisabled();
      expect(screen.getByTestId("controls-play-pause")).toHaveAttribute(
        "data-play-state",
        "on"
      );
      expect(screen.getByTestId("build-ready-callout")).toHaveTextContent(
        /You[’']re ready to go · press Play in Controls →/i
      );
      expect(
        screen.queryByTestId("controls-play-anyway")
      ).not.toBeInTheDocument();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
