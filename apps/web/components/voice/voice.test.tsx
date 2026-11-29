import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeHttpUrl, sanitizeSources } from "@/components/voice/safe-url";
import { resetVoiceAgentSession } from "@/components/voice/voice-control";
import { VoiceLayer } from "@/components/voice/VoiceLayer";
import { resetFlagsCache } from "@/lib/flags";
import {
  GRADIUM_STT_WS_URL,
  buildGradiumSttUrl,
  createGradiumMic,
  extractSemanticVadProbability,
  float32ToPcm16,
  joinTranscriptSegments,
  pcm16ToBase64,
} from "@/lib/gradium-mic";
import { NextRequest } from "next/server";
import { buildAppContentSecurityPolicy } from "@/middleware";
import { usePlayerStore } from "@/lib/player-store";
import { useSessionStore } from "@/lib/session-store";
import type { RealtimeEvent } from "@/lib/types";

// ── Audio Spy Infrastructure ─────────────────────────────────────────────────

interface FakeAudioInstance {
  src: string;
  paused: boolean;
  muted: boolean;
  currentTime: number;
  playCalls: number;
  pauseCalls: number;
  onended: (() => void) | null;
  onerror: (() => void) | null;
  play: () => Promise<void>;
  pause: () => void;
}

let createdAudios: FakeAudioInstance[] = [];

function installFakeAudio() {
  createdAudios = [];
  class FakeAudio implements FakeAudioInstance {
    src: string;
    paused = true;
    muted = false;
    currentTime = 0;
    playCalls = 0;
    pauseCalls = 0;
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
      this.pauseCalls += 1;
    }
  }

  vi.stubGlobal("Audio", FakeAudio);
}

// ── Realtime Broadcast Helper (uses offline BroadcastChannel from lib/realtime.ts) ──

function emitFixtureRealtimeEvent(event: RealtimeEvent) {
  const ch = new BroadcastChannel("wonderdive:fixture-events");
  ch.postMessage(event);
  ch.close();
}

// ── AudioWorklet Sandbox Evaluator ───────────────────────────────────────────

type WorkletMessage = {
  type: string;
  pcm: ArrayBuffer;
  samples: number;
  sampleRate: number;
  rms: number;
  final: boolean;
};

interface SimulatedWorkletInstance {
  port: {
    postMessage: (msg: WorkletMessage) => void;
    onmessage: ((ev: { data: { type: string } }) => void) | null;
  };
  process: (inputs: Float32Array[][]) => boolean;
}

type WorkletProcessorCtor = new () => SimulatedWorkletInstance;

function loadPcmWorkletClass(simulatedSampleRate: number): {
  registeredName: string;
  Ctor: WorkletProcessorCtor;
} {
  const workletPath = path.resolve(
    __dirname,
    "../../public/worklets/pcm-processor.js"
  );
  const code = readFileSync(workletPath, "utf8");
  const captured: { name: string; ctor: WorkletProcessorCtor | null } = {
    name: "",
    ctor: null,
  };

  class MockWorkletBase {
    port = {
      postMessage: (_msg: WorkletMessage) => {},
      onmessage: null as ((ev: { data: { type: string } }) => void) | null,
    };
  }

  const sandbox = {
    Math,
    Int16Array,
    Float32Array,
    ArrayBuffer,
    sampleRate: simulatedSampleRate,
    AudioWorkletProcessor: MockWorkletBase,
    registerProcessor: (name: string, ctor: WorkletProcessorCtor) => {
      captured.name = name;
      captured.ctor = ctor;
    },
  };
  (sandbox as Record<string, unknown>).globalThis = sandbox;

  vm.runInNewContext(code, sandbox);
  if (!captured.ctor) {
    throw new Error("pcm-processor did not call registerProcessor");
  }
  return { registeredName: captured.name, Ctor: captured.ctor };
}

// ── Test Suite ───────────────────────────────────────────────────────────────

