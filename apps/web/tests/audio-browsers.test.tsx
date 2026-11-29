import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControlsPanel } from "@/components/shell/ControlsPanel";
import { StartGate } from "@/components/shell/StartGate";
import {
  acquireNarrationAudio,
  buildSilentWavBytes,
  getAudioDiagnostics,
  getPrimedAudioElement,
  getSharedAudioContext,
  resetAudioUnlockForTests,
  unlockBrowserAudio,
} from "@/lib/audio-unlock";
import {
  buildGradiumSttUrl,
  classifyMicCaptureError,
  createGradiumMic,
  joinTranscriptSegments,
  probeMicrophonePermission,
  resampleFloat32To24kPcm16,
  type VoiceStageLogEntry,
} from "@/lib/gradium-mic";
import { usePlayerStore } from "@/lib/player-store";
import { useSessionStore } from "@/lib/session-store";

type WorkletPcmMessage = {
  type: string;
  pcm: ArrayBuffer;
  samples: number;
  sampleRate: number;
  inputSampleRate: number;
  rms: number;
  final: boolean;
};

interface SimulatedWorkletInstance {
  port: {
    postMessage: (msg: WorkletPcmMessage) => void;
    onmessage: ((ev: { data: { type: string } }) => void) | null;
  };
  process: (inputs: Float32Array[][]) => boolean;
}

type WorkletCtor = new (options?: {
  processorOptions?: { inputSampleRate?: number };
}) => SimulatedWorkletInstance;

function loadWorkletAtRate(sampleRate: number): {
  Ctor: WorkletCtor;
  reEvalDoesNotThrow: boolean;
} {
  const workletPath = path.resolve(
    __dirname,
    "../public/worklets/pcm-processor.js"
  );
  const code = readFileSync(workletPath, "utf8");
  let capturedCtor: WorkletCtor | null = null;
  let registeredOnce = false;

  class MockBase {
    port = {
      postMessage: (_msg: WorkletPcmMessage) => {},
      onmessage: null as ((ev: { data: { type: string } }) => void) | null,
    };
  }

  const sandbox = {
    Math,
    Number,
    Int16Array,
    Float32Array,
    ArrayBuffer,
    sampleRate,
    AudioWorkletProcessor: MockBase,
    registerProcessor: (_name: string, ctor: WorkletCtor) => {
      if (registeredOnce) {
        throw new Error("NotSupportedError: Duplicate processor registration");
      }
      registeredOnce = true;
      capturedCtor = ctor;
    },
  };
  (sandbox as Record<string, unknown>).globalThis = sandbox;

  vm.runInNewContext(code, sandbox);
  let reEvalDoesNotThrow = true;
  try {
    vm.runInNewContext(code, sandbox);
  } catch {
    reEvalDoesNotThrow = false;
  }

  if (!capturedCtor) {
    throw new Error("pcm-processor failed to register");
  }
  return { Ctor: capturedCtor, reEvalDoesNotThrow };
}

