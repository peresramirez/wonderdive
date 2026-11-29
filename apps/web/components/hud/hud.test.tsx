import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hud } from "@/components/hud/Hud";
import { playClockTickSound } from "@/components/hud/sfx";
import { recordLessonMistake, resetAllMistakes } from "@/lib/mistakes-store";
import { usePlayerStore } from "@/lib/player-store";

describe("Hud & Clock Tick SFX (Issues #14 & #133)", () => {
  beforeEach(() => {
    resetAllMistakes();
    usePlayerStore.getState().reset("heart");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders level counter, scale, count-up points, streak flame, strike counter (✗), build progress, and muted-by-default sound toggle", async () => {
    render(<Hud lessonId="heart" />);

    await waitFor(() => {
      expect(screen.getByTestId("hud-level")).toHaveTextContent("LVL");
      expect(screen.getByTestId("hud-level")).toHaveTextContent("1/6");
    });

    expect(screen.getByTestId("hud-scale")).toHaveTextContent("1.7 m");
    expect(screen.getByTestId("hud-points")).toHaveAttribute("data-points", "0");
    expect(screen.getByTestId("hud-streak")).toHaveAttribute("data-streak", "0");
    expect(screen.getByTestId("hud-strikes")).toHaveAttribute("data-strikes", "0");
    expect(screen.getByTestId("hud-build-progress")).toHaveTextContent("0%");

    // Sounds are optional and muted by default
    const muteBtn = screen.getByTestId("hud-mute-toggle");
    expect(muteBtn).toHaveAttribute("aria-pressed", "false");
    expect(muteBtn).toHaveTextContent(/muted/i);
    expect(playClockTickSound({ urgent: false })).toBe(false);

    // Toggle SFX on via click and via keyboard `M`
    fireEvent.click(muteBtn);
    expect(usePlayerStore.getState().muted).toBe(false);
    expect(muteBtn).toHaveAttribute("aria-pressed", "true");
    expect(muteBtn).toHaveTextContent(/sfx on/i);

    fireEvent.keyDown(window, { key: "m" });
    expect(usePlayerStore.getState().muted).toBe(true);
    expect(muteBtn).toHaveAttribute("aria-pressed", "false");

    // Award points and record a strike -> verify HUD updates XP, streak, and red strike (✗) counter
    act(() => {
      usePlayerStore.getState().setProgress({
        sceneIndex: 2,
        scaleLabel: "2 cm",
        buildProgress: 75,
      });
      usePlayerStore.getState().awardPoints(15);
    });

    expect(screen.getByTestId("hud-level")).toHaveTextContent("3/6");
    expect(screen.getByTestId("hud-scale")).toHaveTextContent("2 cm");
    expect(screen.getByTestId("hud-build-progress")).toHaveTextContent("75%");
    expect(screen.getByTestId("hud-points-delta")).toHaveTextContent("+15");
    expect(screen.getByTestId("hud-streak")).toHaveAttribute("data-streak", "1");

    await waitFor(() => {
      expect(screen.getByTestId("hud-points")).toHaveTextContent("15");
    });

    act(() => {
      recordLessonMistake("heart", {
        quizId: "quiz-heart-1",
        question: "Which chamber receives oxygenated blood first?",
        chosenAnswer: "Right atrium",
        rightAnswer: "Left atrium",
        why: "Pulmonary veins empty into the left atrium.",
        chapterTitle: "The human heart",
        replay: { scene_idx: 1, segment_idx: 1, t: 7.5 },
      });
    });

    expect(screen.getByTestId("hud-strikes")).toHaveAttribute("data-strikes", "1");
    expect(screen.getByTestId("hud-strikes")).toHaveTextContent(/✗\s*1\s*strike/i);

    // Seek syncs sceneIndex and scaleLabel from loaded heart lesson scenes
    act(() => {
      usePlayerStore.getState().seek(34.09, 4);
    });

    await waitFor(() => {
      expect(screen.getByTestId("hud-level")).toHaveTextContent("5/6");
      expect(screen.getByTestId("hud-scale")).toHaveTextContent("1 µm");
    });
  });
});