describe("AudioWorklet, Gradium STT Mic, and Stage-Overlay VoiceLayer (#13 + #53)", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "");
    resetFlagsCache();
    resetVoiceAgentSession();
    usePlayerStore.getState().reset("heart");
    useSessionStore.getState().resetSession();
    installFakeAudio();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("AudioWorklet converts 24 kHz and 48 kHz Float32 audio into 1920-sample (80 ms) 16-bit mono PCM frames + flushes tail", () => {
    const { registeredName, Ctor: Proc24k } = loadPcmWorkletClass(24000);
    expect(registeredName).toBe("pcm-processor");

    const proc24 = new Proc24k();
    const emitted24: WorkletMessage[] = [];
    proc24.port.postMessage = (msg) => emitted24.push(msg);

    const block128 = new Float32Array(128).fill(0.5);
    for (let i = 0; i < 15; i += 1) {
      expect(proc24.process([[block128]])).toBe(true);
    }

    expect(emitted24).toHaveLength(1);
    expect(emitted24[0].samples).toBe(1920);
    expect(emitted24[0].sampleRate).toBe(24000);
    expect(emitted24[0].final).toBe(false);
    expect(emitted24[0].rms).toBeCloseTo(0.5, 2);
    const pcmView = new Int16Array(emitted24[0].pcm);
    expect(pcmView[0]).toBe(16384);

    proc24.process([[new Float32Array(100).fill(-1)]]);
    proc24.port.onmessage?.({ data: { type: "flush" } });
    expect(emitted24).toHaveLength(2);
    expect(emitted24[1].samples).toBe(100);
    expect(emitted24[1].final).toBe(true);
    expect(new Int16Array(emitted24[1].pcm)[0]).toBe(-32768);

    const { Ctor: Proc48k } = loadPcmWorkletClass(48000);
    const proc48 = new Proc48k();
    const emitted48: WorkletMessage[] = [];
    proc48.port.postMessage = (msg) => emitted48.push(msg);

    for (let i = 0; i < 30; i += 1) {
      proc48.process([[new Float32Array(128).fill(0.25)]]);
    }
    expect(emitted48).toHaveLength(1);
    expect(emitted48[0].samples).toBe(1920);
    expect(emitted48[0].sampleRate).toBe(24000);
  });

  it("Gradium STT helpers validate single-use tokens, reject master keys, encode PCM, and parse semantic VAD", () => {
    expect(GRADIUM_STT_WS_URL).toBe("wss://eu.api.gradium.ai/api/speech/asr");
    expect(buildGradiumSttUrl("tok-1")).toBe(
      "wss://eu.api.gradium.ai/api/speech/asr?token=tok-1"
    );
    expect(
      buildGradiumSttUrl("tok-eu", "wss://eu.api.gradium.ai/api/speech/asr")
    ).toBe("wss://eu.api.gradium.ai/api/speech/asr?token=tok-eu");
    expect(
      buildGradiumSttUrl("tok-us", "wss://us.api.gradium.ai/api/speech/asr")
    ).toBe("wss://us.api.gradium.ai/api/speech/asr?token=tok-us");
    expect(() => buildGradiumSttUrl("   ")).toThrow(/empty/i);
    expect(() =>
      buildGradiumSttUrl("tok", "http://eu.api.gradium.ai/api/speech/asr")
    ).toThrow(/wss/i);

    const csp = buildAppContentSecurityPolicy(
      new NextRequest("https://wonderdive.vercel.app/lesson/heart")
    );
    expect(csp).toContain("connect-src");
    expect(csp).toContain("wss://*.gradium.ai");

    const forbiddenCandidate = `${"gsk"}_${"a".repeat(24)}`;
    expect(() => buildGradiumSttUrl(forbiddenCandidate)).toThrow(/master API key/i);

    const pcm = float32ToPcm16(new Float32Array([-1, 0, 1]));
    expect([...pcm]).toEqual([-32768, 0, 32767]);
    expect(pcm16ToBase64(pcm).length).toBeGreaterThan(4);

    expect(
      extractSemanticVadProbability({
        type: "step",
        vad: [
          { horizon_s: 0.5, inactivity_prob: 0.12 },
          { horizon_s: 1.0, inactivity_prob: 0.35 },
          { horizon_s: 2.0, inactivity_prob: 0.78 },
        ],
      })
    ).toBeCloseTo(0.78, 3);

    expect(joinTranscriptSegments(["Why", " is", " this", " thick", "?"])).toBe(
      "Why is this thick?"
    );
  });

  it("GradiumMic streams 24 kHz PCM over WebSocket with single-use token, updates live transcript, and ends turn on semantic VAD", async () => {
    const sentFrames: Array<Record<string, unknown>> = [];
    let openedWsUrl = "";
    let trackStopped = false;
    const workletPortRef: { handler: ((ev: MessageEvent) => void) | null } = {
      handler: null,
    };
    const wsListeners: Record<string, Array<(ev: unknown) => void>> = {};

    const fakeWsRaw = {
      readyState: 1,
      send: (raw: string) => {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        sentFrames.push(parsed);
        if (parsed.type === "flush") {
          for (const fn of wsListeners.message ?? []) {
            fn({ data: JSON.stringify({ type: "flushed", flush_id: parsed.flush_id }) });
          }
        }
      },
      close: () => {
        fakeWsRaw.readyState = 3;
      },
      addEventListener: (event: string, cb: (ev: unknown) => void) => {
        wsListeners[event] ??= [];
        wsListeners[event].push(cb);
      },
    };
    const fakeWs = fakeWsRaw as unknown as WebSocket;

    class MockWorkletNode {
      port = {
        set onmessage(fn: ((ev: MessageEvent) => void) | null) {
          workletPortRef.handler = fn;
        },
        get onmessage() {
          return workletPortRef.handler;
        },
        postMessage: vi.fn(),
      };
      connect = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal("AudioWorkletNode", MockWorkletNode);

    const fakeAudioContext = {
      state: "running",
      destination: {},
      audioWorklet: { addModule: vi.fn().mockResolvedValue(undefined) },
      createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
      createGain: vi.fn(() => ({
        gain: { value: 1 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as AudioContext;

    const fakeStream = {
      getTracks: () => [
        {
          stop: () => {
            trackStopped = true;
          },
        },
      ],
    } as unknown as MediaStream;

    const seenTranscripts: string[] = [];
    let turnEndText = "";

    const mic = createGradiumMic({
      lessonId: "heart",
      language: "en",
      keywords: ["Left ventricle", "Tricuspid valve"],
      fixtureMode: false,
      vadConsecutiveSteps: 3,
      fetchToken: vi.fn().mockResolvedValue({
        token: "tok-2",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      }),
      getUserMedia: vi.fn().mockResolvedValue(fakeStream),
      createAudioContext: () => fakeAudioContext,
      createWebSocket: (url) => {
        openedWsUrl = url;
        return fakeWs;
      },
      onTranscript: (u) => seenTranscripts.push(u.text),
      onTurnEnd: (finalText) => {
        turnEndText = finalText;
      },
    });

    await mic.start();

    expect(openedWsUrl).toBe(
      "wss://eu.api.gradium.ai/api/speech/asr?token=tok-2"
    );

    const pcmChunk = new Int16Array(1920).fill(1200).buffer;
    workletPortRef.handler?.({
      data: { type: "pcm", pcm: pcmChunk, rms: 0.18 },
    } as MessageEvent);

    for (const fn of wsListeners.open ?? []) fn({});
    expect(sentFrames[0]).toEqual({
      type: "setup",
      model_name: "default",
      input_format: "pcm",
      json_config: {
        language: "en",
        delay_in_frames: 12,
        keywords: { words: ["Left ventricle", "Tricuspid valve"], boost: 3 },
      },
    });

    for (const fn of wsListeners.message ?? []) {
      fn({ data: JSON.stringify({ type: "ready", sample_rate: 24000 }) });
    }
    expect(sentFrames.some((f) => f.type === "audio" && typeof f.audio === "string")).toBe(
      true
    );

    for (const fn of wsListeners.message ?? []) {
      fn({ data: JSON.stringify({ type: "text", text: "Why is the" }) });
      fn({ data: JSON.stringify({ type: "text", text: "left ventricle thick?" }) });
    }
    expect(seenTranscripts).toContain("Why is the left ventricle thick?");

    for (let step = 0; step < 3; step += 1) {
      for (const fn of wsListeners.message ?? []) {
        fn({
          data: JSON.stringify({
            type: "step",
            vad: [{ horizon_s: 2.0, inactivity_prob: 0.82 }],
          }),
        });
      }
    }

    expect(turnEndText).toBe("Why is the left ventricle thick?");
    expect(sentFrames.some((f) => f.type === "flush")).toBe(true);
    expect(sentFrames.some((f) => f.type === "end_of_stream")).toBe(true);
    expect(trackStopped).toBe(true);
  });

  it("Stage overlay UX: no Push-to-Talk, no part chips or 'try asking' below stage; muted typing fallback, select_part prompt, and stage-anchored InfoCard", async () => {
    // Mic muted in session-store -> inline typing field is rendered on pause
    useSessionStore.getState().setAudioUnlocked(true);
    useSessionStore.getState().setMicPermission("granted");
    useSessionStore.getState().setMicMuted(true);

    render(
      <div>
        <div data-testid="player-stage">
          <svg data-stage-svg="true" viewBox="0 0 640 360">
            <g data-label="tricuspid-valve">
              <circle cx="180" cy="140" r="4" />
              <text>Tricuspid valve</text>
            </g>
            <g data-label="left-ventricle">
              <circle cx="420" cy="210" r="4" />
              <text>Left ventricle</text>
            </g>
          </svg>
        </div>
        <VoiceLayer lessonId="heart" />
      </div>
    );

    // Verify NO Push-to-Talk, NO bottom listening panel, NO part chips, NO "Try asking"
    expect(screen.queryByText(/Push to Talk/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId("part-picker")).not.toBeInTheDocument();
    expect(screen.queryByText(/Try asking/i)).not.toBeInTheDocument();

    act(() => {
      usePlayerStore.getState().setProgress({ sceneIndex: 1, currentTime: 9.4 });
      usePlayerStore.getState().pause("hover");
    });

    const questionInput = await screen.findByLabelText(
      /Question for the voice tutor/i
    );
    expect(questionInput).toBeInTheDocument();

    // Ask an ambiguous part question -> receives `select_part`
    fireEvent.change(questionInput, {
      target: { value: "What does this part do?" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Ask$/i }));

    expect(
      await screen.findByText(
        /Select the part you don't understand so I can give you more context/i
      )
    ).toBeInTheDocument();

    // Click `tricuspid-valve` directly on the stage SVG -> auto-completes `/ask`
    const svgPart = document.querySelector('svg [data-label="tricuspid-valve"]')!;
    fireEvent.click(svgPart);

    expect(usePlayerStore.getState().selectedPart).toBe("tricuspid-valve");

    // Stage-anchored InfoCard opens with description ALREADY expanded!
    const infoCard = await screen.findByTestId("info-card");
    expect(infoCard).toHaveTextContent(
      /tricuspid valve sits between the right atrium/i
    );
    expect(screen.getByTestId("info-deeper-text")).toHaveTextContent(
      /three flexible tissue leaflets/i
    );
    // Description audio never autoplays until `🔊 Listen` is pressed
    expect(createdAudios).toHaveLength(0);

    // Click `🔊 Listen` -> plays canned fixture audio
    const listenBtn = screen.getByTestId("info-listen-btn");
    fireEvent.click(listenBtn);
    await waitFor(() => {
      expect(createdAudios).toHaveLength(1);
      expect(createdAudios[0].playCalls).toBe(1);
    });
    expect(createdAudios[0].src).toContain(
      "/fixtures/heart/parts/2-tricuspid-valve.mp3"
    );
    expect(listenBtn).toHaveTextContent(/Stop/i);

    fireEvent.click(listenBtn);
    expect(createdAudios[0].pauseCalls).toBe(1);

    // `Aa Read` toggles the expanded description
    fireEvent.click(screen.getByTestId("info-read-btn"));
    expect(screen.queryByTestId("info-deeper-text")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("info-read-btn"));
    expect(screen.getByTestId("info-deeper-text")).toBeInTheDocument();

    // Verify `Learn more` Tavily sources have safe target="_blank" rel="noopener noreferrer"
    const sourceLinks = screen
      .getByTestId("info-sources")
      .querySelectorAll("a");
    expect(sourceLinks.length).toBeGreaterThanOrEqual(2);
    sourceLinks.forEach((link) => {
      expect(link.getAttribute("href")).toMatch(/^https:\/\//);
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    });

    // `tricuspid-valve` has no prepared dive -> shows `✨ Create dive-in`
    expect(screen.getByTestId("info-create-dive-btn")).toHaveTextContent(
      /Create dive-in/i
    );

    // Click `left-ventricle` (Scene 1's `dive_into`) -> shows prepared `Dive in ↓`
    fireEvent.click(document.querySelector('svg [data-label="left-ventricle"]')!);
    const diveBtn = await screen.findByTestId("info-dive-btn");
    expect(diveBtn).toHaveTextContent(/Dive in/i);
  });

  it("Handles render_offer (plays spoken line, closes card, resumes lesson, shows rendering… chip) and explainer.ready / explainer.failed toasts", async () => {
    useSessionStore.getState().setAudioUnlocked(true);
    useSessionStore.getState().setMicMuted(true);
    render(<VoiceLayer lessonId="heart" />);

    act(() => {
      usePlayerStore.getState().pause("user");
    });

    const input = await screen.findByLabelText(/Question for the voice tutor/i);
    fireEvent.change(input, {
      target: { value: "What's inside a red blood cell?" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Ask$/i }));

    await waitFor(() => {
      expect(createdAudios).toHaveLength(1);
      expect(createdAudios[0].playCalls).toBe(1);
      expect(screen.queryByTestId("stage-listening-pill")).not.toBeInTheDocument();
      expect(screen.getByTestId("rendering-chip")).toHaveTextContent(/rendering…/i);
    });
    expect(createdAudios[0].src).toContain("/fixtures/heart/render-offer.mp3");
    expect(screen.getByTestId("render-offer-banner")).toHaveTextContent(
      /That's an interesting question! Let me draw that for you\. Let's keep watching meanwhile\./i
    );
    // Lesson stays paused until the spoken render_offer line finishes (no narration overlap)
    expect(usePlayerStore.getState().status).toBe("paused");

    act(() => {
      createdAudios[0].onended?.();
    });
    await waitFor(() => {
      expect(usePlayerStore.getState().status).toBe("playing");
    });

    act(() => {
      emitFixtureRealtimeEvent({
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
          reason: "After cardiac muscle cells",
        },
        sources: [
          {
            title: "Red Blood Cells — NCBI",
            url: "https://www.ncbi.nlm.nih.gov/books/NBK2263/",
          },
        ],
      });
    });

    const readyToast = await screen.findByTestId("bonus-ready-toast");
    expect(screen.queryByTestId("rendering-chip")).not.toBeInTheDocument();
    expect(readyToast).toHaveTextContent(
      "Your bonus level is ready: it plays after this scene"
    );

    fireEvent.click(screen.getByTestId("bonus-watch-now-btn"));
    expect(usePlayerStore.getState().status).toBe("branch");
    expect(usePlayerStore.getState().activeBranchPart).toBe("red-blood-cell");

    act(() => {
      emitFixtureRealtimeEvent({
        type: "explainer.ready",
        lesson_id: "heart",
        job_id: "job-exp-end",
        source: "question",
        title: "Pacemaker Nodes",
        segments: [],
        placement: {
          after_segment_id: null,
          at_end: true,
          reason: "Bonus round at the end",
        },
      });
    });
    expect(await screen.findByTestId("bonus-ready-toast")).toHaveTextContent(
      "Your bonus level is ready: it plays at the end"
    );

    act(() => {
      emitFixtureRealtimeEvent({
        type: "explainer.failed",
        lesson_id: "heart",
        job_id: "job-exp-fail",
        message: "F13 vector queue timed out.",
        sources: [
          {
            title: "How the Heart Works — NIH",
            url: "https://www.nhlbi.nih.gov/health/heart",
          },
          {
            title: "Malicious link",
            url: "javascript:alert(1)",
          },
        ],
      });
    });

    const failedToast = await screen.findByTestId("bonus-failed-toast");
    expect(failedToast).toHaveTextContent(/Sorry/i);
    const failedLinks = failedToast.querySelectorAll("a");
    expect(failedLinks).toHaveLength(1);
    expect(failedLinks[0].getAttribute("href")).toBe(
      "https://www.nhlbi.nih.gov/health/heart"
    );
  });

  it("Hands-free live API + mic flow starts listening automatically on pause when session-store granted mic (never prompting when denied) and leaks zero API keys", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    resetFlagsCache();

    // StartGate already unlocked audio and granted mic permission in session-store
    useSessionStore.getState().setAudioUnlocked(true);
    useSessionStore.getState().setMicPermission("granted");
    useSessionStore.getState().setMicMuted(false);

    const mockMicStream = {
      getTracks: () => [{ stop: vi.fn() }],
    } as unknown as MediaStream;

    const inspectedRequests: Array<{ url: string; headers: Record<string, string> }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = (init?.headers as Record<string, string>) ?? {};
      inspectedRequests.push({ url, headers });

      if (url.endsWith("/v1/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            version: "1.0.0",
            flags: {},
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
            scenes: [],
            segments: [],
            parts: [],
            checkpoints: [],
            sources: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/voice/token")) {
        return new Response(
          JSON.stringify({
            token: "tok-3",
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            ws_url: "wss://eu.api.gradium.ai/api/speech/asr",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/lessons/heart/agent")) {
        return new Response(
          JSON.stringify({
            error: {
              code: "adk_agent_disabled",
              message: "ADK voice agent is disabled.",
            },
          }),
          { status: 403, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/lessons/heart/ask")) {
        return new Response(
          JSON.stringify({
            kind: "answer",
            part_key: "left-ventricle",
            text: "The left ventricle pumps oxygenated blood to your body.",
            audio_url: "https://cdn.wonderdive.test/audio/answer-lv.wav",
            offer_explainer: false,
            sources: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const wsConnections: string[] = [];
    const wsHandlers: Record<string, Array<(ev: unknown) => void>> = {};
    const mockWsRaw = {
      readyState: 1,
      send: (raw: string) => {
        const msg = JSON.parse(raw) as { type: string; flush_id?: number };
        if (msg.type === "flush") {
          for (const cb of wsHandlers.message ?? []) {
            cb({ data: JSON.stringify({ type: "flushed", flush_id: msg.flush_id }) });
          }
        }
      },
      close: () => {
        mockWsRaw.readyState = 3;
      },
      addEventListener: (evName: string, cb: (ev: unknown) => void) => {
        wsHandlers[evName] ??= [];
        wsHandlers[evName].push(cb);
      },
    };
    const mockWs = mockWsRaw as unknown as WebSocket;

    class StubWorkletNode {
      port = { onmessage: null, postMessage: vi.fn() };
      connect = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal("AudioWorkletNode", StubWorkletNode);

    render(
      <VoiceLayer
        lessonId="heart"
        micOverrides={{
          vadConsecutiveSteps: 1,
          getUserMedia: vi.fn().mockResolvedValue(mockMicStream),
          createAudioContext: () =>
            ({
              state: "running",
              destination: {},
              audioWorklet: { addModule: vi.fn().mockResolvedValue(undefined) },
              createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
              createGain: () => ({
                gain: { value: 0 },
                connect: vi.fn(),
                disconnect: vi.fn(),
              }),
              close: vi.fn().mockResolvedValue(undefined),
            }) as unknown as AudioContext,
          createWebSocket: (wsUrl) => {
            wsConnections.push(wsUrl);
            return mockWs;
          },
        }}
      />
    );

    // Pause stage (no Push-to-Talk!) -> hands-free mic starts automatically using session-store stream
    act(() => {
      usePlayerStore.getState().pause("hover");
    });

    await waitFor(() => {
      expect(wsConnections).toHaveLength(1);
    });
    expect(wsConnections[0]).toBe(
      "wss://eu.api.gradium.ai/api/speech/asr?token=tok-3"
    );

    // Simulate spoken question + semantic VAD end of turn
    act(() => {
      for (const cb of wsHandlers.open ?? []) cb({});
      for (const cb of wsHandlers.message ?? []) {
        cb({ data: JSON.stringify({ type: "ready" }) });
        cb({
          data: JSON.stringify({
            type: "text",
            text: "Why is the left ventricle so thick?",
          }),
        });
        cb({
          data: JSON.stringify({
            type: "step",
            vad: [{ horizon_s: 2.0, inactivity_prob: 0.91 }],
          }),
        });
      }
    });

    const card = await screen.findByTestId("info-card");
    expect(card).toHaveTextContent(
      "The left ventricle pumps oxygenated blood to your body."
    );
    expect(createdAudios).toHaveLength(0);

    fireEvent.click(screen.getByTestId("info-listen-btn"));
    await waitFor(() => {
      expect(createdAudios).toHaveLength(1);
      expect(createdAudios[0].src).toBe(
        "https://cdn.wonderdive.test/audio/answer-lv.wav"
      );
    });

    // Zero API keys in any browser HTTP or WebSocket request
    for (const req of inspectedRequests) {
      const headerKeys = Object.keys(req.headers).map((k) => k.toLowerCase());
      expect(headerKeys).not.toContain("x-api-key");
      expect(JSON.stringify(req)).not.toMatch(/gsk_|f13_esp_|tvly-|AIza/);
    }
    for (const wsUrl of wsConnections) {
      expect(wsUrl).not.toMatch(/x-api-key|gsk_|f13_esp_|tvly-|AIza/);
    }
  });

  it("sanitizes untrusted source URLs strictly to http(s)", () => {
    expect(sanitizeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeHttpUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeHttpUrl("https://www.nhlbi.nih.gov/health/heart")).toBe(
      "https://www.nhlbi.nih.gov/health/heart"
    );
    const cleaned = sanitizeSources([
      { title: "Bad", url: "javascript:void(0)" },
      { title: "Good", url: "https://my.clevelandclinic.org/health" },
    ]);
    expect(cleaned).toHaveLength(1);
    expect(cleaned[0].displayDomain).toBe("my.clevelandclinic.org");
  });

  it("GradiumMic connects to ws_url from /v1/voice/token response and mints a fresh token per connection", async () => {
    const openedUrls: string[] = [];
    let tokenSeq = 0;

    class StubWorkletNode {
      port = { onmessage: null, postMessage: vi.fn() };
      connect = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal("AudioWorkletNode", StubWorkletNode);

    const fakeAudioContext = {
      state: "running",
      destination: {},
      audioWorklet: { addModule: vi.fn().mockResolvedValue(undefined) },
      createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
      createGain: () => ({
        gain: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as AudioContext;

    const fakeStream = {
      getTracks: () => [{ stop: vi.fn() }],
    } as unknown as MediaStream;

    const fetchToken = vi.fn(async () => {
      tokenSeq += 1;
      return {
        token: `fresh-tok-${tokenSeq}`,
        expires_at: new Date(Date.now() + 4_000).toISOString(),
        ws_url:
          tokenSeq === 1
            ? "wss://eu.api.gradium.ai/api/speech/asr"
            : "wss://us.api.gradium.ai/api/speech/asr",
      };
    });

    const mic = createGradiumMic({
      fixtureMode: false,
      fetchToken,
      getUserMedia: vi.fn().mockResolvedValue(fakeStream),
      createAudioContext: () => fakeAudioContext,
      createWebSocket: (url) => {
        openedUrls.push(url);
        return {
          readyState: 1,
          send: vi.fn(),
          close: vi.fn(),
          addEventListener: vi.fn(),
        } as unknown as WebSocket;
      },
    });

    await mic.start();
    mic.cancel();
    await mic.start();
    mic.cancel();

    expect(fetchToken).toHaveBeenCalledTimes(2);
    expect(openedUrls).toEqual([
      "wss://eu.api.gradium.ai/api/speech/asr?token=fresh-tok-1",
      "wss://us.api.gradium.ai/api/speech/asr?token=fresh-tok-2",
    ]);
  });
});
