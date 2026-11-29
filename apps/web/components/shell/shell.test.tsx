import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import lessonHeartJson from "@/fixtures/lesson-heart.json";
import { usePlayerStore } from "@/lib/player-store";
import {
  createSessionStore,
  isHandsFreeMicActive,
  TOUR_STORAGE_KEY,
  useSessionStore,
} from "@/lib/session-store";
import type { ExplainerReadyEvent, LessonResponse } from "@/lib/types";
import {
  resetLessonNotifications,
  SIDEBAR_BONUS_HIGHLIGHT_MS,
  syncNotificationRenderingJobs,
} from "@/components/voice/BonusNotifications";
import { broadcastFixtureRealtimeEvent } from "@/components/voice/dive-choice";
import {
  BONUS_FAILED_DISPLAY_MS,
  BONUS_READY_HIGHLIGHT_MS,
  ChaptersStrip,
  DIVE_ROW_BUMP_MS,
  DIVE_TRIGGER_FLIGHT_MS,
} from "./ChaptersStrip";
import {
  ConfirmCard,
  setPendingConfirmCard,
  type ConfirmCardAction,
} from "./ConfirmCard";
import { ControlsPanel } from "./ControlsPanel";
import { EndScreen } from "./EndScreen";
import { LessonShell } from "./LessonShell";
import styles from "./LessonShell.module.css";
import { ListeningIndicator } from "./ListeningIndicator";
import { StartGate } from "./StartGate";
import { TopBar } from "./TopBar";
import { Tour } from "./Tour";

const HEART_LESSON = lessonHeartJson as unknown as LessonResponse;

describe("lib/session-store (Issue #54)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetLessonNotifications();
    useSessionStore.getState().resetSession();
    usePlayerStore.getState().reset("heart");
  });

  afterEach(() => {
    resetLessonNotifications();
    vi.restoreAllMocks();
  });

  it("initializes with audio locked, mic prompt, panel open, speed 1x, and tour not done", () => {
    const store = createSessionStore();
    const state = store.getState();

    expect(state.audioUnlocked).toBe(false);
    expect(state.micPermission).toBe("prompt");
    expect(state.micMuted).toBe(false);
    expect(state.tourDone).toBe(false);
    expect(state.panelOpen).toBe(true);
    expect(state.speed).toBe(1);
  });

  it("unlocks Web Audio via AudioContext.resume() and requests mic permission strictly once", async () => {
    const store = createSessionStore();
    const resume = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    const fakeCtx = { state: "suspended", resume, close } as unknown as AudioContext;

    const unlocked = await store.getState().unlockAudio(() => fakeCtx);
    expect(unlocked).toBe(true);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(store.getState().audioUnlocked).toBe(true);

    // Granted mic stops probe tracks immediately and never prompts a second time
    const stopTrack = vi.fn();
    const getUserMedia = vi.fn().mockResolvedValue({
      getTracks: () => [{ stop: stopTrack }],
    } as unknown as MediaStream);

    const first = await store.getState().requestMicOnce(getUserMedia);
    const second = await store.getState().requestMicOnce(getUserMedia);

    expect(first).toBe("granted");
    expect(second).toBe("granted");
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(store.getState().micMuted).toBe(false);
  });

  it("handles denied mic without re-prompting (no nagging) and forces muted typing fallback", async () => {
    const store = createSessionStore();
    const deniedGum = vi.fn().mockRejectedValue(new Error("Permission denied"));

    const p1 = await store.getState().requestMicOnce(deniedGum);
    const p2 = await store.getState().requestMicOnce(deniedGum);

    expect(p1).toBe("denied");
    expect(p2).toBe("denied");
    expect(deniedGum).toHaveBeenCalledTimes(1);
    expect(store.getState().micMuted).toBe(true);

    // Toggling mute while denied keeps mic muted (no nagging)
    store.getState().toggleMicMuted();
    expect(store.getState().micMuted).toBe(true);
  });

  it("cycles playback speeds and toggles right panel open/collapsed", () => {
    const store = createSessionStore();
    expect(store.getState().speed).toBe(1);
    store.getState().cycleSpeed();
    expect(store.getState().speed).toBe(1.25);
    store.getState().cycleSpeed();
    expect(store.getState().speed).toBe(1.5);
    store.getState().cycleSpeed();
    expect(store.getState().speed).toBe(0.75);
    store.getState().cycleSpeed();
    expect(store.getState().speed).toBe(1);

    expect(store.getState().panelOpen).toBe(true);
    store.getState().togglePanelOpen();
    expect(store.getState().panelOpen).toBe(false);
  });

  it("enforces hands-free mic ONLY while paused/listening, never during playback", () => {
    const activeSession = {
      audioUnlocked: true,
      micPermission: "granted" as const,
      micMuted: false,
    };

    expect(isHandsFreeMicActive(activeSession, "paused")).toBe(true);
    expect(isHandsFreeMicActive(activeSession, "listening")).toBe(true);
    expect(isHandsFreeMicActive(activeSession, "playing")).toBe(false);
    expect(isHandsFreeMicActive(activeSession, "diving")).toBe(false);
    expect(isHandsFreeMicActive(activeSession, "branch")).toBe(false);
    expect(isHandsFreeMicActive(activeSession, "quiz")).toBe(false);
    expect(isHandsFreeMicActive(activeSession, "ended")).toBe(false);

    expect(
      isHandsFreeMicActive({ ...activeSession, micMuted: true }, "paused")
    ).toBe(false);
    expect(
      isHandsFreeMicActive({ ...activeSession, micPermission: "denied" }, "paused")
    ).toBe(false);
    expect(
      isHandsFreeMicActive({ ...activeSession, audioUnlocked: false }, "paused")
    ).toBe(false);
  });
});

