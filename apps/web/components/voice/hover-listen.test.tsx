import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAttentionCueState } from "@/components/hud/sfx";
import { Player, PlayerConfigProvider, resetPlayerChapters } from "@/components/player";
import { resetActiveDiveBadges } from "@/components/player/badges";
import {
  clearPendingConfirmCard,
  setVoicePillActive,
  useVoicePillActive,
} from "@/components/shell/ConfirmCard";
import { LessonShell } from "@/components/shell/LessonShell";
import { ListeningIndicator } from "@/components/shell/ListeningIndicator";
import { resetLessonNotifications } from "@/components/voice/BonusNotifications";
import { resetGreetingCache } from "@/components/voice/greeting";
import { resetSharedVoiceAudio } from "@/components/voice/shared-audio";
import { resetVoiceAgentSession } from "@/components/voice/voice-control";
import { VoiceLayer } from "@/components/voice/VoiceLayer";
import { resetFlagsCache } from "@/lib/flags";
import {
  HOVER_OUT_LISTEN_GRACE_MS,
  usePlayerStore,
} from "@/lib/player-store";
import { useSessionStore } from "@/lib/session-store";

const STAGE_FIXTURE_SVG = `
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
  <g data-label="lung">
    <circle cx="420" cy="170" r="4" fill="#1b1b1b"/>
    <line x1="420" y1="170" x2="500" y2="170" stroke="#1b1b1b"/>
    <text x="506" y="174">Lung</text>
  </g>
</svg>`;

