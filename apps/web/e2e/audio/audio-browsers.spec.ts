import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

interface BrowserAudioDiagnostics {
  unlocked: boolean;
  unlockCount: number;
  lastUnlockMs: number | null;
  contextState: string;
  sampleRate: number | null;
  primedChannels: string[];
  narrationSrc: string | null;
  narrationPaused: boolean;
  narrationMuted: boolean;
  narrationCurrentTime: number;
}

interface BrowserVoiceStageLog {
  stage: string;
  elapsedMs: number;
  stageMs?: number;
  detail?: Record<string, unknown>;
}

const API_PORT = Number(process.env.PLAYWRIGHT_API_PORT || 8197);
const API_BASE_URL = `http://127.0.0.1:${API_PORT}`;

let cachedDemoLessonBody: string | null = null;

async function ensureDemoLessonReady(
  request: APIRequestContext,
  page?: Page
): Promise<{
  lessonPath: string;
  apiAvailable: boolean;
  gradiumConfigured: boolean;
}> {
  let result = {
    lessonPath: "/lesson/heart",
    apiAvailable: false,
    gradiumConfigured: false,
  };

  try {
    const healthRes = await request.get(`${API_BASE_URL}/v1/health`, {
      timeout: 4_000,
    });
    if (healthRes.ok()) {
      const health = (await healthRes.json()) as {
        configured?: { gradium?: boolean };
      };
      const startRes = await request.post(`${API_BASE_URL}/v1/demo/start`, {
        data: { replay_realtime: false },
        timeout: 5_000,
      });
      if (startRes.ok()) {
        const started = (await startRes.json()) as { lesson_id?: string };
        if (!cachedDemoLessonBody) {
          const demoLessonRes = await request.get(
            `${API_BASE_URL}/v1/demo/lesson`,
            { timeout: 4_000 }
          );
          if (demoLessonRes.ok()) {
            cachedDemoLessonBody = await demoLessonRes.text();
          }
        }
        result = {
          lessonPath: `/lesson/${started.lesson_id || "demo-heart"}`,
          apiAvailable: true,
          gradiumConfigured: Boolean(health.configured?.gradium),
        };
      } else {
        result = {
          lessonPath: "/lesson/heart",
          apiAvailable: true,
          gradiumConfigured: Boolean(health.configured?.gradium),
        };
      }
    }
  } catch {
    // Fallback to offline fixture mode when API server is absent
  }

  // Prevent back-to-back 3-browser E2E page loads (~48 GETs in <45s) from exhausting
  // the per-minute `lessons_read` bucket while keeping real API calls as primary.
  if (page && cachedDemoLessonBody) {
    const fallbackBody = cachedDemoLessonBody;
    await page.route("**/v1/lessons/demo-heart", async (route) => {
      if (route.request().method() !== "GET") {
        await route.continue();
        return;
      }
      const upstream = await route.fetch();
      if (upstream.status() === 429) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: fallbackBody,
        });
        return;
      }
      await route.fulfill({ response: upstream });
    });
  }

  return result;
}

async function suppressSpotlightTour(page: Page): Promise<void> {
  await page.addInitScript(() => {
    try {
      window.localStorage.setItem("wonderdive:tour:done:v1", "1");
    } catch {
      // Ignore storage errors
    }
  });
}

async function clickStartGateAndClearPointer(page: Page): Promise<void> {
  const startPlayBtn = page.getByTestId("start-gate-play");
  await expect(startPlayBtn).toBeEnabled({ timeout: 20_000 });
  await startPlayBtn.click();
  // Move pointer onto TopBar chrome immediately before StartGate unmounts
  await page.mouse.move(12, 12);
  await expect(page.getByTestId("start-gate")).toHaveCount(0, {
    timeout: 10_000,
  });

  // If progressive fixture mode shows "Start Now", click it and clear pointer again
  const startNowBtn = page.getByRole("button", { name: /start now/i });
  if (await startNowBtn.isVisible({ timeout: 1_200 }).catch(() => false)) {
    await startNowBtn.click();
    await page.mouse.move(12, 12);
  }
}