describe("Tour (4-step first-visit, skippable, replayable from ⓘ)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useSessionStore.getState().resetSession();
    usePlayerStore.getState().reset("heart");
  });

  it("shows once on first visit, walks through all 4 steps, persists tourDone, and replays via TopBar ⓘ", () => {
    act(() => {
      useSessionStore.getState().hydrateTourDone();
    });

    const { rerender } = render(
      <div>
        <TopBar lessonId="heart" />
        <Tour />
      </div>
    );

    expect(screen.getByTestId("lesson-tour")).toHaveAttribute("data-tour-step", "1");
    expect(screen.getByTestId("tour-headline")).toHaveTextContent(
      /① Press Play in Controls: sound and mic on\./i
    );

    fireEvent.click(screen.getByTestId("tour-next"));
    expect(screen.getByTestId("lesson-tour")).toHaveAttribute("data-tour-step", "2");
    expect(screen.getByTestId("tour-headline")).toHaveTextContent(
      /② Point at anything to pause and ask out loud\./i
    );

    fireEvent.click(screen.getByTestId("tour-next"));
    expect(screen.getByTestId("lesson-tour")).toHaveAttribute("data-tour-step", "3");
    expect(screen.getByTestId("tour-headline")).toHaveTextContent(
      /③ Dive into a part, or create a new dive-in\./i
    );

    fireEvent.click(screen.getByTestId("tour-next"));
    expect(screen.getByTestId("lesson-tour")).toHaveAttribute("data-tour-step", "4");
    expect(screen.getByTestId("tour-headline")).toHaveTextContent(
      /④ Win checkpoints for XP; the leaderboard shows at the end\./i
    );

    fireEvent.click(screen.getByTestId("tour-finish"));
    expect(screen.queryByTestId("lesson-tour")).not.toBeInTheDocument();
    expect(useSessionStore.getState().tourDone).toBe(true);
    expect(window.localStorage.getItem(TOUR_STORAGE_KEY)).toBe("1");

    // Re-hydrating on subsequent visit does NOT auto-open the tour
    act(() => {
      useSessionStore.getState().hydrateTourDone();
    });
    rerender(
      <div>
        <TopBar lessonId="heart" />
        <Tour />
      </div>
    );
    expect(screen.queryByTestId("lesson-tour")).not.toBeInTheDocument();

    // Clicking TopBar ⓘ replays from step 1
    fireEvent.click(screen.getByTestId("topbar-tour"));
    expect(screen.getByTestId("lesson-tour")).toHaveAttribute("data-tour-step", "1");
  });

  it("can be skipped on step 1 via Skip button or Escape", () => {
    act(() => {
      useSessionStore.getState().hydrateTourDone();
    });

    render(<Tour />);
    expect(screen.getByTestId("lesson-tour")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("tour-skip"));
    expect(screen.queryByTestId("lesson-tour")).not.toBeInTheDocument();
    expect(useSessionStore.getState().tourDone).toBe(true);

    // Re-open and dismiss with Escape
    act(() => {
      useSessionStore.getState().openTour(1);
    });
    expect(screen.getByTestId("lesson-tour")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("lesson-tour")).not.toBeInTheDocument();
  });
});

