import { describe, expect, it, vi } from "vitest";
import {
  createPlayerStore,
  PlayerEventEmitter,
  type PlayerStatus,
} from "@/lib/player-store";

describe("player-store", () => {
  it("supports all §7 states, core actions, points/streak, rewind, and event emitter", () => {
    const emitter = new PlayerEventEmitter();
    const store = createPlayerStore(emitter);

    const seenTransitions: Array<{ prev: PlayerStatus; next: PlayerStatus }> = [];
    const onSeek = vi.fn();
    const onQuiz = vi.fn();
    const onBranch = vi.fn();

    const offState = emitter.on("stateChange", (ev) => seenTransitions.push(ev));
    emitter.on("seek", onSeek);
    emitter.on("enterQuiz", onQuiz);
    emitter.on("startBranch", onBranch);

    expect(store.getState().status).toBe("building");
    expect(store.getState().points).toBe(0);
    expect(store.getState().streak).toBe(0);

    store.getState().play();
    expect(store.getState().status).toBe("playing");

    store.getState().seek(16.0, 2);
    expect(store.getState().currentTime).toBe(16.0);
    expect(store.getState().segmentIndex).toBe(2);
    expect(onSeek).toHaveBeenCalledWith({ time: 16.0, segmentIndex: 2 });

    store.getState().selectPart("left-ventricle");
    expect(store.getState().selectedPart).toBe("left-ventricle");

    store.getState().pause("hover");
    expect(store.getState().status).toBe("paused");

    store.getState().setStatus("listening");
    expect(store.getState().status).toBe("listening");

    store.getState().setStatus("answering");
    expect(store.getState().status).toBe("answering");

    store.getState().setStatus("diving");
    expect(store.getState().status).toBe("diving");

    store.getState().enterQuiz("quiz-heart-1");
    expect(store.getState().status).toBe("quiz");
    expect(store.getState().activeQuizId).toBe("quiz-heart-1");
    expect(onQuiz).toHaveBeenCalledWith({
      quizId: "quiz-heart-1",
      segmentIndex: 2,
    });

    // Right answer awards points and increments streak
    store.getState().exitQuiz({ correct: true, pointsDelta: 100 });
    expect(store.getState().status).toBe("playing");
    expect(store.getState().points).toBe(100);
    expect(store.getState().streak).toBe(1);

    // Wrong answer resets streak and rewinds
    store.getState().enterQuiz("quiz-heart-2");
    store.getState().exitQuiz({
      correct: false,
      pointsDelta: 0,
      replayTime: 7.8,
      replaySegmentIndex: 1,
    });
    expect(store.getState().streak).toBe(0);
    expect(store.getState().currentTime).toBe(7.8);
    expect(store.getState().segmentIndex).toBe(1);

    // Bonus branch level
    store.getState().startBranch("myocardium");
    expect(store.getState().status).toBe("branch");
    expect(store.getState().activeBranchPart).toBe("myocardium");
    expect(onBranch).toHaveBeenCalledWith({ partKey: "myocardium" });

    store.getState().endBranch();
    expect(store.getState().status).toBe("paused");
    expect(store.getState().activeBranchPart).toBeNull();

    store.getState().setStatus("ended");
    expect(store.getState().status).toBe("ended");

    offState();
    expect(seenTransitions.length).toBeGreaterThanOrEqual(8);
  });
});