async function readAudioDiagnostics(
  page: Page
): Promise<BrowserAudioDiagnostics | null> {
  return page.evaluate(() => {
    const w = window as unknown as {
      __wonderdiveAudioDiagnostics?: () => BrowserAudioDiagnostics;
    };
    return w.__wonderdiveAudioDiagnostics
      ? w.__wonderdiveAudioDiagnostics()
      : null;
  });
}

test.describe("Issue #97 · Cross-browser Audio, Mic Worklet & Live Voice Agent", () => {
  test("unlocks shared AudioContext on StartGate gesture, plays narration, and autoplays subsequent scenes", async ({
    page,
    request,
    browserName,
  }) => {
    await suppressSpotlightTour(page);

    // Spy on navigator.permissions.query to guarantee Firefox-unsafe `{name: 'microphone'}` is NEVER called
    await page.addInitScript(() => {
      const w = window as unknown as { __micPermQueries?: number };
      w.__micPermQueries = 0;
      if (
        navigator.permissions &&
        typeof navigator.permissions.query === "function"
      ) {
        const orig = navigator.permissions.query.bind(navigator.permissions);
        navigator.permissions.query = ((desc: PermissionDescriptor) => {
          if ((desc as { name?: string })?.name === "microphone") {
            w.__micPermQueries = (w.__micPermQueries ?? 0) + 1;
          }
          return orig(desc);
        }) as typeof navigator.permissions.query;
      }
    });

    const env = await ensureDemoLessonReady(request, page);
    await page.goto(env.lessonPath);

    const preUnlock = await readAudioDiagnostics(page);
    if (preUnlock) {
      expect(preUnlock.unlocked).toBe(false);
    }

    await clickStartGateAndClearPointer(page);

    // 1. Verify shared AudioContext is running & narration <audio> is actively playing unmuted
    await expect
      .poll(
        async () => {
          const diag = await readAudioDiagnostics(page);
          return Boolean(
            diag &&
              diag.unlocked &&
              diag.contextState === "running" &&
              !diag.narrationPaused &&
              !diag.narrationMuted &&
              diag.narrationCurrentTime > 0.05
          );
        },
        { timeout: 12_000 }
      )
      .toBe(true);

    const firstSceneDiag = (await readAudioDiagnostics(page))!;
    expect(firstSceneDiag.primedChannels).toEqual(
      expect.arrayContaining(["narration", "part"])
    );
    expect(firstSceneDiag.sampleRate).toBeGreaterThanOrEqual(8000);
    const firstSrc = firstSceneDiag.narrationSrc;
    expect(firstSrc).toBeTruthy();

    // 2. Ensure Scene 1's first block is ready, jump to Scene 1, and verify primed <audio> autoplays
    const block1 = page.locator('[data-block-id="seg-1"]');
    if ((await block1.count()) > 0) {
      await expect(block1).toHaveAttribute("data-block-status", "ready", {
        timeout: 15_000,
      });
    }

    const chapter1Pill = page.getByTestId("chapter-pill-1");
    await expect(chapter1Pill).toBeVisible({ timeout: 8_000 });
    await chapter1Pill.click();
    await page.mouse.move(12, 12);

    await expect
      .poll(
        async () => {
          const diag = await readAudioDiagnostics(page);
          return Boolean(
            diag &&
              diag.narrationSrc &&
              diag.narrationSrc !== firstSrc &&
              !diag.narrationPaused &&
              !diag.narrationMuted &&
              diag.narrationCurrentTime > 0.05
          );
        },
        { timeout: 12_000 }
      )
      .toBe(true);

    const secondSceneDiag = (await readAudioDiagnostics(page))!;
    const micPermQueries = await page.evaluate(
      () =>
        (window as unknown as { __micPermQueries?: number }).__micPermQueries ??
        0
    );
    expect(micPermQueries).toBe(0);

    test.info().annotations.push({
      type: "audio-engine-report",
      description: `${browserName}: context=${secondSceneDiag.contextState} @ ${secondSceneDiag.sampleRate}Hz, unlockMs=${secondSceneDiag.lastUnlockMs}ms, scene0->scene1 autoplay OK`,
    });
  });

  test("resamples device sample-rate audio to 24 kHz PCM in AudioWorklet, shows denied/no-device UI cleanly, and stops mic tracks on resume", async ({
    page,
    request,
    browserName,
  }) => {
    await suppressSpotlightTour(page);
    const env = await ensureDemoLessonReady(request, page);

    // Track MediaStreamTracks returned by real/fake getUserMedia so we can assert stop() on leave/resume
    await page.addInitScript(() => {
      const w = window as unknown as {
        __capturedMicTracks?: Array<{ readyState: string }>;
      };
      w.__capturedMicTracks = [];
      if (
        navigator.mediaDevices &&
        typeof navigator.mediaDevices.getUserMedia === "function"
      ) {
        const origGum = navigator.mediaDevices.getUserMedia.bind(
          navigator.mediaDevices
        );
        navigator.mediaDevices.getUserMedia = async (constraints) => {
          const stream = await origGum(constraints);
          for (const t of stream.getTracks()) {
            w.__capturedMicTracks!.push(t);
          }
          return stream;
        };
      }
    });

    await page.goto(env.lessonPath);
    await clickStartGateAndClearPointer(page);

    // 1. Verify real browser AudioWorklet (`pcm-processor.js`) resamples native context rate -> 24,000 Hz 16-bit PCM
    const workletCheck = await page.evaluate(async () => {
      const Ctor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!Ctor) throw new Error("No AudioContext");
      const ctx = new Ctor();
      if (ctx.state === "suspended") {
        await ctx.resume();
      }
      await ctx.audioWorklet.addModule("/worklets/pcm-processor.js");

      // Use real fake mic stream when available (Chromium & Firefox); synthesize 440 Hz tone stream in headless WebKit
      let micStream: MediaStream | null = null;
      let osc: OscillatorNode | null = null;
      let source: AudioNode;

      try {
        micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        source = ctx.createMediaStreamSource(micStream);
      } catch {
        osc = ctx.createOscillator();
        osc.frequency.value = 440;
        const gain = ctx.createGain();
        gain.gain.value = 0.4;
        osc.connect(gain);
        osc.start();
        source = gain;
      }

      const worklet = new AudioWorkletNode(ctx, "pcm-processor", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        processorOptions: { inputSampleRate: ctx.sampleRate },
      });
      const sink = ctx.createGain();
      sink.gain.value = 0;
      source.connect(worklet);
      worklet.connect(sink);
      sink.connect(ctx.destination);

      const firstChunk = await new Promise<{
        samples: number;
        sampleRate: number;
        inputSampleRate: number;
        byteLength: number;
      }>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for AudioWorklet PCM frame")),
          4_000
        );
        worklet.port.onmessage = (ev) => {
          if (ev.data && ev.data.type === "pcm") {
            clearTimeout(timer);
            resolve({
              samples: ev.data.samples,
              sampleRate: ev.data.sampleRate,
              inputSampleRate: ev.data.inputSampleRate,
              byteLength: (ev.data.pcm as ArrayBuffer).byteLength,
            });
          }
        };
      });

      worklet.port.postMessage({ type: "stop" });
      worklet.disconnect();
      source.disconnect();
      osc?.stop();
      if (micStream) {
        for (const t of micStream.getTracks()) t.stop();
      }
      await ctx.close();
      return {
        contextSampleRate: ctx.sampleRate,
        ...firstChunk,
      };
    });

    expect(workletCheck.samples).toBe(1920);
    expect(workletCheck.sampleRate).toBe(24000);
    expect(workletCheck.byteLength).toBe(3840); // 1920 * 2 bytes (Int16)
    expect(workletCheck.inputSampleRate).toBe(workletCheck.contextSampleRate);

    // 2. In Chromium & Firefox (where fake device mic granted permission), verify pause opens mic and resume stops all tracks!
    if (browserName === "chromium" || browserName === "firefox") {
      const talkBtn = page.getByTestId("controls-talk-to-ai");
      await talkBtn.click();
      await page.mouse.move(12, 12);
      await expect(talkBtn).toHaveAttribute("data-listening", "true");
      await expect(page.getByTestId("stage-listening-pill")).toBeVisible();
      await expect(page.getByTestId("mic-state-badge")).toHaveAttribute(
        "data-mic-state",
        "listening"
      );

      // Resume playback -> mic MUST close and every captured track must be stopped ("ended")
      await page.getByTestId("controls-play-pause").click();
      await page.mouse.move(12, 12);
      await expect
        .poll(
          async () =>
            page.evaluate(() => {
              const w = window as unknown as {
                __capturedMicTracks?: Array<{ readyState: string }>;
              };
              const tracks = w.__capturedMicTracks ?? [];
              return (
                tracks.length >= 1 &&
                tracks.every((t) => t.readyState === "ended")
              );
            }),
          { timeout: 5_000 }
        )
        .toBe(true);
    }

    // 3. Verify clean UI state when no microphone device exists (`NotFoundError`)
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "mediaDevices", {
        value: {
          getUserMedia: () =>
            Promise.reject(
              Object.assign(new Error("Requested device not found"), {
                name: "NotFoundError",
              })
            ),
        },
        configurable: true,
      });
    });

    await page.goto(env.lessonPath);
    await clickStartGateAndClearPointer(page);

    await expect(page.getByTestId("controls-mic")).toHaveAttribute(
      "aria-label",
      /unavailable.*typing fallback/i
    );
    await page.getByTestId("controls-play-pause").click();
    await page.mouse.move(12, 12);
    await expect(page.getByTestId("listening-typing-fallback")).toBeVisible();
    await expect(page.getByTestId("listening-type-input")).toBeVisible();

    test.info().annotations.push({
      type: "mic-worklet-report",
      description: `${browserName}: AudioWorklet resampled ${workletCheck.contextSampleRate}Hz -> ${workletCheck.sampleRate}Hz (${workletCheck.samples} Int16 samples/frame), no-device fallback OK`,
    });
  });

  test("Chromium live voice agent: spoken WAV -> /v1/voice/token -> Gradium STT WebSocket -> transcript -> answer -> TTS playback", async ({
    page,
    request,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "Spoken WAV file capture (--use-file-for-fake-audio-capture) is Chromium-specific"
    );

    await suppressSpotlightTour(page);
    const env = await ensureDemoLessonReady(request, page);

    // If running in an unconfigured offline CI job without GRADIUM_API_KEY, stub WS STT cleanly;
    // when GRADIUM_API_KEY is configured (local/staging), run 100% LIVE against Gradium!
    if (!env.gradiumConfigured) {
      await page.route("**/v1/voice/token", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: { "Cache-Control": "no-store" },
          body: JSON.stringify({
            token: "ci-ephemeral-single-use-tok",
            expires_at: new Date(Date.now() + 30_000).toISOString(),
            ws_url: "ws://127.0.0.1:9/speech/asr",
          }),
        });
      });

      await page.addInitScript(() => {
        const OrigWS = window.WebSocket;
        class MockSttWebSocket extends EventTarget {
          static CONNECTING = 0;
          static OPEN = 1;
          static CLOSING = 2;
          static CLOSED = 3;
          readyState = 0;
          url: string;
          private audioChunks = 0;
          constructor(url: string, protocols?: string | string[]) {
            super();
            this.url = url;
            if (!url.includes("/speech/asr")) {
              return new OrigWS(url, protocols) as unknown as MockSttWebSocket;
            }
            setTimeout(() => {
              this.readyState = 1;
              this.dispatchEvent(new Event("open"));
            }, 15);
          }
          send(data: string) {
            const msg = JSON.parse(data) as { type: string; flush_id?: number };
            if (msg.type === "setup") {
              setTimeout(() => {
                this.dispatchEvent(
                  new MessageEvent("message", {
                    data: JSON.stringify({ type: "ready", sample_rate: 24000 }),
                  })
                );
              }, 15);
            } else if (msg.type === "audio") {
              this.audioChunks += 1;
              if (this.audioChunks === 4) {
                this.dispatchEvent(
                  new MessageEvent("message", {
                    data: JSON.stringify({
                      type: "text",
                      text: "What does the right ventricle do?",
                    }),
                  })
                );
              } else if (this.audioChunks >= 6 && this.audioChunks <= 12) {
                this.dispatchEvent(
                  new MessageEvent("message", {
                    data: JSON.stringify({
                      type: "step",
                      vad: [{ horizon_s: 2.0, inactivity_prob: 0.95 }],
                    }),
                  })
                );
              }
            } else if (msg.type === "flush") {
              this.dispatchEvent(
                new MessageEvent("message", {
                  data: JSON.stringify({
                    type: "flushed",
                    flush_id: msg.flush_id ?? 1,
                  }),
                })
              );
            }
          }
          close() {
            this.readyState = 3;
            this.dispatchEvent(new CloseEvent("close", { code: 1000 }));
          }
        }
        window.WebSocket = MockSttWebSocket as unknown as typeof WebSocket;
      });
    }

    const tokenStatuses: number[] = [];
    const askQuestions: string[] = [];
    const leakedSecrets: string[] = [];

    page.on("request", (req) => {
      const url = req.url();
      const headers = JSON.stringify(req.headers());
      if (/gsk_[A-Za-z0-9]{12,}|x-api-key/i.test(url + headers)) {
        leakedSecrets.push(url);
      }
      if (url.includes("/ask") && req.method() === "POST") {
        try {
          const body = JSON.parse(req.postData() || "{}") as {
            question?: string;
          };
          if (body.question) askQuestions.push(body.question);
        } catch {
          // Ignore parse errors
        }
      }
    });

    page.on("response", (res) => {
      if (res.url().includes("/v1/voice/token")) {
        tokenStatuses.push(res.status());
      }
    });

    await page.goto(env.lessonPath);
    await clickStartGateAndClearPointer(page);

    // Pause lesson -> hands-free voice agent opens automatically (`voiceAssistantOpen === false`)
    // and Chromium streams `spoken-question.wav` into Gradium STT -> /ask -> stage InfoCard!
    await page.getByTestId("controls-play-pause").click();
    await page.mouse.move(12, 12);

    // Wait for STT transcript -> /ask answer -> InfoCard rendered on stage!
    const infoCard = page.getByTestId("info-card");
    await expect(infoCard).toBeVisible({ timeout: 30_000 });
    await expect(infoCard).toContainText(/right ventricle|oxygen|lungs|pumps/i, {
      timeout: 10_000,
    });

    expect(tokenStatuses.length).toBeGreaterThanOrEqual(1);
    expect(tokenStatuses[0]).toBe(200);
    expect(askQuestions.length).toBeGreaterThanOrEqual(1);
    expect(askQuestions[0].toLowerCase()).toMatch(/right|ventricle/);
    expect(leakedSecrets).toEqual([]);

    // Click `🔊 Listen` on the answer card -> verify TTS audio plays cleanly!
    const listenBtn = page.getByTestId("info-listen-btn");
    await expect(listenBtn).toBeVisible();
    await listenBtn.click();
    await expect(listenBtn).toHaveAttribute("aria-pressed", "true", {
      timeout: 8_000,
    });

    const stageLogs = await page.evaluate(
      () =>
        (
          window as unknown as {
            __wonderdiveVoiceLogs?: BrowserVoiceStageLog[];
          }
        ).__wonderdiveVoiceLogs ?? []
    );
    const stageNames = stageLogs.map((s) => s.stage);
    expect(stageNames).toEqual(
      expect.arrayContaining([
        "permission_granted",
        "audio_graph_ready",
        "token_fetched",
        "ws_open",
        "ws_ready",
        "first_transcript",
        "turn_committed",
      ])
    );

    const committedLog = stageLogs.find((s) => s.stage === "turn_committed");
    test.info().annotations.push({
      type: "live-stt-report",
      description: `chromium (liveGradium=${env.gradiumConfigured}): transcript=${JSON.stringify(askQuestions[0])}, totalTurnMs=${committedLog?.elapsedMs ?? "?"}ms`,
    });
  });

  test("starts narration within 2 s even when microphone permission is never granted (prompt left pending)", async ({
    browser,
    request,
    browserName,
  }) => {
    // Fresh context WITHOUT `permissions: ["microphone"]` + pending getUserMedia promise
    // simulating a user leaving the browser's microphone permission prompt unanswered.
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();

    try {
      const env = await ensureDemoLessonReady(request, page);
      await suppressSpotlightTour(page);
      await page.addInitScript(() => {
        const w = window as unknown as {
          __micPromptRequests?: number;
          __resolvePendingMic?: () => void;
        };
        w.__micPromptRequests = 0;

        Object.defineProperty(navigator, "mediaDevices", {
          value: {
            getUserMedia: () => {
              w.__micPromptRequests = (w.__micPromptRequests ?? 0) + 1;
              return new Promise<MediaStream>((resolve) => {
                w.__resolvePendingMic = () => {
                  resolve({
                    getTracks: () => [{ stop: () => {} }],
                    getAudioTracks: () => [{ stop: () => {} }],
                  } as unknown as MediaStream);
                };
              });
            },
          },
          configurable: true,
        });
      });

      await page.goto(env.lessonPath);

      const startPlayBtn = page.getByTestId("start-gate-play");
      await expect(startPlayBtn).toBeEnabled({ timeout: 20_000 });

      const tClick = Date.now();
      await startPlayBtn.click();
      await page.mouse.move(12, 12);

      // StartGate MUST close and unmuted narration MUST start playing within 2,000 ms
      // even though `getUserMedia` is still pending ("prompt" unanswered)!
      await expect(page.getByTestId("start-gate")).toHaveCount(0, {
        timeout: 1_800,
      });

      if (!env.apiAvailable) {
        const startNowBtn = page.getByRole("button", { name: /start now/i });
        if (await startNowBtn.isVisible({ timeout: 300 }).catch(() => false)) {
          await startNowBtn.click();
          await page.mouse.move(12, 12);
        }
      }

      await expect
        .poll(
          async () => {
            const diag = await readAudioDiagnostics(page);
            return Boolean(
              diag &&
                diag.unlocked &&
                !diag.narrationPaused &&
                !diag.narrationMuted &&
                diag.narrationCurrentTime > 0.02
            );
          },
          { timeout: 2_000, intervals: [50, 100, 150] }
        )
        .toBe(true);

      const startLatencyMs = Date.now() - tClick;
      expect(startLatencyMs).toBeLessThan(2_000);

      const promptRequests = await page.evaluate(
        () =>
          (window as unknown as { __micPromptRequests?: number })
            .__micPromptRequests ?? 0
      );
      expect(promptRequests).toBe(1);

      // Simulate learner clicking "Allow" on the open mic prompt while narration is already playing
      await page.evaluate(() => {
        (
          window as unknown as { __resolvePendingMic?: () => void }
        ).__resolvePendingMic?.();
      });
      await expect(page.getByTestId("controls-mic")).toHaveAttribute(
        "aria-label",
        /mute hands-free microphone/i,
        { timeout: 3_000 }
      );

      test.info().annotations.push({
        type: "pending-mic-report",
        description: `${browserName}: narration started in ${startLatencyMs}ms (< 2000ms) while mic prompt remained pending`,
      });
    } finally {
      await context.close();
    }
  });
});