describe("Lesson Shell v2: TopBar, ChaptersStrip, ControlsPanel, ConfirmCard, StartGate, ListeningIndicator, EndScreen", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetLessonNotifications();
    useSessionStore.getState().resetSession();
    usePlayerStore.getState().reset("heart");
  });

  afterEach(() => {
    resetLessonNotifications();
    vi.restoreAllMocks();
  });

  it("TopBar v2 keeps only logo, level/scale, XP/streak, tour (ⓘ), and menu (playback moved to ControlsPanel)", () => {
    render(<TopBar lessonId="heart" />);

    expect(screen.getByTestId("lesson-topbar")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /wonderdive home/i })).toBeInTheDocument();
    expect(screen.getByTestId("topbar-level-scale")).toBeInTheDocument();
    expect(screen.getByTestId("topbar-points")).toBeInTheDocument();
    expect(screen.getByTestId("topbar-streak")).toBeInTheDocument();
    expect(screen.getByTestId("topbar-tour")).toBeInTheDocument();
    expect(screen.getByTestId("topbar-menu")).toBeInTheDocument();

    // Playback controls no longer live in TopBar
    expect(screen.queryByTestId("topbar-play-pause")).not.toBeInTheDocument();
    expect(screen.queryByTestId("topbar-sound")).not.toBeInTheDocument();
    expect(screen.queryByTestId("topbar-mic")).not.toBeInTheDocument();
    expect(screen.queryByTestId("topbar-speed")).not.toBeInTheDocument();
  });

  it("StartGate renders zero stage Play buttons while ControlsPanel Play unlocks audio, unmutes player, requests mic once, and starts playback", async () => {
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
          title="Journey Into a Heartbeat"
          chapterCount={6}
          scaleSpan="1.7 m → 1.5 nm"
          playerBadge="Nova"
          onStarted={onStarted}
        />
        <ControlsPanel
          scenes={[]}
          mobileSheetOpen={false}
          onMobileSheetOpenChange={vi.fn()}
        />
      </div>
    );

    expect(screen.getByText(/playing as nova/i)).toBeInTheDocument();
    expect(screen.queryByTestId("start-gate-play")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("controls-play-pause"));

    await waitFor(() => {
      expect(useSessionStore.getState().audioUnlocked).toBe(true);
      expect(useSessionStore.getState().micPermission).toBe("granted");
      expect(usePlayerStore.getState().muted).toBe(false);
      expect(usePlayerStore.getState().status).toBe("playing");
      expect(onStarted).toHaveBeenCalledTimes(1);
    });
    expect(stopMock).toHaveBeenCalledTimes(1);
  });

  it("ListeningIndicator shows pulsing mic only while paused, hides during playback, and falls back to typing when muted", () => {
    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("granted");
      usePlayerStore.getState().play();
    });

    render(<ListeningIndicator lessonId="heart" />);

    // Hidden during playback
    expect(screen.queryByTestId("listening-indicator")).not.toBeInTheDocument();

    // Visible with active pulsing mic when paused
    act(() => {
      usePlayerStore.getState().pause("hover");
    });
    expect(screen.getByTestId("listening-indicator")).toHaveAttribute(
      "data-listening",
      "active"
    );
    expect(screen.getByText(/listening/i)).toBeInTheDocument();
    expect(screen.queryByText(/push to talk/i)).not.toBeInTheDocument();

    // One-tap mute switches to typing fallback
    fireEvent.click(screen.getByTestId("listening-mute-btn"));
    expect(screen.getByTestId("listening-indicator")).toHaveAttribute(
      "data-listening",
      "typing"
    );
    expect(screen.getByTestId("listening-type-input")).toBeInTheDocument();
  });

  it("ChaptersStrip renders compact horizontal pills with scale, Q1/Q2 checkpoint markers, ✦ bonus markers, and rendering pills", () => {
    const onJump = vi.fn();
    const onQuiz = vi.fn();
    const onBonus = vi.fn();

    const bonusEvent: ExplainerReadyEvent = {
      type: "explainer.ready",
      lesson_id: "heart",
      job_id: "job-exp-rbc",
      source: "question",
      part_key: "red-blood-cell",
      title: "Inside a Red Blood Cell",
      segments: [],
      placement: {
        after_segment_id: "seg-3",
        at_end: false,
        reason: "After cardiac muscle cell",
      },
    };

    render(
      <ChaptersStrip
        lessonId="heart"
        scenes={HEART_LESSON.scenes}
        segments={HEART_LESSON.segments}
        checkpoints={HEART_LESSON.checkpoints}
        clearedQuizIds={["quiz-heart-1"]}
        insertedBonuses={[bonusEvent]}
        renderingBonuses={[
          { jobId: "job-render-1", label: "Purkinje fibers", etaSeconds: 18 },
        ]}
        onJumpToChapter={onJump}
        onTriggerCheckpoint={onQuiz}
        onStartBonus={onBonus}
      />
    );

    expect(screen.getByTestId("chapters-strip")).toBeInTheDocument();
    expect(screen.getByTestId("chapter-pill-0")).toHaveAttribute(
      "data-active",
      "true"
    );
    expect(screen.getByTestId("chapter-pill-0")).toHaveTextContent("1.7 m");
    expect(screen.getByTestId("chapter-pill-1")).toHaveTextContent("12 cm");

    // Inline Q1 (cleared ✓) & Q2 (pending ⚡) markers
    expect(screen.getByTestId("chapter-checkpoint-quiz-heart-1")).toHaveTextContent(
      /✓\s*Q1 \+10/
    );
    expect(screen.getByTestId("chapter-checkpoint-quiz-heart-2")).toHaveTextContent(
      /⚡\s*Q2 \+15/
    );

    // Inline ✦ bonus dive-in marker & under-construction building row slotted after current chapter
    expect(screen.getByTestId("chapter-bonus-job-exp-rbc")).toHaveTextContent(
      /✦.*Inside a Red Blood Cell/
    );
    const buildingRow = screen.getByTestId("chapter-rendering-job-render-1");
    expect(buildingRow).toHaveAttribute("data-state", "building");
    expect(buildingRow).toHaveAttribute("role", "status");
    expect(buildingRow).toHaveAttribute("aria-busy", "true");
    expect(buildingRow).toHaveTextContent(/Building:\s*Purkinje fibers.*~18s/i);
    expect(screen.getByTestId("chapter-slot-0")).toContainElement(buildingRow);

    // Click to jump to chapter 2
    fireEvent.click(screen.getByTestId("chapter-pill-1"));
    expect(onJump).toHaveBeenCalledWith(HEART_LESSON.scenes[1]);

    // Click checkpoint Q2
    fireEvent.click(screen.getByTestId("chapter-checkpoint-quiz-heart-2"));
    expect(onQuiz).toHaveBeenCalledWith("quiz-heart-2");

    // Click inserted bonus ✦ pill
    fireEvent.click(screen.getByTestId("chapter-bonus-job-exp-rbc"));
    expect(onBonus).toHaveBeenCalledWith("red-blood-cell");

    // ‹ › pager arrows exist and page horizontally (respecting prefers-reduced-motion)
    const prevBtn = screen.getByTestId("chapters-strip-prev");
    const nextBtn = screen.getByTestId("chapters-strip-next");
    const track = screen.getByTestId("chapters-strip-track");
    expect(prevBtn).toBeInTheDocument();
    expect(nextBtn).toBeInTheDocument();

    Object.defineProperty(track, "clientWidth", { value: 1000, configurable: true });
    Object.defineProperty(track, "scrollWidth", { value: 2000, configurable: true });
    Object.defineProperty(track, "scrollLeft", { value: 0, writable: true, configurable: true });
    const scrollToMock = vi.fn(({ left }: { left?: number }) => {
      if (typeof left === "number") track.scrollLeft = left;
    });
    track.scrollTo = scrollToMock as unknown as typeof track.scrollTo;

    fireEvent.scroll(track);
    expect(prevBtn).toBeDisabled();
    expect(nextBtn).not.toBeDisabled();

    fireEvent.click(nextBtn);
    expect(scrollToMock).toHaveBeenCalledWith(
      expect.objectContaining({ left: 720, behavior: "smooth" })
    );

    // Highlight follows video as sceneIndex advances and auto-scrolls current chapter into view
    const pill5 = screen.getByTestId("chapter-pill-5");
    Object.defineProperty(pill5, "offsetLeft", { value: 1650, configurable: true });
    Object.defineProperty(pill5, "offsetWidth", { value: 270, configurable: true });

    // Respect prefers-reduced-motion: reduce -> behavior: "auto"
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
      act(() => {
        usePlayerStore.getState().setProgress({ sceneIndex: 5 });
      });

      expect(pill5).toHaveAttribute("data-active", "true");
      expect(screen.getByTestId("chapter-pill-0")).toHaveAttribute(
        "data-active",
        "false"
      );
      expect(scrollToMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ behavior: "auto" })
      );
    } finally {
      Object.defineProperty(window, "matchMedia", {
        value: prevMatchMedia,
        configurable: true,
        writable: true,
      });
    }
  });

  it("ControlsPanel shows bonus title during a bonus dive-in and never renders raw bonus job IDs like 'Job Exp Rbc'", () => {
    const bonusEvent: ExplainerReadyEvent = {
      type: "explainer.ready",
      lesson_id: "heart",
      job_id: "job-exp-rbc",
      source: "question",
      part_key: null,
      title: "Inside a Red Blood Cell",
      segments: [],
      placement: {
        after_segment_id: "seg-2",
        at_end: false,
        reason: "After heart wall",
      },
    };

    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      usePlayerStore.getState().startBranch("job-exp-rbc");
    });

    render(
      <ControlsPanel
        scenes={HEART_LESSON.scenes}
        allParts={HEART_LESSON.parts}
        insertedBonuses={[bonusEvent]}
        mobileSheetOpen={false}
        onMobileSheetOpenChange={vi.fn()}
      />
    );

    // While playing the bonus branch, display the bonus level's title (never "Job Exp Rbc")
    expect(screen.getByTestId("controls-part-actions")).toHaveTextContent(
      "Inside a Red Blood Cell"
    );
    expect(screen.queryByText(/Job Exp Rbc/i)).not.toBeInTheDocument();

    // After the bonus dive-in finishes, even if selectedPart still holds the job ID, show nothing
    act(() => {
      usePlayerStore.getState().endBranch();
    });
    expect(screen.queryByTestId("controls-part-actions")).not.toBeInTheDocument();
    expect(screen.queryByText(/Job Exp Rbc/i)).not.toBeInTheDocument();
  });

  it("ControlsPanel owns playback/sound/mic/speed, Talk to AI, selected part actions, ConfirmCard slot, and collapses", () => {
    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("granted");
      usePlayerStore.getState().play();
    });

    const onDiveIn = vi.fn();
    const onCreateDive = vi.fn();
    const onFinish = vi.fn();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    const confirmAction: ConfirmCardAction = {
      badge: "D2",
      title: "Dive into D2 · Tricuspid valve?",
      subtitle: "Prepared dive-in ready",
      onConfirm,
      onCancel,
    };

    render(
      <ControlsPanel
        scenes={HEART_LESSON.scenes}
        allParts={HEART_LESSON.parts}
        confirmCard={confirmAction}
        canFinish={true}
        mobileSheetOpen={false}
        onMobileSheetOpenChange={vi.fn()}
        onDiveInPart={onDiveIn}
        onCreateDiveInPart={onCreateDive}
        onFinishLesson={onFinish}
      />
    );

    const panel = screen.getByTestId("controls-panel");
    expect(panel).toHaveAttribute("data-open", "true");

    // Sound, Mic, Speed controls live in ControlsPanel
    fireEvent.click(screen.getByTestId("controls-sound"));
    expect(usePlayerStore.getState().muted).toBe(false);

    fireEvent.click(screen.getByTestId("controls-speed"));
    expect(useSessionStore.getState().speed).toBe(1.25);

    // 🎙 Talk to AI pauses playback for voice listening
    fireEvent.click(screen.getByTestId("controls-talk-to-ai"));
    expect(usePlayerStore.getState().status).toBe("paused");
    expect(screen.getByTestId("controls-mic")).toHaveAttribute(
      "data-mic-active",
      "true"
    );

    // ConfirmCard slot renders #62's "Dive into D2?" card and handles click
    expect(screen.getByTestId("controls-confirm-slot")).toHaveAttribute(
      "data-empty",
      "false"
    );
    expect(screen.getByTestId("confirm-card")).toHaveTextContent(
      /Dive into D2 · Tricuspid valve\?/i
    );
    fireEvent.click(screen.getByTestId("confirm-card-accept"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("confirm-card-cancel"));
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Selecting the scene's dive door ("heart") shows "Dive in ↓"
    act(() => {
      usePlayerStore.getState().selectPart("heart");
    });
    fireEvent.click(screen.getByTestId("controls-part-dive-in"));
    expect(onDiveIn).toHaveBeenCalledWith("heart");

    // Selecting a non-dive part ("aorta") shows "✨ Create dive-in"
    act(() => {
      usePlayerStore.getState().selectPart("aorta");
    });
    fireEvent.click(screen.getByTestId("controls-part-create-dive"));
    expect(onCreateDive).toHaveBeenCalledWith("aorta");

    // Finish button in ControlsPanel triggers onFinishLesson
    fireEvent.click(screen.getByTestId("controls-finish-btn"));
    expect(onFinish).toHaveBeenCalledTimes(1);

    // Collapse to thin rail and expand back
    fireEvent.click(screen.getByTestId("controls-panel-toggle"));
    expect(panel).toHaveAttribute("data-open", "false");
    fireEvent.click(screen.getByTestId("controls-panel-toggle"));
    expect(panel).toHaveAttribute("data-open", "true");
  });

  it("ConfirmCard handles Enter (accept) and Escape (cancel) keyboard shortcuts", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    render(
      <ConfirmCard
        action={{
          badge: "D2",
          title: "Dive into D2 · Left ventricle?",
          onConfirm,
          onCancel,
        }}
      />
    );

    fireEvent.keyDown(window, { key: "Enter" });
    expect(onConfirm).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("EndScreen displays score, streak, live leaderboard, share link action, and replay button", async () => {
    act(() => {
      usePlayerStore.getState().setPointsAndStreak(25, 2);
    });

    const onReplay = vi.fn();
    render(
      <EndScreen
        lessonId="heart"
        title="Journey Into a Heartbeat"
        outro="Every beat starts with ATP."
        onReplay={onReplay}
      />
    );

    expect(screen.getByTestId("end-screen-score")).toHaveTextContent("25 XP");
    expect(screen.getByTestId("end-screen-streak")).toHaveTextContent("2");
    expect(screen.getByTestId("end-screen-leaderboard")).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText("Maya")).toBeInTheDocument();
      expect(screen.getByText("Leo")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("end-screen-share"));
    await waitFor(() => {
      expect(screen.getByTestId("end-screen-share-url")).toHaveTextContent(
        /\/play\/heart-demo/
      );
    });

    fireEvent.click(screen.getByTestId("end-screen-replay"));
    expect(onReplay).toHaveBeenCalledTimes(1);
  });

  it("LessonShell v2 renders TopBar + ChaptersStrip + ControlsPanel, never shows leaderboard before Finish, and opens EndScreen on Finish click", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve()
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    render(<LessonShell lessonId="heart" />);

    expect(screen.getByTestId("lesson-topbar")).toBeInTheDocument();
    expect(screen.getByTestId("chapters-strip")).toBeInTheDocument();
    expect(screen.getByTestId("start-gate")).toBeInTheDocument();
    expect(screen.getByTestId("controls-panel")).toHaveAttribute(
      "data-open",
      "true"
    );

    // Leaderboard is hidden during the lesson
    expect(screen.queryByTestId("end-screen")).not.toBeInTheDocument();
    expect(
      document.querySelector('[data-stub="LeaderboardPanel"]')
    ).not.toBeInTheDocument();

    // No bottom clutter
    expect(
      document.querySelector('[data-stub="VoiceLayer"]')
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/push to talk/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId("quiz-preview-trigger")).not.toBeInTheDocument();

    // Share is reachable from the TopBar overflow menu
    fireEvent.click(screen.getByTestId("topbar-menu"));
    expect(screen.getByTestId("topbar-share-menu")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("topbar-share-action"));
    await waitFor(() => {
      expect(screen.getByTestId("topbar-share-path")).toHaveTextContent(
        "/play/heart-demo"
      );
    });

    // Reaching status="ended" shows Finish CTA — leaderboard is STILL hidden!
    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      usePlayerStore.getState().setStatus("ended");
    });

    expect(screen.getByTestId("lesson-finish-gate")).toBeInTheDocument();
    expect(screen.getByTestId("finish-lesson-btn")).toBeInTheDocument();
    expect(screen.queryByTestId("end-screen")).not.toBeInTheDocument();
    expect(
      document.querySelector('[data-stub="LeaderboardPanel"]')
    ).not.toBeInTheDocument();

    // Clicking Finish opens EndScreen with score, streak, leaderboard, share & replay
    fireEvent.click(screen.getByTestId("finish-lesson-btn"));
    expect(screen.getByTestId("end-screen")).toBeInTheDocument();
    expect(
      document.querySelector('[data-stub="LeaderboardPanel"]')
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText("Maya")).toBeInTheDocument();
    });

    // Clicking Replay closes EndScreen and hides leaderboard again
    fireEvent.click(screen.getByTestId("end-screen-replay"));
    expect(screen.queryByTestId("end-screen")).not.toBeInTheDocument();
    expect(
      document.querySelector('[data-stub="LeaderboardPanel"]')
    ).not.toBeInTheDocument();
  });

  it("renders LessonShell in the Field Guide brand with plate number header, wordmark SVG, and light Field Guide classes (#94)", () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve()
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    render(<LessonShell lessonId="heart" />);

    expect(screen.getByTestId("lesson-shell")).toHaveClass("lesson-field-guide");
    expect(screen.getByTestId("stage-plate")).toBeInTheDocument();
    expect(screen.getByTestId("stage-plate")).toHaveTextContent(/Plate 01/i);

    const homeLink = screen.getByRole("link", { name: /wonderdive home/i });
    expect(homeLink.querySelector("svg")).not.toBeNull();
  });

  it("resets selectedPart ('Secondary Cone'), selectedArea, confirm card, quiz state, and StartGate when switching lessons (#136)", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve()
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    // 1. Open volcano demo, unlock audio, select "secondary-cone", select an area, open a confirm card & quiz
    const { unmount } = render(<LessonShell lessonId="demo-volcano" />);

    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      usePlayerStore.getState().setProgress({ lessonId: "demo-volcano" });
      usePlayerStore.getState().selectPart("secondary-cone");
      usePlayerStore.getState().selectArea({
        sceneId: "scene-0",
        bbox: { x: 10, y: 10, width: 120, height: 80 },
      });
      usePlayerStore.getState().enterQuiz("quiz-volcano-1");
      setPendingConfirmCard({
        badge: "D1",
        title: "Dive into D1 · Secondary Cone?",
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
      });
    });

    expect(screen.getByTestId("controls-part-actions")).toHaveTextContent(
      /Secondary Cone/i
    );
    expect(screen.getByTestId("confirm-card")).toHaveTextContent(
      /Secondary Cone/i
    );

    // 2. Navigate away (unmount) and open a brand-new lesson (/lesson/heart)
    unmount();
    render(<LessonShell lessonId="heart" />);

    // StartGate (BuildProgress) is shown again, Play in ControlsPanel is disabled, and zero volcano state leaks!
    await waitFor(() => {
      expect(useSessionStore.getState().audioUnlocked).toBe(false);
    });
    expect(screen.getByTestId("start-gate")).toBeInTheDocument();
    expect(screen.getByTestId("build-progress")).toBeInTheDocument();
    expect(screen.getByTestId("controls-play-pause")).toBeDisabled();
    expect(usePlayerStore.getState().selectedPart).toBeNull();
    expect(usePlayerStore.getState().selectedArea).toBeNull();
    expect(usePlayerStore.getState().activeQuizId).toBeNull();
    expect(screen.queryByText(/Secondary Cone/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId("controls-part-actions")).not.toBeInTheDocument();
    expect(screen.queryByTestId("confirm-card")).not.toBeInTheDocument();
  });

  it("never renders '★ All Chapters Complete' or Finish while the lesson is still building (#136)", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve()
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    const partialBuildingLesson: LessonResponse = {
      ...HEART_LESSON,
      id: "building-lesson-136",
      status: "building",
      scenes: HEART_LESSON.scenes.slice(0, 2),
      segments: HEART_LESSON.segments.slice(0, 2),
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(partialBuildingLesson), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      act(() => {
        useSessionStore.getState().setAudioUnlocked(true);
        usePlayerStore.getState().reset("building-lesson-136");
      });

      render(<LessonShell lessonId="building-lesson-136" />);

      await waitFor(() => {
        expect(screen.getByTestId("chapter-pill-1")).toBeInTheDocument();
      });

      // Even if sceneIndex reaches the last currently-known chapter or status were "ended",
      // "All Chapters Complete" and Controls Finish MUST NOT appear while status === "building"!
      act(() => {
        usePlayerStore.getState().setProgress({ sceneIndex: 1 });
        usePlayerStore.getState().setStatus("ended");
      });

      expect(
        screen.queryByTestId("lesson-finish-gate")
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("controls-finish-btn")
      ).not.toBeInTheDocument();
    } finally {
      globalThis.fetch = originalFetch;
      vi.unstubAllEnvs();
    }
  });

  it("renders no Play button on the stage in any state, keeps status === 'playing' 1 s after sidebar Play with pointer over the stage, and re-arms hover after leave + re-enter (#165)", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve()
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    window.history.replaceState({}, "", "/lesson/heart?buildSpeed=0.01");

    try {
      render(<LessonShell lessonId="heart" />);

      const stagePlate = screen.getByTestId("stage-plate");
      const stageEl = screen.getByTestId("player-stage");
      const sidebarPlayBtn = screen.getByTestId("controls-play-pause");

      // 1. Building state: no stage Play button anywhere inside stagePlate
      expect(screen.queryByTestId("start-gate-play")).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("start-gate-play-anyway")
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId("build-progress").querySelectorAll("button")
      ).toHaveLength(0);

      // 2. Ready-to-start state: wait for sidebar Play to enable; still zero stage Play buttons
      await waitFor(
        () => {
          expect(sidebarPlayBtn).not.toBeDisabled();
        },
        { timeout: 4000 }
      );
      expect(screen.queryByTestId("start-gate-play")).not.toBeInTheDocument();
      expect(
        screen.getByTestId("build-progress").querySelectorAll("button")
      ).toHaveLength(0);
      expect(screen.getByTestId("build-ready-callout")).toHaveTextContent(
        /press Play in Controls/i
      );

      // 3. Pointer is resting over the stage when sidebar Play is clicked
      fireEvent.pointerEnter(stageEl, { clientX: 480, clientY: 320 });
      fireEvent.pointerMove(stageEl, { clientX: 480, clientY: 320 });

      await act(async () => {
        fireEvent.click(sidebarPlayBtn);
      });

      await waitFor(() => {
        expect(useSessionStore.getState().audioUnlocked).toBe(true);
        expect(usePlayerStore.getState().status).toBe("playing");
      });

      // Wait > 1.0 s (well past Player's 250ms armHoverSoon timer) with pointer still over stage
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1050));
      });
      fireEvent.pointerMove(stageEl, { clientX: 500, clientY: 330 });
      expect(usePlayerStore.getState().status).toBe("playing");

      // 4. Leaving and re-entering the stage re-arms hover-to-pause cleanly
      fireEvent.pointerLeave(stageEl);
      fireEvent.pointerEnter(stageEl, { clientX: 490, clientY: 325 });
      fireEvent.pointerMove(stageEl, { clientX: 490, clientY: 325 });
      expect(usePlayerStore.getState().status).toBe("paused");

      // Paused at start: still zero Play buttons inside stagePlate
      const stageButtonsWhilePaused = Array.from(
        stagePlate.querySelectorAll("button")
      ).filter((btn) => /\bplay\b/i.test(btn.textContent ?? ""));
      expect(stageButtonsWhilePaused).toHaveLength(0);
    } finally {
      window.history.replaceState({}, "", "/");
    }
  });
});