describe("Issue #129 · Voice agent keeps listening when the cursor leaves the video", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "");
    resetFlagsCache();
    resetPlayerChapters();
    resetActiveDiveBadges();
    resetLessonNotifications();
    resetGreetingCache();
    resetVoiceAgentSession();
    resetSharedVoiceAudio();
    resetAttentionCueState();
    clearPendingConfirmCard();
    setVoicePillActive(false);
    usePlayerStore.getState().reset("heart");
    useSessionStore.getState().resetSession();

    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve()
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    globalThis.fetch = vi.fn(async () => {
      return new Response(STAGE_FIXTURE_SVG, {
        status: 200,
        headers: { "Content-Type": "image/svg+xml" },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    clearPendingConfirmCard();
    setVoicePillActive(false);
    resetActiveDiveBadges();
    resetLessonNotifications();
    resetGreetingCache();
    resetVoiceAgentSession();
    resetSharedVoiceAudio();
    resetAttentionCueState();
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function ShellStyleListeningIndicator() {
    const voicePillActive = useVoicePillActive();
    if (voicePillActive) return null;
    return <ListeningIndicator lessonId="heart" />;
  }

  async function mountPlayingStageWithVoice(
    voiceProps?: Partial<React.ComponentProps<typeof VoiceLayer>>
  ) {
    render(
      <PlayerConfigProvider showInfoCard={false}>
        <div data-testid="lesson-shell" className="lesson-field-guide">
          <div className="relative">
            <Player
              lessonId="heart"
              showControls={false}
              realtimeSpeedMultiplier={0.004}
            />
            <ShellStyleListeningIndicator />
          </div>
          <VoiceLayer lessonId="heart" {...voiceProps} />
        </div>
      </PlayerConfigProvider>
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    await waitFor(() => {
      expect(usePlayerStore.getState().status).toBe("playing");
    });

    const stage = screen.getByTestId("player-stage");
    await waitFor(() => {
      expect(stage.querySelector('g[data-label="heart"]')).not.toBeNull();
    });
    return stage;
  }

  const FAKE_CLOCK_APIS = [
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "Date",
  ] as const;

  it("Leave with `none` (mic not unlocked, muted, or denied and no card open): resumes at once, exactly as before", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: [...FAKE_CLOCK_APIS] });
    const stage = await mountPlayingStageWithVoice();

    // 1a. Audio not unlocked yet -> `voiceEngagement === "none"` -> resumes immediately on leave
    expect(useSessionStore.getState().audioUnlocked).toBe(false);
    fireEvent.pointerMove(stage, { clientX: 25, clientY: 25 });
    expect(usePlayerStore.getState().status).toBe("paused");
    expect(usePlayerStore.getState().voiceEngagement).toBe("none");

    fireEvent.pointerLeave(stage);
    expect(usePlayerStore.getState().status).toBe("playing");
    expect(usePlayerStore.getState().hoverListenGraceMs).toBeNull();

    // 1b. Audio unlocked, mic permission denied -> `voiceEngagement === "none"` -> resumes immediately
    act(() => {
      vi.advanceTimersByTime(300);
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("denied");
    });

    fireEvent.pointerMove(stage, { clientX: 25, clientY: 25 });
    expect(usePlayerStore.getState().status).toBe("paused");
    expect(usePlayerStore.getState().voiceEngagement).toBe("none");

    fireEvent.pointerLeave(stage);
    expect(usePlayerStore.getState().status).toBe("playing");

    // 1c. Mic permission granted, but mic muted -> `voiceEngagement === "none"` -> resumes immediately
    act(() => {
      vi.advanceTimersByTime(300);
      useSessionStore.getState().setMicPermission("granted");
      useSessionStore.getState().setMicMuted(true);
    });

    fireEvent.pointerMove(stage, { clientX: 25, clientY: 25 });
    expect(usePlayerStore.getState().status).toBe("paused");
    expect(usePlayerStore.getState().voiceEngagement).toBe("none");

    fireEvent.pointerLeave(stage);
    expect(usePlayerStore.getState().status).toBe("playing");
  });

  it("Leave with `listening`: stays paused & listening for 6000 ms, shows 'Still listening… resuming in Ns' in last 3 s with Keep listening & Continue ▶, then resumes on silence", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: [...FAKE_CLOCK_APIS] });
    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("granted");
      useSessionStore.getState().setMicMuted(false);
    });

    const stage = await mountPlayingStageWithVoice();

    // Hover onto stage -> pauses & opens hands-free listening (`voiceEngagement === "listening"`)
    fireEvent.pointerMove(stage, { clientX: 30, clientY: 30 });
    expect(usePlayerStore.getState().status).toBe("paused");
    expect(usePlayerStore.getState().voiceEngagement).toBe("listening");

    const pill = screen.getByTestId("listening-indicator");
    expect(pill).toHaveAttribute("data-listening", "active");
    expect(pill).toHaveTextContent(/Listening…/);
    expect(screen.queryByTestId("hover-grace-countdown")).not.toBeInTheDocument();

    // Move cursor off the video -> stays paused & listening, 6000 ms grace starts
    fireEvent.pointerLeave(stage);
    expect(usePlayerStore.getState().status).toBe("paused");
    expect(usePlayerStore.getState().voiceEngagement).toBe("listening");
    expect(usePlayerStore.getState().hoverListenGraceMs).toBe(
      HOVER_OUT_LISTEN_GRACE_MS
    );

    // During first 3 s (e.g. 2.4 s after leave): still paused & listening, no countdown alarm yet
    act(() => {
      vi.advanceTimersByTime(2400);
    });
    expect(usePlayerStore.getState().status).toBe("paused");
    expect(screen.getByTestId("listening-indicator")).toHaveTextContent(
      /Listening…/
    );
    expect(screen.queryByTestId("hover-grace-countdown")).not.toBeInTheDocument();

    // At 3.0 s elapsed (last 3 s begins): shows "Still listening… resuming in 3s" + Keep listening + Continue ▶
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.getByTestId("hover-grace-countdown")).toHaveTextContent(
      "Still listening… resuming in 3s"
    );
    const keepBtn = screen.getByTestId("keep-listening-btn");
    const continueBtn = screen.getByTestId("continue-playback-btn");
    expect(keepBtn).toHaveTextContent("Keep listening");
    expect(continueBtn).toHaveTextContent("Continue ▶");
    // Field Guide styling + reduced-motion safe classes
    expect(keepBtn.className).toContain("bg-fg-ochre");
    expect(keepBtn.className).toContain("text-fg-forest");
    expect(continueBtn.className).toContain("bg-fg-forest");
    expect(continueBtn.className).toContain("text-fg-sheet");
    expect(pill.innerHTML).toContain("motion-reduce:animate-none");

    // 4.0 s elapsed -> "resuming in 2s"
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId("hover-grace-countdown")).toHaveTextContent(
      "Still listening… resuming in 2s"
    );

    // 5.0 s elapsed -> "resuming in 1s"
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId("hover-grace-countdown")).toHaveTextContent(
      "Still listening… resuming in 1s"
    );

    // 6.0 s elapsed (silence for the full window) -> resumes normally & closes listening pill
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(usePlayerStore.getState().status).toBe("playing");
    expect(usePlayerStore.getState().voiceEngagement).toBe("none");
    expect(screen.queryByTestId("listening-indicator")).not.toBeInTheDocument();
  });

  it("Speech (live STT transcript) arriving after cursor leaves cancels the grace, keeps mic open, and stays paused until explicit Continue", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: [...FAKE_CLOCK_APIS] });
    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("granted");
      useSessionStore.getState().setMicMuted(false);
    });

    let wsCancelled = false;
    const wsHandlers: Record<string, Array<(ev: unknown) => void>> = {};
    const mockWsRaw = {
      readyState: 1,
      send: () => {},
      close: () => {
        wsCancelled = true;
        mockWsRaw.readyState = 3;
      },
      addEventListener: (evName: string, cb: (ev: unknown) => void) => {
        wsHandlers[evName] ??= [];
        wsHandlers[evName].push(cb);
      },
    };

    class StubWorkletNode {
      port = { onmessage: null, postMessage: vi.fn() };
      connect = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal("AudioWorkletNode", StubWorkletNode);

    const stage = await mountPlayingStageWithVoice({
      micOverrides: {
        fixtureMode: false,
        fetchToken: vi.fn().mockResolvedValue({
          token: "tok-hover-129",
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          ws_url: "wss://eu.api.gradium.ai/api/speech/asr",
        }),
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: vi.fn() }],
        } as unknown as MediaStream),
        createAudioContext: () =>
          ({
            state: "running",
            destination: {},
            audioWorklet: { addModule: vi.fn().mockResolvedValue(undefined) },
            createMediaStreamSource: () => ({
              connect: vi.fn(),
              disconnect: vi.fn(),
            }),
            createGain: () => ({
              gain: { value: 0 },
              connect: vi.fn(),
              disconnect: vi.fn(),
            }),
            close: vi.fn().mockResolvedValue(undefined),
          }) as unknown as AudioContext,
        createWebSocket: () => mockWsRaw as unknown as WebSocket,
      },
    });

    // 1. Learner hovers stage -> pauses & opens Gradium mic
    fireEvent.pointerMove(stage, { clientX: 35, clientY: 35 });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      for (const cb of wsHandlers.open ?? []) cb({});
      for (const cb of wsHandlers.message ?? []) {
        cb({ data: JSON.stringify({ type: "ready" }) });
      }
    });

    expect(usePlayerStore.getState().status).toBe("paused");
    expect(usePlayerStore.getState().voiceEngagement).toBe("listening");

    // 2. Learner starts speaking and moves mouse off the video BEFORE first transcript arrives
    fireEvent.pointerLeave(stage);
    expect(wsCancelled).toBe(false);
    expect(usePlayerStore.getState().status).toBe("paused");
    expect(usePlayerStore.getState().hoverListenGraceMs).toBe(
      HOVER_OUT_LISTEN_GRACE_MS
    );

    // Advance 3.2 s into countdown -> "Still listening… resuming in 3s"
    act(() => {
      vi.advanceTimersByTime(3200);
    });
    expect(screen.getByTestId("hover-grace-countdown")).toHaveTextContent(
      "Still listening… resuming in 3s"
    );

    // 3. First transcript arrives from Gradium STT while cursor is outside the video!
    act(() => {
      for (const cb of wsHandlers.message ?? []) {
        cb({
          data: JSON.stringify({
            type: "text",
            text: "Why does the heart pump",
          }),
        });
      }
    });

    // Grace is immediately cancelled; status transitions to `listening`; `voiceEngagement` is `engaged`
    expect(wsCancelled).toBe(false);
    expect(usePlayerStore.getState().hoverListenGraceMs).toBeNull();
    expect(usePlayerStore.getState().voiceEngagement).toBe("engaged");
    expect(usePlayerStore.getState().status).toBe("listening");
    expect(screen.getByTestId("live-transcript")).toHaveTextContent(
      /Why does the heart pump/i
    );
    expect(screen.queryByTestId("hover-grace-countdown")).not.toBeInTheDocument();

    // Even 30 s later, video NEVER restarts on its own and mic stays open!
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(wsCancelled).toBe(false);
    expect(usePlayerStore.getState().status).toBe("listening");

    // 4. Explicit Continue ▶ stops the mic and resumes playback
    fireEvent.click(screen.getByTestId("continue-playback-btn"));
    expect(usePlayerStore.getState().status).toBe("playing");
    expect(wsCancelled).toBe(true);
    expect(usePlayerStore.getState().voiceEngagement).toBe("none");
  });

  it("Keep listening, hovering back in, clicking a part, or focusing the typing field each cancel auto-resume; Leave with `engaged` never auto-resumes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: [...FAKE_CLOCK_APIS] });
    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("granted");
      useSessionStore.getState().setMicMuted(false);
    });

    const stage = await mountPlayingStageWithVoice();

    // A. Keep listening button cancels auto-resume permanently until Continue ▶
    fireEvent.pointerMove(stage, { clientX: 30, clientY: 30 });
    fireEvent.pointerLeave(stage);
    act(() => {
      vi.advanceTimersByTime(3200);
    });
    expect(screen.getByTestId("hover-grace-countdown")).toHaveTextContent(
      "Still listening… resuming in 3s"
    );

    fireEvent.click(screen.getByTestId("keep-listening-btn"));
    expect(screen.queryByTestId("hover-grace-countdown")).not.toBeInTheDocument();
    expect(usePlayerStore.getState().voiceEngagement).toBe("engaged");

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(usePlayerStore.getState().status).toBe("paused");

    // Click Continue ▶ -> resumes
    fireEvent.click(screen.getByTestId("continue-playback-btn"));
    expect(usePlayerStore.getState().status).toBe("playing");

    // B. Focusing the typing field cancels auto-resume
    act(() => {
      vi.advanceTimersByTime(300);
    });
    fireEvent.pointerMove(stage, { clientX: 30, clientY: 30 });
    fireEvent.pointerLeave(stage);
    act(() => {
      vi.advanceTimersByTime(3200);
    });
    expect(screen.getByTestId("hover-grace-countdown")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: /Type a question instead/i })
    );
    const typeInput = screen.getByTestId("listening-type-input");
    fireEvent.focus(typeInput);

    expect(usePlayerStore.getState().hoverListenGraceMs).toBeNull();
    expect(usePlayerStore.getState().voiceEngagement).toBe("engaged");
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(usePlayerStore.getState().status).toBe("paused");

    // Explicit "play" voice command resumes playback
    fireEvent.blur(typeInput);
    fireEvent.keyDown(window, { code: "Space", key: " " });
    expect(usePlayerStore.getState().status).toBe("playing");

    // C. Clicking a part opens InfoCard (`engaged`) -> leaving stage stays paused until closing the card
    act(() => {
      vi.advanceTimersByTime(300);
    });
    const heartLabel = stage.querySelector('g[data-label="heart"]')!;
    fireEvent.pointerMove(heartLabel, { clientX: 150, clientY: 140 });
    fireEvent.click(heartLabel, { clientX: 150, clientY: 140 });

    const infoCard = await screen.findByTestId("info-card");
    expect(infoCard).toBeInTheDocument();
    expect(usePlayerStore.getState().voiceEngagement).toBe("engaged");

    fireEvent.pointerLeave(stage);
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(usePlayerStore.getState().status).toBe("answering");
    expect(screen.getByTestId("info-card")).toBeInTheDocument();

    // Closing the card resumes playback and resets voiceEngagement
    fireEvent.click(
      screen.getByRole("button", { name: /Close explanation and resume/i })
    );
    expect(usePlayerStore.getState().status).toBe("playing");
    expect(usePlayerStore.getState().voiceEngagement).toBe("none");
  });

  it("Full /lesson/heart shell (LessonShell + VoiceLayer in fixture hands-free mode): hover -> 'Listening…' -> leave -> countdown -> resume; leave after speaking -> stays paused until Continue", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: [...FAKE_CLOCK_APIS] });
    act(() => {
      useSessionStore.getState().setTourDone(true);
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("granted");
      useSessionStore.getState().setMicMuted(false);
    });

    render(
      <PlayerConfigProvider showInfoCard={false}>
        <div className="lesson-field-guide">
          <LessonShell lessonId="heart" />
          <VoiceLayer lessonId="heart" />
        </div>
      </PlayerConfigProvider>
    );

    await act(async () => {
      vi.advanceTimersByTime(10_500);
    });
    await waitFor(() => {
      expect(usePlayerStore.getState().status).toBe("playing");
    });

    const stage = screen.getByTestId("player-stage");

    // 1. Hover -> pill shows "Listening…"
    fireEvent.pointerMove(stage, { clientX: 24, clientY: 24 });
    expect(usePlayerStore.getState().status).toBe("paused");
    expect(screen.getByTestId("listening-indicator")).toHaveTextContent(
      /Listening…/
    );

    // 2. Leave without speaking -> still paused & listening, countdown in last 3 s, then resumes at 6 s
    fireEvent.pointerLeave(stage);
    expect(usePlayerStore.getState().status).toBe("paused");
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByTestId("hover-grace-countdown")).toHaveTextContent(
      "Still listening… resuming in 3s"
    );
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(usePlayerStore.getState().status).toBe("playing");

    // 3. Hover -> speak -> leave -> stays paused until Continue (Play button or "continue" voice command)
    act(() => {
      vi.advanceTimersByTime(300);
    });
    fireEvent.pointerMove(stage, { clientX: 24, clientY: 24 });
    expect(usePlayerStore.getState().status).toBe("paused");

    act(() => {
      usePlayerStore.getState().reportVoiceTranscript(
        "What does the left ventricle do?"
      );
    });
    fireEvent.pointerLeave(stage);

    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(usePlayerStore.getState().status).toBe("listening");
    expect(usePlayerStore.getState().voiceEngagement).toBe("engaged");

    // Say "play" -> resumes and closes mic!
    await act(async () => {
      usePlayerStore.getState().reportVoiceTranscript("play", { isFinal: true });
    });
    await waitFor(() => {
      expect(usePlayerStore.getState().status).toBe("playing");
      expect(usePlayerStore.getState().voiceEngagement).toBe("none");
    });
  });

  it("Agent `render_offer` (resume:true) waits for spoken line `onended` before resuming narration, and `clarify` speaks then keeps listening hands-free (#129 + #132)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: [...FAKE_CLOCK_APIS] });
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    resetFlagsCache();

    const createdAudios: Array<{
      src: string;
      paused: boolean;
      muted: boolean;
      currentTime: number;
      playCalls: number;
      onended: (() => void) | null;
      onerror: (() => void) | null;
    }> = [];

    class FakeSharedAudio {
      src = "";
      paused = true;
      muted = false;
      currentTime = 0;
      playCalls = 0;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(src = "") {
        this.src = src;
        createdAudios.push(this);
      }
      async play(): Promise<void> {
        this.paused = false;
        this.playCalls += 1;
      }
      pause(): void {
        this.paused = true;
      }
    }
    vi.stubGlobal("Audio", FakeSharedAudio);

    let agentTurn = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            version: "1.0.0",
            flags: { FLAG_ADK_AGENT: true },
            configured: {
              f13: true,
              gemini: true,
              gradium: true,
              tavily: true,
              supabase: true,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/lessons/heart")) {
        return new Response(
          JSON.stringify({
            id: "heart",
            title: "Heart",
            prompt: "Heart",
            audience: "teen",
            style: "cutout",
            language: "en",
            status: "ready",
            visibility: "private",
            scenes: [
              {
                idx: 0,
                title: "Heart",
                f13_request: "heart",
                dive_into: "heart",
                parts: [
                  {
                    part_key: "heart",
                    scene_idx: 0,
                    name: "Heart",
                    note: "Pumps blood.",
                    has_explainer: true,
                  },
                ],
              },
            ],
            segments: [
              {
                id: "seg-0",
                idx: 0,
                scene: 0,
                start_ms: 0,
                duration_ms: 16000,
                status: "ready",
                narration: "Rivers of blood race constantly.",
                svg: "/fixtures/heart/b1-body.svg",
                audio: "/fixtures/heart/seg-0.mp3",
                captions: [],
                camera: { hold: "full", dive_at_end: false },
              },
            ],
            parts: [],
            checkpoints: [],
            sources: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/fixtures/heart/")) {
        return new Response(STAGE_FIXTURE_SVG, {
          status: 200,
          headers: { "Content-Type": "image/svg+xml" },
        });
      }
      if (url.endsWith("/v1/voice/token")) {
        return new Response(
          JSON.stringify({
            token: `tok-turn-${agentTurn}`,
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            ws_url: "wss://eu.api.gradium.ai/api/speech/asr",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/lessons/heart/agent")) {
        agentTurn += 1;
        if (agentTurn === 1) {
          return new Response(
            JSON.stringify({
              kind: "clarify",
              text: "Do you want to dive into the heart wall or the valves?",
              options: ["Heart wall", "Heart valves"],
              audio_url: "/v1/agent/audio/clarify-1.wav",
              offer_explainer: false,
              resume: false,
              sources: [],
              session_id: "sess-129",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            kind: "render_offer",
            text: "Okay, I'll make another short video on the heart valves — keep watching meanwhile.",
            audio_url: "/v1/agent/audio/offer-1.wav",
            job_id: "job-valves-1",
            eta_s: 18,
            offer_explainer: false,
            resume: true,
            sources: [],
            session_id: "sess-129",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    let wsCount = 0;
    const wsHandlers: Record<string, Array<(ev: unknown) => void>> = {};
    const makeMockWs = () => {
      wsCount += 1;
      const raw = {
        readyState: 1,
        send: () => {},
        close: () => {
          raw.readyState = 3;
        },
        addEventListener: (evName: string, cb: (ev: unknown) => void) => {
          wsHandlers[evName] ??= [];
          wsHandlers[evName].push(cb);
        },
      };
      return raw as unknown as WebSocket;
    };

    class StubWorkletNode {
      port = { onmessage: null, postMessage: vi.fn() };
      connect = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal("AudioWorkletNode", StubWorkletNode);

    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("granted");
      useSessionStore.getState().setMicMuted(false);
      usePlayerStore.getState().toggleMute(); // Sound ON (`muted = false`)
    });

    const stage = await mountPlayingStageWithVoice({
      micOverrides: {
        fixtureMode: false,
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: vi.fn() }],
        } as unknown as MediaStream),
        createAudioContext: () =>
          ({
            state: "running",
            destination: {},
            audioWorklet: { addModule: vi.fn().mockResolvedValue(undefined) },
            createMediaStreamSource: () => ({
              connect: vi.fn(),
              disconnect: vi.fn(),
            }),
            createGain: () => ({
              gain: { value: 0 },
              connect: vi.fn(),
              disconnect: vi.fn(),
            }),
            close: vi.fn().mockResolvedValue(undefined),
          }) as unknown as AudioContext,
        createWebSocket: () => makeMockWs(),
      },
    });

    // 1. Hover stage -> opens mic (wsCount === 1), then move cursor off stage and ask ambiguous question
    fireEvent.pointerMove(stage, { clientX: 30, clientY: 30 });
    await waitFor(() => {
      expect(wsCount).toBe(1);
    });
    fireEvent.pointerLeave(stage);

    await act(async () => {
      usePlayerStore
        .getState()
        .reportVoiceTranscript("Can we dive in?", { isFinal: true });
    });

    // Turn 1 (`clarify`): displays prompt + options, speaks `clarify-1.wav` BEFORE re-opening mic
    await waitFor(() => {
      expect(screen.getByTestId("voice-spoken-reply")).toHaveTextContent(
        /Do you want to dive into the heart wall or the valves\?/i
      );
      expect(screen.getByTestId("clarify-options")).toHaveTextContent(
        /1\. Heart wall/i
      );
      expect(screen.getByTestId("clarify-options")).toHaveTextContent(
        /2\. Heart valves/i
      );
    });
    const voiceAudio = createdAudios.find((a) =>
      a.src.includes("/v1/agent/audio/clarify-1.wav")
    );
    expect(voiceAudio).toBeDefined();
    // Mic has NOT re-opened yet while `clarify-1.wav` is still playing
    expect(wsCount).toBe(1);
    expect(usePlayerStore.getState().status).toBe("listening");
    expect(usePlayerStore.getState().voiceEngagement).toBe("engaged");

    // Once `clarify-1.wav` finishes (`onended`), hands-free mic opens automatically (wsCount === 2)!
    act(() => {
      voiceAudio!.onended?.();
    });
    await waitFor(() => {
      expect(wsCount).toBe(2);
    });
    // Even after 15 s with cursor off the video, lesson stays paused & listening!
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(usePlayerStore.getState().status).toBe("listening");

    // 2. Turn 2 (`render_offer` with `resume: true`): click clarify option "2. Heart valves"
    fireEvent.click(screen.getByTestId("clarify-option-1"));

    await waitFor(() => {
      expect(voiceAudio!.src).toContain("/v1/agent/audio/offer-1.wav");
    });

    // Lesson MUST NOT resume while `offer-1.wav` is speaking (no narration overlap!)
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(usePlayerStore.getState().status).toBe("listening");
    expect(screen.queryByTestId("stage-listening-pill")).not.toBeInTheDocument();

    // As soon as `offer-1.wav` finishes (`onended`), lesson resumes (`status === "playing"`)!
    act(() => {
      voiceAudio!.onended?.();
    });
    await waitFor(() => {
      expect(usePlayerStore.getState().status).toBe("playing");
      expect(usePlayerStore.getState().voiceEngagement).toBe("none");
    });
  });
});
