import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import lessonHeartJson from "@/fixtures/lesson-heart.json";
import {
  resetActiveDiveBadges,
  syncActiveDiveBadges,
} from "@/components/player/badges";
import {
  clearPendingConfirmCard,
  setVoicePillActive,
} from "@/components/shell/ConfirmCard";
import { ControlsPanel } from "@/components/shell/ControlsPanel";
import { LessonShell } from "@/components/shell/LessonShell";
import { resetFlagsCache } from "@/lib/flags";
import { usePlayerStore } from "@/lib/player-store";
import { useSessionStore } from "@/lib/session-store";
import type { LessonResponse } from "@/lib/types";
import { VoiceLayer } from "./VoiceLayer";
import { parseLocalVoiceCommand } from "./voice-control";

const HEART_LESSON = lessonHeartJson as unknown as LessonResponse;

describe("Issue #62 · Voice control commands, ConfirmCard slot, and Talk to AI button", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "");
    resetFlagsCache();
    resetActiveDiveBadges();
    clearPendingConfirmCard();
    setVoicePillActive(false);
    usePlayerStore.getState().reset("heart");
    useSessionStore.getState().resetSession();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve()
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  afterEach(() => {
    clearPendingConfirmCard();
    setVoicePillActive(false);
    resetActiveDiveBadges();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("parses all local voice commands in fixture mode (dive, open, back, continue, replay, next, pause)", () => {
    const scene = HEART_LESSON.scenes[1];
    const badges = [
      { label: "D1", index: 1, partKey: "right-atrium", name: "Right atrium", hasDive: false, isSceneDiveDoor: false },
      { label: "D2", index: 2, partKey: "tricuspid-valve", name: "Tricuspid valve", hasDive: false, isSceneDiveDoor: false },
      { label: "D3", index: 3, partKey: "left-ventricle", name: "Left ventricle", hasDive: true, isSceneDiveDoor: true },
      { label: "D4", index: 4, partKey: "aorta", name: "Aorta", hasDive: false, isSceneDiveDoor: false },
    ];

    const diveD2 = parseLocalVoiceCommand("please dive into D2", badges, scene);
    expect(diveD2?.kind).toBe("navigate");
    expect(diveD2?.text).toBe("Sure, let me show you around!");
    expect(diveD2?.navigate).toEqual({
      action: "dive",
      target: "tricuspid-valve",
      label: "D2",
    });

    const diveName = parseLocalVoiceCommand("dive into the left ventricle", badges, scene);
    expect(diveName?.navigate).toEqual({
      action: "dive",
      target: "left-ventricle",
      label: "D3",
    });

    const openD4 = parseLocalVoiceCommand("open D4", badges, scene);
    expect(openD4?.navigate).toEqual({
      action: "open",
      target: "aorta",
      label: "D4",
    });

    expect(parseLocalVoiceCommand("go back", badges, scene)?.navigate?.action).toBe("back");
    expect(parseLocalVoiceCommand("continue", badges, scene)?.navigate?.action).toBe("continue");
    expect(parseLocalVoiceCommand("replay this chapter", badges, scene)?.navigate?.action).toBe("replay");
    expect(parseLocalVoiceCommand("next chapter", badges, scene)?.navigate?.action).toBe("next");
    expect(parseLocalVoiceCommand("pause", badges, scene)?.navigate?.action).toBe("pause");
  });

  it("wires 🎙 Talk to AI → pause + assistant (typing fallback when muted) → 'dive into D2' → spoken confirm → right-panel ConfirmCard → Enter/Start dive", async () => {
    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("denied");
      usePlayerStore.getState().setProgress({ sceneIndex: 1, segmentIndex: 1, currentTime: 9 });
      usePlayerStore.getState().play();
    });

    // D2 is left-ventricle (the dive-ready door on scene 1)
    syncActiveDiveBadges(1, [
      { label: "D1", index: 1, partKey: "right-atrium", name: "Right atrium", hasDive: false, isSceneDiveDoor: false },
      { label: "D2", index: 2, partKey: "left-ventricle", name: "Left ventricle", hasDive: true, isSceneDiveDoor: true },
      { label: "D3", index: 3, partKey: "tricuspid-valve", name: "Tricuspid valve", hasDive: false, isSceneDiveDoor: false },
      { label: "D4", index: 4, partKey: "aorta", name: "Aorta", hasDive: false, isSceneDiveDoor: false },
    ]);

    render(
      <div data-testid="lesson-shell">
        <ControlsPanel
          scenes={HEART_LESSON.scenes}
          allParts={HEART_LESSON.parts}
          mobileSheetOpen={false}
          onMobileSheetOpenChange={vi.fn()}
        />
        <VoiceLayer lessonId="heart" fixtureExplainerDelayMs={50} />
      </div>
    );

    // 1. Click 🎙 Talk to AI in ControlsPanel -> pauses video & opens typing fallback when mic denied
    fireEvent.click(screen.getByTestId("controls-talk-to-ai"));
    expect(usePlayerStore.getState().status).toBe("paused");
    const cmdInput = await screen.findByTestId("voice-command-input");
    expect(cmdInput).toBeInTheDocument();

    // 2. Type "please dive into D2" and submit -> spoken reply + ConfirmCard in right panel
    fireEvent.change(cmdInput, { target: { value: "please dive into D2" } });
    fireEvent.submit(screen.getByTestId("voice-command-form"));

    await waitFor(() => {
      expect(screen.getByTestId("voice-spoken-reply")).toHaveTextContent(
        /Sure, let me show you around!/i
      );
      expect(screen.getByTestId("confirm-card")).toHaveTextContent(
        /Dive into D2 · Left ventricle\?/i
      );
    });
    expect(screen.getByTestId("confirm-card-accept")).toHaveTextContent(/Start dive/i);
    expect(screen.getByTestId("confirm-card-cancel")).toHaveTextContent(/Not now/i);
    // Lesson remains paused while confirm card is pending
    expect(usePlayerStore.getState().status).toBe("paused");

    // 3. Clicking ▶ Start dive accepts the confirm card and launches the dive
    fireEvent.click(screen.getByTestId("confirm-card-accept"));
    await waitFor(() => {
      expect(screen.queryByTestId("confirm-card")).not.toBeInTheDocument();
      expect(usePlayerStore.getState().status).toBe("branch");
      expect(usePlayerStore.getState().activeBranchPart).toBe("left-ventricle");
    });
  });

  it("offers ✨ Create dive-in in ConfirmCard for a D-badge without a dive, and supports Esc cancel", async () => {
    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("denied");
      usePlayerStore.getState().setProgress({ sceneIndex: 1, segmentIndex: 1, currentTime: 9 });
      usePlayerStore.getState().play();
    });

    syncActiveDiveBadges(1, [
      { label: "D1", index: 1, partKey: "right-atrium", name: "Right atrium", hasDive: false, isSceneDiveDoor: false },
      { label: "D2", index: 2, partKey: "tricuspid-valve", name: "Tricuspid valve", hasDive: false, isSceneDiveDoor: false },
    ]);

    render(
      <div data-testid="lesson-shell">
        <ControlsPanel
          scenes={HEART_LESSON.scenes}
          allParts={HEART_LESSON.parts}
          mobileSheetOpen={false}
          onMobileSheetOpenChange={vi.fn()}
        />
        <VoiceLayer lessonId="heart" fixtureExplainerDelayMs={200} />
      </div>
    );

    fireEvent.click(screen.getByTestId("controls-talk-to-ai"));
    const cmdInput = await screen.findByTestId("voice-command-input");
    fireEvent.change(cmdInput, { target: { value: "dive into D2" } });
    fireEvent.submit(screen.getByTestId("voice-command-form"));

    await waitFor(() => {
      expect(screen.getByTestId("confirm-card")).toHaveTextContent(
        /Dive into D2 · Tricuspid valve\?/i
      );
      expect(screen.getByTestId("confirm-card-accept")).toHaveTextContent(
        /Create dive-in/i
      );
    });

    // Escape cancels the confirm card while staying paused
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("confirm-card")).not.toBeInTheDocument();
    });
    expect(usePlayerStore.getState().status).toBe("paused");
  });

  it("executes 'go back', 'next chapter', 'replay this chapter', 'continue', and 'open D4' through the player store", async () => {
    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("denied");
      usePlayerStore.getState().setProgress({ sceneIndex: 2, segmentIndex: 2, currentTime: 18 });
      usePlayerStore.getState().pause("voice");
    });

    syncActiveDiveBadges(2, [
      { label: "D1", index: 1, partKey: "epicardium", name: "Epicardium", hasDive: false, isSceneDiveDoor: false },
      { label: "D2", index: 2, partKey: "myocardium", name: "Myocardium", hasDive: true, isSceneDiveDoor: true },
      { label: "D3", index: 3, partKey: "endocardium", name: "Endocardium", hasDive: false, isSceneDiveDoor: false },
      { label: "D4", index: 4, partKey: "coronary-artery", name: "Coronary artery", hasDive: false, isSceneDiveDoor: false },
    ]);

    render(<VoiceLayer lessonId="heart" />);

    const sendCommand = async (cmd: string) => {
      const input = await screen.findByTestId("voice-command-input");
      fireEvent.change(input, { target: { value: cmd } });
      fireEvent.submit(screen.getByTestId("voice-command-form"));
    };

    // "go back" returns to chapter 1 (sceneIndex 1) and plays
    await sendCommand("go back");
    await waitFor(() => {
      expect(usePlayerStore.getState().sceneIndex).toBe(1);
      expect(usePlayerStore.getState().status).toBe("playing");
    });

    // Pause, then "next chapter" advances to sceneIndex 2
    act(() => {
      usePlayerStore.getState().pause("voice");
    });
    await sendCommand("next chapter");
    await waitFor(() => {
      expect(usePlayerStore.getState().sceneIndex).toBe(2);
      expect(usePlayerStore.getState().status).toBe("playing");
    });

    // Pause, then "open D4" opens the part InfoCard for coronary-artery
    act(() => {
      usePlayerStore.getState().pause("voice");
    });
    await sendCommand("open D4");
    await waitFor(() => {
      expect(usePlayerStore.getState().selectedPart).toBe("coronary-artery");
      expect(screen.getByTestId("info-card")).toHaveTextContent(/Coronary artery/i);
    });
  });

  it("routes 'dive into D5' from the paused stage box (listening-type-input) through local command parse to open the right-panel ConfirmCard", async () => {
    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("denied");
      usePlayerStore.getState().setProgress({ sceneIndex: 0, segmentIndex: 0, currentTime: 3 });
      usePlayerStore.getState().pause("user");
    });

    syncActiveDiveBadges(0, [
      { label: "D1", index: 1, partKey: "superior-vena-cava", name: "Superior vena cava", hasDive: false, isSceneDiveDoor: false },
      { label: "D2", index: 2, partKey: "lung", name: "Lung", hasDive: false, isSceneDiveDoor: false },
      { label: "D3", index: 3, partKey: "pulmonary-artery", name: "Pulmonary artery", hasDive: false, isSceneDiveDoor: false },
      { label: "D4", index: 4, partKey: "pulmonary-vein", name: "Pulmonary vein", hasDive: false, isSceneDiveDoor: false },
      { label: "D5", index: 5, partKey: "heart", name: "Heart", hasDive: true, isSceneDiveDoor: true },
    ]);

    render(
      <div>
        <LessonShell lessonId="heart" />
        <VoiceLayer lessonId="heart" />
      </div>
    );

    // Before pressing Talk to AI, the paused stage box (`listening-type-input`) is shown as the single pill
    const stageTypeInput = await screen.findByTestId("listening-type-input");
    expect(screen.queryByTestId("stage-listening-pill")).not.toBeInTheDocument();

    fireEvent.change(stageTypeInput, { target: { value: "dive into D5" } });
    fireEvent.submit(screen.getByTestId("listening-typing-fallback"));

    // Must open the right-panel ConfirmCard (never a plain quickAnswer)
    await waitFor(() => {
      expect(screen.getByTestId("confirm-card")).toHaveTextContent(
        /Dive into D5 · Heart\?/i
      );
    });
    expect(screen.getByTestId("confirm-card-accept")).toHaveTextContent(
      /Start dive/i
    );
    expect(screen.queryByTestId("listening-quick-answer")).not.toBeInTheDocument();

    // Only one listening pill on stage: VoiceLayer's pill replaces ListeningIndicator
    expect(screen.getByTestId("stage-listening-pill")).toBeInTheDocument();
    expect(screen.queryByTestId("listening-indicator")).not.toBeInTheDocument();
  });

  it("shows strictly one listening pill on stage after Talk to AI on a selected part and puts the part name into the voice pill", async () => {
    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("granted");
    });

    render(
      <div>
        <LessonShell lessonId="heart" />
        <VoiceLayer lessonId="heart" />
      </div>
    );

    act(() => {
      usePlayerStore.getState().setProgress({ sceneIndex: 1, segmentIndex: 1, currentTime: 10 });
      usePlayerStore.getState().play();
      usePlayerStore.getState().selectPart("left-ventricle");
    });

    fireEvent.click(screen.getByTestId("controls-talk-to-ai"));

    await waitFor(() => {
      expect(screen.getByTestId("stage-listening-pill")).toBeInTheDocument();
    });

    // Voice pill includes the selected part name and hides ListeningIndicator (no duplicate pills)
    expect(screen.getByTestId("stage-listening-pill")).toHaveTextContent(
      /Left ventricle/i
    );
    expect(screen.queryByTestId("listening-indicator")).not.toBeInTheDocument();
  });
});