describe("Issue #130: Under-construction blinking dive-in row in ChaptersStrip", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetLessonNotifications();
    useSessionStore.getState().resetSession();
    usePlayerStore.getState().reset("heart");
  });

  afterEach(() => {
    resetLessonNotifications();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("merges shared BonusNotifications jobs with renderingBonuses (deduped), slots after the part's scene or active chapter, and blinks with construction styling", () => {
    act(() => {
      // Learner is currently on chapter 2 (sceneIndex = 1)
      usePlayerStore.getState().setProgress({ sceneIndex: 1 });
      syncNotificationRenderingJobs([
        // "Myocardium" belongs to scene 2 -> should slot after chapter-pill-2
        { jobId: "job-exp-myocardium", label: "Myocardium", etaSeconds: 20 },
        // "Selected area" has no part -> should slot after active chapter (scene 1)
        { jobId: "job-area-heart", label: "Selected area", etaSeconds: 16 },
      ]);
    });

    render(
      <ChaptersStrip
        lessonId="heart"
        scenes={HEART_LESSON.scenes}
        segments={HEART_LESSON.segments}
        checkpoints={HEART_LESSON.checkpoints}
        clearedQuizIds={[]}
        insertedBonuses={[]}
        renderingBonuses={[
          // Duplicate of shared store job -> must be deduped by jobId
          { jobId: "job-exp-myocardium", label: "Myocardium", etaSeconds: 20 },
        ]}
        onJumpToChapter={vi.fn()}
        onTriggerCheckpoint={vi.fn()}
        onStartBonus={vi.fn()}
      />
    );

    const myocardiumRows = screen.getAllByTestId(
      "chapter-rendering-job-exp-myocardium"
    );
    expect(myocardiumRows).toHaveLength(1);
    const myocardiumRow = myocardiumRows[0]!;

    expect(myocardiumRow.tagName).toBe("SPAN");
    expect(myocardiumRow).toHaveAttribute("role", "status");
    expect(myocardiumRow).toHaveAttribute("aria-busy", "true");
    expect(myocardiumRow).toHaveAttribute("data-state", "building");
    expect(myocardiumRow).toHaveAttribute(
      "title",
      "Under construction: it appears here when ready"
    );
    expect(myocardiumRow.className).toContain(styles.diveBuildingChip);
    expect(myocardiumRow.className).toContain(styles.diveBuildingBlink);
    expect(
      screen.getByTestId("chapter-rendering-spinner-job-exp-myocardium")
    ).toBeInTheDocument();
    expect(myocardiumRow).toHaveTextContent("Building: Myocardium");
    expect(myocardiumRow).toHaveTextContent("~20s");

    // Placed right after Scene 2 ("Layers of the heart wall"), NOT at the end of the strip
    expect(screen.getByTestId("chapter-slot-2")).toContainElement(myocardiumRow);
    expect(screen.getByTestId("chapter-slot-5")).not.toContainElement(
      myocardiumRow
    );

    // Area job placed right after active Scene 1 ("The human heart")
    const areaRow = screen.getByTestId("chapter-rendering-job-area-heart");
    expect(screen.getByTestId("chapter-slot-1")).toContainElement(areaRow);
    expect(areaRow).toHaveTextContent("Building: Selected area");
    expect(areaRow).toHaveTextContent("~16s");
  });

  it("auto-scrolls the strip horizontally when a new building row appears out of view", () => {
    render(
      <ChaptersStrip
        lessonId="heart"
        scenes={HEART_LESSON.scenes}
        segments={HEART_LESSON.segments}
        checkpoints={HEART_LESSON.checkpoints}
        clearedQuizIds={[]}
        insertedBonuses={[]}
        renderingBonuses={[]}
        onJumpToChapter={vi.fn()}
        onTriggerCheckpoint={vi.fn()}
        onStartBonus={vi.fn()}
      />
    );

    const track = screen.getByTestId("chapters-strip-track");
    Object.defineProperty(track, "clientWidth", {
      value: 800,
      configurable: true,
    });
    Object.defineProperty(track, "scrollWidth", {
      value: 2200,
      configurable: true,
    });
    Object.defineProperty(track, "scrollLeft", {
      value: 0,
      writable: true,
      configurable: true,
    });
    track.getBoundingClientRect = () =>
      ({
        left: 0,
        right: 800,
        top: 0,
        bottom: 44,
        width: 800,
        height: 44,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    const scrollToMock = vi.fn(({ left }: { left?: number }) => {
      if (typeof left === "number") track.scrollLeft = left;
    });
    track.scrollTo = scrollToMock as unknown as typeof track.scrollTo;

    const origGetBCR = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.dataset?.testid === "chapter-rendering-job-exp-adenine") {
          return {
            left: 1620,
            right: 1810,
            top: 8,
            bottom: 36,
            width: 190,
            height: 28,
            x: 1620,
            y: 8,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return origGetBCR.call(this);
      }
    );

    act(() => {
      // "Adenine" belongs to scene 5 (far right of strip)
      syncNotificationRenderingJobs([
        { jobId: "job-exp-adenine", label: "Adenine", etaSeconds: 20 },
      ]);
    });

    expect(screen.getByTestId("chapter-slot-5")).toContainElement(
      screen.getByTestId("chapter-rendering-job-exp-adenine")
    );
    expect(scrollToMock).toHaveBeenCalledWith(
      expect.objectContaining({
        left: expect.any(Number),
        behavior: "smooth",
      })
    );
    expect(track.scrollLeft).toBeGreaterThan(800);
  });

  it("turns the building row into the ✦ bonus chip in the same slot with a short highlight on explainer.ready", () => {
    vi.useFakeTimers();

    act(() => {
      syncNotificationRenderingJobs([
        { jobId: "job-exp-myocardium", label: "Myocardium", etaSeconds: 20 },
      ]);
    });

    const { rerender } = render(
      <ChaptersStrip
        lessonId="heart"
        scenes={HEART_LESSON.scenes}
        segments={HEART_LESSON.segments}
        checkpoints={HEART_LESSON.checkpoints}
        clearedQuizIds={[]}
        insertedBonuses={[]}
        renderingBonuses={[]}
        onJumpToChapter={vi.fn()}
        onTriggerCheckpoint={vi.fn()}
        onStartBonus={vi.fn()}
      />
    );

    const slot2 = screen.getByTestId("chapter-slot-2");
    expect(slot2).toContainElement(
      screen.getByTestId("chapter-rendering-job-exp-myocardium")
    );

    const readyEvent: ExplainerReadyEvent = {
      type: "explainer.ready",
      lesson_id: "heart",
      job_id: "job-exp-myocardium",
      source: "part",
      part_key: "myocardium",
      title: "Dive into Myocardium",
      segments: [],
      placement: {
        after_segment_id: "seg-2",
        at_end: false,
        reason: "Placed after scene 2",
      },
    };

    act(() => {
      syncNotificationRenderingJobs([]);
    });

    rerender(
      <ChaptersStrip
        lessonId="heart"
        scenes={HEART_LESSON.scenes}
        segments={HEART_LESSON.segments}
        checkpoints={HEART_LESSON.checkpoints}
        clearedQuizIds={[]}
        insertedBonuses={[readyEvent]}
        renderingBonuses={[]}
        onJumpToChapter={vi.fn()}
        onTriggerCheckpoint={vi.fn()}
        onStartBonus={vi.fn()}
      />
    );

    expect(
      screen.queryByTestId("chapter-rendering-job-exp-myocardium")
    ).not.toBeInTheDocument();

    const bonusChip = screen.getByTestId("chapter-bonus-job-exp-myocardium");
    expect(slot2).toContainElement(bonusChip);
    expect(bonusChip).toHaveTextContent(/✦.*Dive into Myocardium/);
    expect(bonusChip).toHaveAttribute("data-highlighted", "true");
    expect(bonusChip.className).toContain(styles.bonusReadyHighlight);

    // Highlight clears automatically after ~1.6 s
    act(() => {
      vi.advanceTimersByTime(BONUS_READY_HIGHLIGHT_MS + 50);
    });
    expect(bonusChip).toHaveAttribute("data-highlighted", "false");
  });

  it("shows 'Couldn't build' for ~3 s on explainer.failed and then removes the row", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve()
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    render(<LessonShell lessonId="heart" />);

    await waitFor(() => {
      expect(screen.getByTestId("chapter-slot-1")).toBeInTheDocument();
    });

    vi.useFakeTimers();

    act(() => {
      usePlayerStore.getState().setProgress({ sceneIndex: 1 });
      syncNotificationRenderingJobs([
        {
          jobId: "job-exp-tricuspid-valve",
          label: "Tricuspid valve",
          etaSeconds: 20,
        },
      ]);
    });

    const slot1 = screen.getByTestId("chapter-slot-1");
    expect(slot1).toContainElement(
      screen.getByTestId("chapter-rendering-job-exp-tricuspid-valve")
    );
    expect(
      screen.getByTestId("chapter-rendering-job-exp-tricuspid-valve")
    ).toHaveAttribute("data-state", "building");

    await act(async () => {
      syncNotificationRenderingJobs([]);
      broadcastFixtureRealtimeEvent({
        type: "explainer.failed",
        lesson_id: "heart",
        job_id: "job-exp-tricuspid-valve",
        message: "F13 draw timed out",
        sources: [],
      });
      await vi.advanceTimersByTimeAsync(20);
    });

    const failedRow = screen.getByTestId(
      "chapter-rendering-job-exp-tricuspid-valve"
    );
    expect(slot1).toContainElement(failedRow);
    expect(failedRow).toHaveAttribute("data-state", "failed");
    expect(failedRow).toHaveAttribute("aria-busy", "false");
    expect(failedRow).toHaveTextContent("Couldn't build");

    act(() => {
      vi.advanceTimersByTime(BONUS_FAILED_DISPLAY_MS + 50);
    });

    expect(
      screen.queryByTestId("chapter-rendering-job-exp-tricuspid-valve")
    ).not.toBeInTheDocument();
  });

  it("respects prefers-reduced-motion: no blink or spinner animation classes, static stripes + 'Building…' text", () => {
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
      act(() => {
        syncNotificationRenderingJobs([
          { jobId: "job-exp-lung", label: "Lung", etaSeconds: 20 },
        ]);
      });

      render(
        <ChaptersStrip
          lessonId="heart"
          scenes={HEART_LESSON.scenes}
          segments={HEART_LESSON.segments}
          checkpoints={HEART_LESSON.checkpoints}
          clearedQuizIds={[]}
          insertedBonuses={[]}
          renderingBonuses={[]}
          onJumpToChapter={vi.fn()}
          onTriggerCheckpoint={vi.fn()}
          onStartBonus={vi.fn()}
        />
      );

      const row = screen.getByTestId("chapter-rendering-job-exp-lung");
      expect(row).toHaveAttribute("data-state", "building");
      expect(row.className).toContain(styles.diveBuildingChip);
      expect(row.className).not.toContain(styles.diveBuildingBlink);
      expect(row.className).not.toMatch(/animate-/);
      expect(
        screen.queryByTestId("chapter-rendering-spinner-job-exp-lung")
      ).not.toBeInTheDocument();
      // Reduced motion: no flying token, only the static arrival highlight on the row
      expect(
        screen.queryByTestId("dive-trigger-flight-token")
      ).not.toBeInTheDocument();
      expect(row).toHaveAttribute("data-arrival-highlight", "true");
      expect(row.className).toContain(
        styles.diveBuildingArrivalHighlightStatic
      );
      expect(row).toHaveTextContent("Building… Lung");
      expect(row).toHaveTextContent("~20s");
    } finally {
      Object.defineProperty(window, "matchMedia", {
        value: prevMatchMedia,
        configurable: true,
        writable: true,
      });
    }
  });

  it("renders 'Bonus Level Ready' in ControlsPanel below Selected Part (never over stage), keeps bell count on Keep watching, and shows only bell badge when sidebar is collapsed", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve()
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    render(<LessonShell lessonId="heart" />);

    await waitFor(() => {
      expect(screen.getByTestId("controls-panel")).toHaveAttribute(
        "data-open",
        "true"
      );
    });

    vi.useFakeTimers();

    await act(async () => {
      useSessionStore.getState().setAudioUnlocked(true);
      usePlayerStore.getState().play();
      broadcastFixtureRealtimeEvent({
        type: "explainer.ready",
        lesson_id: "heart",
        job_id: "job-exp-lung",
        source: "part",
        part_key: "lung",
        title: "Dive into Lung",
        segments: [],
        placement: {
          after_segment_id: "seg-0",
          at_end: false,
          reason: "After chapter 1",
        },
      });
      await vi.advanceTimersByTimeAsync(20);
    });

    // No floating preview over the stage; card lives in ControlsPanel below Selected Part
    expect(
      screen.queryByTestId("notification-preview")
    ).not.toBeInTheDocument();

    const panel = screen.getByTestId("controls-panel");
    const partSection = panel.querySelector(
      '[data-testid="controls-part-section"]'
    )!;
    const readySlot = panel.querySelector(
      '[data-testid="controls-bonus-ready-slot"]'
    )!;
    expect(partSection).not.toBeNull();
    expect(readySlot).not.toBeNull();
    expect(readySlot).toHaveAttribute("data-empty", "false");
    expect(
      partSection.compareDocumentPosition(readySlot) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    const card = readySlot.querySelector('[data-testid="bonus-ready-toast"]')!;
    expect(card).not.toBeNull();
    expect(card).toHaveAttribute("data-highlighted", "true");
    expect(card).toHaveTextContent(/★ Bonus Level Ready/i);
    expect(card).toHaveTextContent(/Dive into Lung/i);
    expect(screen.getByTestId("notification-bell-badge")).toHaveTextContent(
      "1"
    );

    // Arrival highlight settles after ~1.6 s while card stays docked in sidebar
    act(() => {
      vi.advanceTimersByTime(SIDEBAR_BONUS_HIGHLIGHT_MS + 50);
    });
    expect(card).toHaveAttribute("data-highlighted", "false");

    // Clicking 'Keep watching' closes the sidebar card while bell keeps its count (1)
    fireEvent.click(
      readySlot.querySelector('[data-testid="bonus-keep-watching-btn"]')!
    );
    expect(readySlot).toHaveAttribute("data-empty", "true");
    expect(screen.getByTestId("notification-bell-badge")).toHaveTextContent(
      "1"
    );

    // Collapse the right sidebar -> new explainer.ready shows ONLY the bell badge (no card over stage)
    fireEvent.click(screen.getByTestId("controls-panel-toggle"));
    expect(panel).toHaveAttribute("data-open", "false");

    await act(async () => {
      broadcastFixtureRealtimeEvent({
        type: "explainer.ready",
        lesson_id: "heart",
        job_id: "job-exp-aorta",
        source: "part",
        part_key: "aorta",
        title: "Dive into Aorta",
        segments: [],
        placement: {
          after_segment_id: "seg-0",
          at_end: false,
          reason: "After chapter 1",
        },
      });
      await vi.advanceTimersByTimeAsync(20);
    });

    expect(
      screen.queryByTestId("notification-preview")
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("bonus-ready-toast")).not.toBeInTheDocument();
    expect(screen.getByTestId("notification-bell-badge")).toHaveTextContent(
      "2"
    );

    // Expanding sidebar reveals the ready card below Selected Part; 'Watch now' launches branch
    fireEvent.click(screen.getByTestId("controls-panel-toggle"));
    expect(panel).toHaveAttribute("data-open", "true");
    const reopenedWatchBtn = panel.querySelector(
      '[data-testid="bonus-watch-now-btn"]'
    )!;
    expect(reopenedWatchBtn).not.toBeNull();
    fireEvent.click(reopenedWatchBtn);
    expect(usePlayerStore.getState().status).toBe("branch");
    expect(usePlayerStore.getState().activeBranchPart).toBe("aorta");
    expect(screen.getByTestId("notification-bell-badge")).toHaveTextContent(
      "1"
    );
  });

  it("renders learner on-demand dive-ins in the segment bar with blinking construction pill while building and warm ochre ✦ pills ('Your dive-in: <title>') when ready", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve()
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    render(<LessonShell lessonId="heart" />);

    const timeline = await screen.findByTestId("block-timeline");
    expect(timeline).toBeInTheDocument();

    act(() => {
      usePlayerStore.getState().setProgress({ sceneIndex: 0 });
      syncNotificationRenderingJobs([
        { jobId: "job-exp-lung", label: "Lung", etaSeconds: 20 },
      ]);
    });

    const segBuilding = await screen.findByTestId(
      "segment-dive-building-job-exp-lung"
    );
    expect(timeline).toContainElement(segBuilding);
    expect(segBuilding).toHaveAttribute("data-block-status", "building");
    expect(segBuilding).toHaveAttribute("data-block-on-demand", "true");
    expect(segBuilding).toHaveAttribute(
      "title",
      "Building your dive-in: Lung"
    );
    expect(segBuilding.className).toContain(styles.diveBuildingBlink);
    expect(segBuilding).toHaveTextContent("✦");

    await act(async () => {
      syncNotificationRenderingJobs([]);
      broadcastFixtureRealtimeEvent({
        type: "explainer.ready",
        lesson_id: "heart",
        job_id: "job-exp-lung",
        source: "part",
        part_key: "lung",
        title: "Dive into Lung",
        segments: [
          {
            ...HEART_LESSON.segments[0]!,
            id: "job-exp-lung-seg-0",
            idx: 0,
            scene: 0,
          },
        ],
        placement: {
          after_segment_id: "seg-0",
          at_end: false,
          reason: "After chapter 1",
        },
      });
    });

    await waitFor(() => {
      expect(
        screen.queryByTestId("segment-dive-building-job-exp-lung")
      ).not.toBeInTheDocument();
      const readySegBtn = timeline.querySelector<HTMLButtonElement>(
        'button[data-block-id="job-exp-lung-seg-0"]'
      );
      expect(readySegBtn).not.toBeNull();
      expect(readySegBtn).toHaveAttribute("data-block-bonus", "true");
      expect(readySegBtn).toHaveAttribute("data-block-on-demand", "true");
      expect(readySegBtn).toHaveAttribute(
        "title",
        "Your dive-in: Dive into Lung"
      );
      expect(readySegBtn).toHaveTextContent("✦");
    });
  });

  it("launches a ~600 ms flying ✦ token from the selected part's position up to the new blinking row and bumps the row on landing", () => {
    vi.useFakeTimers();

    const { unmount } = render(
      <div>
        <div data-testid="player-stage">
          <button
            type="button"
            data-part-key="lung"
            style={{ left: "340px", top: "420px" }}
          >
            D3
          </button>
        </div>
        <ChaptersStrip
          lessonId="heart"
          scenes={HEART_LESSON.scenes}
          segments={HEART_LESSON.segments}
          checkpoints={HEART_LESSON.checkpoints}
          clearedQuizIds={[]}
          insertedBonuses={[]}
          renderingBonuses={[]}
          onJumpToChapter={vi.fn()}
          onTriggerCheckpoint={vi.fn()}
          onStartBonus={vi.fn()}
        />
      </div>
    );

    const partBtn = document.querySelector<HTMLElement>(
      'button[data-part-key="lung"]'
    )!;
    partBtn.getBoundingClientRect = () =>
      ({
        left: 330,
        top: 410,
        right: 358,
        bottom: 438,
        width: 28,
        height: 28,
        x: 330,
        y: 410,
        toJSON: () => ({}),
      }) as DOMRect;

    act(() => {
      usePlayerStore.getState().selectPart("lung");
      syncNotificationRenderingJobs([
        { jobId: "job-exp-lung", label: "Lung", etaSeconds: 20 },
      ]);
    });

    const token = screen.getByTestId("dive-trigger-flight-token");
    expect(token).toHaveTextContent("✦");
    expect(token).toHaveAttribute("data-job-id", "job-exp-lung");
    expect(token.style.left).toBe("344px");
    expect(token.style.top).toBe("424px");

    const row = screen.getByTestId("chapter-rendering-job-exp-lung");
    expect(row).toHaveAttribute("data-bumped", "false");

    // At 600 ms, flight completes and the row performs its tiny landing bump
    act(() => {
      vi.advanceTimersByTime(DIVE_TRIGGER_FLIGHT_MS);
    });

    expect(
      screen.queryByTestId("dive-trigger-flight-token")
    ).not.toBeInTheDocument();
    expect(row).toHaveAttribute("data-bumped", "true");
    expect(row.className).toContain(styles.diveBuildingLandingBump);

    // After the ~380 ms bump settles, the row resumes its normal 1.2 s construction blink
    act(() => {
      vi.advanceTimersByTime(DIVE_ROW_BUMP_MS + 50);
    });
    expect(row).toHaveAttribute("data-bumped", "false");
    expect(row.className).toContain(styles.diveBuildingBlink);

    unmount();
  });
});