describe("Issue #97 · Cross-browser Audio Unlock, Resampling & Gradium Voice Agent", () => {
  beforeEach(() => {
    resetAudioUnlockForTests();
    useSessionStore.getState().resetSession();
    usePlayerStore.getState().reset("heart");
  });

  afterEach(() => {
    resetAudioUnlockForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("supports webkitAudioContext fallback, resumes synchronously inside gesture, and primes reusable <audio> elements with unmuted WAV silence", async () => {
    const silentWav = buildSilentWavBytes();
    const ascii = String.fromCharCode(...silentWav.slice(0, 4)) +
      String.fromCharCode(...silentWav.slice(8, 12));
    expect(ascii).toBe("RIFFWAVE");

    // Simulate Safari with webkitAudioContext only (no window.AudioContext)
    const ctorOptionsSeen: unknown[] = [];
    let resumeCalledSync = false;
    const resumeMock = vi.fn(() => {
      resumeCalledSync = true;
      fakeWebkitCtx.state = "running";
      return Promise.resolve();
    });

    const fakeWebkitCtx = {
      state: "suspended" as AudioContextState,
      sampleRate: 44100,
      destination: {},
      resume: resumeMock,
      close: vi.fn().mockResolvedValue(undefined),
      createBuffer: vi.fn(() => ({})),
      createBufferSource: vi.fn(() => ({
        buffer: null,
        connect: vi.fn(),
        start: vi.fn(),
      })),
      createGain: vi.fn(() => ({
        gain: { value: 1 },
        connect: vi.fn(),
      })),
    };

    class FakeWebkitAudioContext {
      constructor(opts?: unknown) {
        ctorOptionsSeen.push(opts);
        return fakeWebkitCtx as unknown as FakeWebkitAudioContext;
      }
    }

    vi.stubGlobal("AudioContext", undefined);
    (
      globalThis as unknown as { webkitAudioContext?: unknown }
    ).webkitAudioContext = FakeWebkitAudioContext;

    const createdAudioEls: Array<{
      src: string;
      muted: boolean;
      paused: boolean;
      playMutedStates: boolean[];
      playSrcs: string[];
    }> = [];

    class FakeSafariAudio {
      src = "";
      preload = "auto";
      muted = true;
      paused = true;
      currentTime = 0;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      playMutedStates: boolean[] = [];
      playSrcs: string[] = [];
      private attrs = new Map<string, string>();

      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
        if (k === "src") this.src = v;
      }
      getAttribute(k: string) {
        if (k === "src") return this.src || null;
        return this.attrs.get(k) ?? null;
      }
      constructor() {
        createdAudioEls.push(this);
      }
      play() {
        this.paused = false;
        this.playMutedStates.push(this.muted);
        this.playSrcs.push(this.src);
        return Promise.resolve();
      }
      pause() {
        this.paused = true;
      }
    }
    vi.stubGlobal("Audio", FakeSafariAudio);

    try {
      // Invoke unlockBrowserAudio WITHOUT awaiting yet -> resume() & play() MUST fire synchronously!
      const unlockPromise = unlockBrowserAudio();
      expect(resumeCalledSync).toBe(true);
      // Native device sample rate preserved (no forced 24kHz option!)
      expect(ctorOptionsSeen).toEqual([undefined]);
      // Both narration and part channels primed synchronously with muted=false & blob: WAV URL
      expect(createdAudioEls).toHaveLength(2);
      expect(createdAudioEls[0].playMutedStates[0]).toBe(false);
      expect(createdAudioEls[0].playSrcs[0]).toMatch(/^blob:/);

      const res = await unlockPromise;
      expect(res.contextState).toBe("running");
      expect(res.sampleRate).toBe(44100);
      expect(res.primedChannels).toEqual(["narration", "part"]);

      // Shared singleton context returned on subsequent lookups
      expect(getSharedAudioContext()).toBe(fakeWebkitCtx);

      // Later scenes & dive-ins reuse the EXACT SAME gesture-blessed narration element
      const primedNarration = getPrimedAudioElement("narration");
      const seg0El = acquireNarrationAudio("/fixtures/heart/seg-0.mp3", {
        muted: false,
      });
      const seg1El = acquireNarrationAudio("/fixtures/heart/seg-1.mp3", {
        muted: false,
      });
      const bonusEl = acquireNarrationAudio("/fixtures/heart/bonus-rbc-0.mp3", {
        muted: false,
      });
      expect(seg0El).toBe(primedNarration);
      expect(seg1El).toBe(primedNarration);
      expect(bonusEl).toBe(primedNarration);
      expect(getAudioDiagnostics().unlocked).toBe(true);
    } finally {
      delete (globalThis as unknown as { webkitAudioContext?: unknown })
        .webkitAudioContext;
    }
  });

  it("StartGate avoids navigator.permissions.query({name:'microphone'}) (Firefox safe) and distinguishes denied vs missing mic", async () => {
    // Simulate Firefox throwing TypeError if permissions.query({ name: 'microphone' }) is ever called
    const permissionsQuerySpy = vi.fn(() => {
      throw new TypeError(
        "'microphone' is not a valid value for enumeration PermissionName"
      );
    });
    Object.defineProperty(navigator, "permissions", {
      value: { query: permissionsQuerySpy },
      configurable: true,
    });

    // 1. Missing device (NotFoundError) -> micPermission = "unavailable"
    const notFoundErr = Object.assign(new Error("Requested device not found"), {
      name: "NotFoundError",
    });
    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia: vi.fn().mockRejectedValue(notFoundErr) },
      configurable: true,
    });

    const permNoDevice = await probeMicrophonePermission();
    expect(permNoDevice).toBe("unavailable");
    expect(permissionsQuerySpy).not.toHaveBeenCalled();
    expect(classifyMicCaptureError(notFoundErr)).toMatchObject({
      code: "mic_no_device",
      permission: "unavailable",
    });

    // 2. User denied permission (NotAllowedError) in StartGate -> micPermission = "denied", playback still starts!
    const notAllowedErr = Object.assign(new Error("Permission denied by user"), {
      name: "NotAllowedError",
    });
    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia: vi.fn().mockRejectedValue(notAllowedErr) },
      configurable: true,
    });

    render(
      <div>
        <StartGate title="Heart Dive" chapterCount={6} />
        <ControlsPanel
          scenes={[]}
          mobileSheetOpen={false}
          onMobileSheetOpenChange={vi.fn()}
        />
      </div>
    );
    fireEvent.click(screen.getByTestId("controls-play-pause"));

    await waitFor(() => {
      expect(useSessionStore.getState().audioUnlocked).toBe(true);
      expect(useSessionStore.getState().micPermission).toBe("denied");
      expect(useSessionStore.getState().micMuted).toBe(true);
      expect(usePlayerStore.getState().status).toBe("playing");
    });
    expect(permissionsQuerySpy).not.toHaveBeenCalled();
  });

  it("resamples 44.1 kHz (Safari), 48 kHz (Firefox/Chrome), and 16 kHz (Bluetooth) accurately to 24 kHz 16-bit PCM", () => {
    for (const inRate of [44100, 48000, 24000, 16000]) {
      const { Ctor, reEvalDoesNotThrow } = loadWorkletAtRate(inRate);
      expect(reEvalDoesNotThrow).toBe(true);

      const proc = new Ctor({ processorOptions: { inputSampleRate: inRate } });
      const frames: WorkletPcmMessage[] = [];
      proc.port.postMessage = (msg) => frames.push(msg);

      // Generate exactly 1.0 second of 440 Hz stereo sine wave at `inRate`
      const left = new Float32Array(inRate);
      const right = new Float32Array(inRate);
      for (let i = 0; i < inRate; i += 1) {
        const s = 0.6 * Math.sin((2 * Math.PI * 440 * i) / inRate);
        left[i] = s;
        right[i] = s;
      }

      for (let offset = 0; offset < inRate; offset += 128) {
        const lChunk = left.subarray(offset, Math.min(offset + 128, inRate));
        const rChunk = right.subarray(offset, Math.min(offset + 128, inRate));
        proc.process([[lChunk, rChunk]]);
      }
      proc.port.onmessage?.({ data: { type: "flush" } });

      const totalOutSamples = frames.reduce((sum, f) => sum + f.samples, 0);
      // 1.0 s of input at any rate must yield ~24,000 samples (+/- 2 samples)
      expect(Math.abs(totalOutSamples - 24000)).toBeLessThanOrEqual(2);
      expect(frames[0].sampleRate).toBe(24000);
      expect(frames[0].inputSampleRate).toBe(inRate);

      // Reference helper matches rate conversion
      const direct = resampleFloat32To24kPcm16(left, inRate);
      expect(Math.abs(direct.length - 24000)).toBeLessThanOrEqual(2);
      const peak = direct.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      expect(peak).toBeGreaterThan(15000);
      expect(peak).toBeLessThanOrEqual(21000);
    }
  });

  it("initializes AudioWorklet BEFORE token fetch, logs stage timings without secrets, reconnects ONCE with a fresh single-use token on close, and releases mic on visibility hide", async () => {
    const callOrder: string[] = [];
    const stageLogs: VoiceStageLogEntry[] = [];
    const tokensIssued = ["ephemeral-tok-first", "ephemeral-tok-second"];
    let tokenIdx = 0;

    const fetchToken = vi.fn(async () => {
      const tok = tokensIssued[tokenIdx] ?? `ephemeral-tok-${tokenIdx}`;
      tokenIdx += 1;
      callOrder.push(`fetchToken:${tokenIdx}`);
      return {
        token: tok,
        expires_at: new Date(Date.now() + 5000).toISOString(),
      };
    });

    let trackStopCount = 0;
    const fakeStream = {
      getAudioTracks: () => [
        {
          getSettings: () => ({ sampleRate: 44100, channelCount: 1 }),
          stop: () => {
            trackStopCount += 1;
          },
        },
      ],
      getTracks: () => [
        {
          stop: () => {
            trackStopCount += 1;
          },
        },
      ],
    } as unknown as MediaStream;

    const workletPortRef: { handler: ((ev: MessageEvent) => void) | null } = {
      handler: null,
    };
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

    const fakeCtx = {
      state: "running",
      sampleRate: 44100,
      destination: {},
      audioWorklet: {
        addModule: vi.fn(async () => {
          callOrder.push("addModule");
        }),
      },
      createMediaStreamSource: vi.fn(() => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      createGain: vi.fn(() => ({
        gain: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as AudioContext;

    const sockets: Array<{
      url: string;
      sent: Array<Record<string, unknown>>;
      listeners: Record<string, Array<(ev: unknown) => void>>;
      readyState: number;
    }> = [];

    const createWebSocket = (url: string) => {
      callOrder.push("createWebSocket");
      const entry = {
        url,
        sent: [] as Array<Record<string, unknown>>,
        listeners: {} as Record<string, Array<(ev: unknown) => void>>,
        readyState: 1,
      };
      sockets.push(entry);
      return {
        get readyState() {
          return entry.readyState;
        },
        send: (raw: string) => {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          entry.sent.push(parsed);
          if (parsed.type === "flush") {
            for (const fn of entry.listeners.message ?? []) {
              fn({
                data: JSON.stringify({
                  type: "flushed",
                  flush_id: parsed.flush_id,
                }),
              });
            }
          }
        },
        close: () => {
          entry.readyState = 3;
        },
        addEventListener: (ev: string, cb: (payload: unknown) => void) => {
          entry.listeners[ev] ??= [];
          entry.listeners[ev].push(cb);
        },
      } as unknown as WebSocket;
    };

    let committedText = "";
    const mic = createGradiumMic({
      lessonId: "heart",
      fixtureMode: false,
      reconnectDelayMs: 15,
      vadConsecutiveSteps: 2,
      fetchToken,
      getUserMedia: vi.fn(async () => {
        callOrder.push("getUserMedia");
        return fakeStream;
      }),
      createAudioContext: () => fakeCtx,
      createWebSocket,
      onStageLog: (entry) => stageLogs.push(entry),
      onTurnEnd: (txt) => {
        committedText = txt;
      },
    });

    await mic.start();

    // Verify mic & AudioWorklet initialized BEFORE fetching the 5s single-use token!
    expect(callOrder).toEqual([
      "getUserMedia",
      "addModule",
      "fetchToken:1",
      "createWebSocket",
    ]);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toContain("token=ephemeral-tok-first");

    // Buffer an audio frame before socket #1 finishes handshake
    workletPortRef.handler?.({
      data: {
        type: "pcm",
        pcm: new Int16Array(1920).fill(900).buffer,
        rms: 0.14,
      },
    } as MessageEvent);

    // Simulate unexpected close (1008 concurrency / transient drop) on socket #1!
    sockets[0].readyState = 3;
    for (const cb of sockets[0].listeners.close ?? []) {
      cb({ code: 1008, reason: "Concurrency limit exceeded" });
    }

    // Reconnects ONCE after 15ms with a BRAND-NEW single-use token!
    await waitFor(() => {
      expect(sockets).toHaveLength(2);
    });
    expect(fetchToken).toHaveBeenCalledTimes(2);
    expect(sockets[1].url).toContain("token=ephemeral-tok-second");
    expect(sockets[1].url).not.toContain("ephemeral-tok-first");

    // Open socket #2 -> ready -> flushes buffered audio -> receives text + VAD -> commits turn!
    for (const cb of sockets[1].listeners.open ?? []) cb({});
    for (const cb of sockets[1].listeners.message ?? []) {
      cb({ data: JSON.stringify({ type: "ready", sample_rate: 24000 }) });
      cb({
        data: JSON.stringify({
          type: "text",
          text: "What does the left ventricle do?",
        }),
      });
      cb({
        data: JSON.stringify({
          type: "step",
          vad: [{ horizon_s: 2.0, inactivity_prob: 0.94 }],
        }),
      });
      cb({
        data: JSON.stringify({
          type: "step",
          vad: [{ horizon_s: 2.0, inactivity_prob: 0.96 }],
        }),
      });
    }

    expect(committedText).toBe("What does the left ventricle do?");
    expect(sockets[1].sent.some((m) => m.type === "audio")).toBe(true);
    expect(trackStopCount).toBeGreaterThanOrEqual(1);

    // Stage logs recorded timings and NEVER leaked either token
    const serializedLogs = JSON.stringify(stageLogs);
    expect(serializedLogs).not.toContain("ephemeral-tok-first");
    expect(serializedLogs).not.toContain("ephemeral-tok-second");
    const loggedStageNames = stageLogs.map((l) => l.stage);
    expect(loggedStageNames).toEqual(
      expect.arrayContaining([
        "permission_granted",
        "audio_graph_ready",
        "token_fetched",
        "ws_reconnecting",
        "ws_open",
        "ws_ready",
        "first_transcript",
        "vad_turn_end",
        "turn_committed",
      ])
    );

    // Verify page hide immediately releases mic tracks when session is active
    let hideStopped = false;
    const mic2 = createGradiumMic({
      fixtureMode: false,
      fetchToken,
      getUserMedia: vi.fn().mockResolvedValue({
        getTracks: () => [
          {
            stop: () => {
              hideStopped = true;
            },
          },
        ],
      } as unknown as MediaStream),
      createAudioContext: () => fakeCtx,
      createWebSocket,
    });
    await mic2.start();
    expect(hideStopped).toBe(false);
    window.dispatchEvent(new Event("pagehide"));
    expect(hideStopped).toBe(true);
    expect(mic2.state).toBe("idle");
  });

  it("handles 10k+ character adversarial inputs in linear time with zero ReDoS backtracking", () => {
    const longSpaces = " ".repeat(12_000) + "!";
    const longRepeated = "notfound ".repeat(1_500) + "x".repeat(5_000);
    const longSegments = Array.from({ length: 200 }, (_, idx) =>
      idx % 2 === 0 ? "   word   " : ", next"
    );

    const t0 = performance.now();
    const errClass = classifyMicCaptureError(new Error(longSpaces + longRepeated));
    const joined = joinTranscriptSegments([longSpaces, ...longSegments]);
    const sttUrl = buildGradiumSttUrl("tok_" + "a".repeat(10_000));
    const elapsedMs = performance.now() - t0;

    expect(errClass.code).toBe("mic_no_device");
    expect(joined.length).toBeGreaterThan(10);
    expect(sttUrl).toContain("token=tok_");
    expect(elapsedMs).toBeLessThan(100);
  });

  it("starts playback immediately when mic permission prompt stays pending and caps slow AudioContext unlock at ~800 ms", async () => {
    let resolveMicPrompt: ((stream: MediaStream) => void) | null = null;
    const pendingGum = vi.fn(
      () =>
        new Promise<MediaStream>((resolve) => {
          resolveMicPrompt = resolve;
        })
    );
    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia: pendingGum },
      configurable: true,
    });

    const { unmount } = render(
      <div>
        <StartGate title="Heart Dive" chapterCount={6} />
        <ControlsPanel
          scenes={[]}
          mobileSheetOpen={false}
          onMobileSheetOpenChange={vi.fn()}
        />
      </div>
    );
    fireEvent.click(screen.getByTestId("controls-play-pause"));

    // Playback MUST start while the mic prompt is still open ("prompt")!
    await waitFor(() => {
      expect(useSessionStore.getState().audioUnlocked).toBe(true);
      expect(usePlayerStore.getState().status).toBe("playing");
    });
    expect(pendingGum).toHaveBeenCalledTimes(1);
    expect(useSessionStore.getState().micPermission).toBe("prompt");

    // Even after StartGate unmounts, answering the open browser prompt updates micPermission cleanly
    unmount();
    let probeTrackStopped = false;
    resolveMicPrompt!({
      getTracks: () => [
        {
          stop: () => {
            probeTrackStopped = true;
          },
        },
      ],
    } as unknown as MediaStream);

    await waitFor(() => {
      expect(useSessionStore.getState().micPermission).toBe("granted");
    });
    expect(probeTrackStopped).toBe(true);

    // Also verify a stalled AudioContext.resume() is capped by the ~800ms timeout and never hangs StartGate
    resetAudioUnlockForTests();
    useSessionStore.getState().resetSession();
    usePlayerStore.getState().reset("heart");

    vi.stubGlobal(
      "AudioContext",
      class HangingAudioContext {
        state = "suspended";
        sampleRate = 48000;
        destination = {};
        resume() {
          return new Promise<void>(() => {});
        }
        close() {
          return Promise.resolve();
        }
      }
    );

    const tStart = performance.now();
    render(
      <div>
        <StartGate title="Stalled Audio Device" chapterCount={6} />
        <ControlsPanel
          scenes={[]}
          mobileSheetOpen={false}
          onMobileSheetOpenChange={vi.fn()}
        />
      </div>
    );
    fireEvent.click(screen.getByTestId("controls-play-pause"));

    await waitFor(
      () => {
        expect(useSessionStore.getState().audioUnlocked).toBe(true);
        expect(usePlayerStore.getState().status).toBe("playing");
      },
      { timeout: 1500 }
    );
    expect(performance.now() - tStart).toBeLessThan(1300);
  });

  it("buildGradiumSttUrl enforces wss:// + gradium.ai/*.gradium.ai host and restricts ws://localhost to non-production", () => {
    expect(buildGradiumSttUrl("tok-root", "wss://gradium.ai/api/speech/asr")).toBe(
      "wss://gradium.ai/api/speech/asr?token=tok-root"
    );
    expect(
      buildGradiumSttUrl("tok-eu", "wss://eu.api.gradium.ai/api/speech/asr")
    ).toBe("wss://eu.api.gradium.ai/api/speech/asr?token=tok-eu");

    // Reject untrusted wss:// hosts and lookalike suffixes
    expect(() =>
      buildGradiumSttUrl("tok-x", "wss://evil.example/api/speech/asr")
    ).toThrow(/gradium\.ai/i);
    expect(() =>
      buildGradiumSttUrl("tok-x", "wss://gradium.ai.evil.example/api/speech/asr")
    ).toThrow(/gradium\.ai/i);
    expect(() =>
      buildGradiumSttUrl("tok-x", "wss://notgradium.ai/api/speech/asr")
    ).toThrow(/gradium\.ai/i);

    // Allow ws://localhost and ws://127.0.0.1 ONLY when NODE_ENV !== "production"
    vi.stubEnv("NODE_ENV", "test");
    expect(buildGradiumSttUrl("tok-dev", "ws://localhost:8765/speech/asr")).toBe(
      "ws://localhost:8765/speech/asr?token=tok-dev"
    );
    expect(buildGradiumSttUrl("tok-dev", "ws://127.0.0.1:8765/speech/asr")).toBe(
      "ws://127.0.0.1:8765/speech/asr?token=tok-dev"
    );

    vi.stubEnv("NODE_ENV", "production");
    expect(() =>
      buildGradiumSttUrl("tok-prod", "ws://localhost:8765/speech/asr")
    ).toThrow(/wss:\/\//i);
    expect(() =>
      buildGradiumSttUrl("tok-prod", "ws://127.0.0.1:8765/speech/asr")
    ).toThrow(/wss:\/\//i);
    expect(
      buildGradiumSttUrl("tok-prod", "wss://eu.api.gradium.ai/api/speech/asr")
    ).toBe("wss://eu.api.gradium.ai/api/speech/asr?token=tok-prod");
  });
});
