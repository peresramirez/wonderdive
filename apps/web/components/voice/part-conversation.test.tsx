import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clientPointToSvgPoint,
  computeStageCardPosition,
  findStageSvg,
  screenRectToSvgBBox,
} from "@/components/voice/area-select";
import { resolvePartDiveAction } from "@/components/voice/dive-choice";
import {
  buildCreateDiveOfferLine,
  buildPartGreeting,
  getGreetingCacheKey,
  GreetingCache,
  resetGreetingCache,
} from "@/components/voice/greeting";
import { VoiceLayer } from "@/components/voice/VoiceLayer";
import { resetFlagsCache } from "@/lib/flags";
import { createPlayerStore, usePlayerStore } from "@/lib/player-store";
import { useSessionStore } from "@/lib/session-store";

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

describe("Issue #53 · Part Conversations, Greeting Cache, Dive Choice, and Area Select", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "");
    resetFlagsCache();
    resetGreetingCache();
    usePlayerStore.getState().reset("heart");
    useSessionStore.getState().resetSession();
    installFakeAudio();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe("1. Greeting line + per-(part + audience) TTS cache (`greeting.ts`)", () => {
    it("builds audience-aware greeting lines (with zero Push-to-Talk copy) and create-dive offer copy", () => {
      expect(buildPartGreeting("Coronary vein", "teen")).toBe(
        "Hmm, curious about the coronary vein? Ask me anything about it."
      );
      expect(buildPartGreeting("Coronary vein", "kid")).toBe(
        "Ooh, curious about the coronary vein? Just ask me anything about it!"
      );
      expect(buildPartGreeting("Coronary vein", "kid")).not.toMatch(
        /push to talk/i
      );
      expect(buildPartGreeting("Circular DNA", "adult")).toContain(
        "circular DNA"
      );
      expect(buildCreateDiveOfferLine("Coronary vein", false)).toBe(
        "Great pick! I'm drawing a dive into the coronary vein. Let's keep watching meanwhile."
      );
      expect(buildCreateDiveOfferLine(null, true)).toBe(
        "Great pick! I'm drawing a dive into this area. Let's keep watching meanwhile."
      );
    });

    it("caches POST /v1/tts WAV bytes per (part + audience), coalesces concurrent requests, and falls back to text-only when TTS is busy", async () => {
      const cache = new GreetingCache();
      const sampleWav = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]).buffer;
      const ttsFetcher = vi.fn().mockResolvedValue(sampleWav);

      const first = await cache.resolve({
        partKey: "coronary-vein",
        partName: "Coronary vein",
        audience: "teen",
        fixtureMode: false,
        ttsFetcher,
      });
      expect(first.fromCache).toBe(false);
      expect(first.textOnlyFallback).toBe(false);
      expect(first.audioWav).toBe(sampleWav);
      expect(first.cacheKey).toBe(getGreetingCacheKey("coronary-vein", "teen"));
      expect(ttsFetcher).toHaveBeenCalledTimes(1);

      const second = await cache.resolve({
        partKey: "coronary-vein",
        partName: "Coronary vein",
        audience: "teen",
        fixtureMode: false,
        ttsFetcher,
      });
      expect(second.fromCache).toBe(true);
      expect(second.audioWav).toBe(sampleWav);
      expect(ttsFetcher).toHaveBeenCalledTimes(1);

      const kidRes = await cache.resolve({
        partKey: "coronary-vein",
        partName: "Coronary vein",
        audience: "kid",
        fixtureMode: false,
        ttsFetcher,
      });
      expect(kidRes.fromCache).toBe(false);
      expect(ttsFetcher).toHaveBeenCalledTimes(2);

      const [c1, c2] = await Promise.all([
        cache.resolve({
          partKey: "aorta",
          partName: "Aorta",
          audience: "adult",
          fixtureMode: false,
          ttsFetcher,
        }),
        cache.resolve({
          partKey: "aorta",
          partName: "Aorta",
          audience: "adult",
          fixtureMode: false,
          ttsFetcher,
        }),
      ]);
      expect(ttsFetcher).toHaveBeenCalledTimes(3);
      expect(c1.audioWav).toBe(sampleWav);
      expect(c2.audioWav).toBe(sampleWav);

      const busyFetcher = vi
        .fn()
        .mockRejectedValueOnce(new Error("Gradium TTS busy (429)"))
        .mockResolvedValueOnce(sampleWav);

      const fallback = await cache.resolve({
        partKey: "septum",
        partName: "Septum",
        audience: "teen",
        fixtureMode: false,
        ttsFetcher: busyFetcher,
      });
      expect(fallback.textOnlyFallback).toBe(true);
      expect(fallback.audioWav).toBeNull();

      const retried = await cache.resolve({
        partKey: "septum",
        partName: "Septum",
        audience: "teen",
        fixtureMode: false,
        ttsFetcher: busyFetcher,
      });
      expect(retried.textOnlyFallback).toBe(false);
      expect(retried.audioWav).toBe(sampleWav);
    });
  });

  describe("2. Dive in vs ✨ Create dive-in choice (`dive-choice.ts`)", () => {
    it("chooses Dive in when scene.dive_into matches, part.has_explainer is true, or explainer.ready arrived; otherwise ✨ Create dive-in", () => {
      const scene2 = { dive_into: "myocardium" };

      const doorChoice = resolvePartDiveAction({
        partKey: "myocardium",
        scene: scene2,
        scenePart: { part_key: "myocardium", has_explainer: false },
      });
      expect(doorChoice?.mode).toBe("dive_in");
      expect(doorChoice?.hasPreparedDive).toBe(true);
      expect(doorChoice?.isSceneDiveDoor).toBe(true);
      expect(doorChoice?.label).toMatch(/^Dive in/);

      const nonDoorChoice = resolvePartDiveAction({
        partKey: "coronary-vein",
        scene: scene2,
        scenePart: { part_key: "coronary-vein", has_explainer: false },
      });
      expect(nonDoorChoice?.mode).toBe("create_dive_in");
      expect(nonDoorChoice?.hasPreparedDive).toBe(false);
      expect(nonDoorChoice?.label).toBe("✨ Create dive-in");

      const storedExplainerChoice = resolvePartDiveAction({
        partKey: "coronary-vein",
        scene: scene2,
        scenePart: { part_key: "coronary-vein", has_explainer: true },
      });
      expect(storedExplainerChoice?.mode).toBe("dive_in");

      const readySetChoice = resolvePartDiveAction({
        partKey: "coronary-vein",
        scene: scene2,
        scenePart: { part_key: "coronary-vein", has_explainer: false },
        readyExplainerParts: new Set(["coronary-vein"]),
      });
      expect(readySetChoice?.mode).toBe("dive_in");
    });
  });

  describe("3. Stage card placement + SVG Area → bbox conversion (`area-select.ts`) & player-store `selectArea`", () => {
    it("stores and emits `selectArea({ sceneId, bbox })` in `player-store` and resets cleanly", () => {
      const store = createPlayerStore();
      const events: Array<unknown> = [];
      store.getState().events.on("selectArea", (payload) => events.push(payload));

      expect(store.getState().selectedArea).toBeNull();

      const sampleArea = {
        sceneId: "scene-2",
        bbox: { x: 120, y: 65, width: 180, height: 95 },
      };
      store.getState().selectArea(sampleArea);
      expect(store.getState().selectedArea).toEqual(sampleArea);
      expect(events).toEqual([{ area: sampleArea }]);

      store.getState().reset("heart");
      expect(store.getState().selectedArea).toBeNull();
    });

    it("converts screen drag rectangles into SVG coordinates via `getScreenCTM()` and positions InfoCard next to stage parts", () => {
      const wrapper = document.createElement("div");
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("data-stage-svg", "true");
      svg.setAttribute("viewBox", "0 0 640 360");
      const gLeft = document.createElementNS("http://www.w3.org/2000/svg", "g");
      gLeft.setAttribute("data-label", "coronary-vein");
      const dotLeft = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      dotLeft.setAttribute("cx", "100");
      dotLeft.setAttribute("cy", "120");
      gLeft.appendChild(dotLeft);
      svg.appendChild(gLeft);
      wrapper.appendChild(svg);
      document.body.appendChild(wrapper);

      // Screen = 2 * SVG + (100, 50)
      Object.defineProperty(svg, "getScreenCTM", {
        value: () => ({ a: 2, b: 0, c: 0, d: 2, e: 100, f: 50 }),
        configurable: true,
      });

      expect(findStageSvg(document)).toBe(svg);
      expect(clientPointToSvgPoint(svg, 200, 110)).toEqual({ x: 50, y: 30 });

      const forward = screenRectToSvgBBox(
        svg,
        { clientX: 200, clientY: 110 },
        { clientX: 440, clientY: 290 }
      );
      expect(forward).toEqual({ x: 50, y: 30, width: 120, height: 90 });

      const reversed = screenRectToSvgBBox(
        svg,
        { clientX: 440, clientY: 290 },
        { clientX: 200, clientY: 110 }
      );
      expect(reversed).toEqual({ x: 50, y: 30, width: 120, height: 90 });

      expect(
        screenRectToSvgBBox(
          svg,
          { clientX: 200, clientY: 110 },
          { clientX: 203, clientY: 112 }
        )
      ).toBeNull();

      // Anchor SVG (100, 120) -> client (300, 290). Relative to container (100, 50, 1280x720) -> (200, 240).
      const containerRect = {
        left: 100,
        top: 50,
        right: 1380,
        bottom: 770,
        width: 1280,
        height: 720,
      } as DOMRect;
      const cardPos = computeStageCardPosition({
        svg,
        containerRect,
        partKey: "coronary-vein",
        cardWidth: 310,
        cardHeight: 250,
      });
      // Placed 18px to the right of anchor x=200 => 218
      expect(cardPos.left).toBe(218);
      expect(cardPos.top).toBe(212);

      wrapper.remove();
    });
  });

  describe("4. End-to-end Stage-Overlay Flows in `VoiceLayer`", () => {
    it("Fixture part click: positions card next to part on stage, plays greeting (or text when muted), auto-opens description, shows pulsing 'I'm listening' badge, and runs ✨ Create dive-in -> offer -> resume -> explainer.ready toast", async () => {
      useSessionStore.getState().setAudioUnlocked(true);
      useSessionStore.getState().setMicPermission("granted");
      useSessionStore.getState().setMicMuted(false);

      render(
        <div>
          <div data-testid="player-stage">
            <svg data-stage-svg="true" viewBox="0 0 640 360">
              <g data-label="myocardium">
                <circle cx="380" cy="180" r="4" />
                <text>Myocardium</text>
              </g>
              <g data-label="coronary-vein">
                <circle cx="140" cy="160" r="4" />
                <text>Coronary vein</text>
              </g>
            </svg>
          </div>
          <VoiceLayer lessonId="heart" fixtureExplainerDelayMs={30} />
        </div>
      );

      // Scene 2 (`Layers of the heart wall`, `dive_into: "myocardium"`), unmute sound
      act(() => {
        usePlayerStore.getState().setProgress({ sceneIndex: 2, currentTime: 18 });
        usePlayerStore.getState().play();
        if (usePlayerStore.getState().muted) {
          usePlayerStore.getState().toggleMute();
        }
      });

      await waitFor(() => {
        fireEvent.click(
          document.querySelector('svg [data-label="coronary-vein"]')!
        );
      });

      // 1. Greeting text + greeting audio playback
      const greetingEl = await screen.findByTestId("part-greeting");
      expect(greetingEl).toHaveTextContent(
        "Hmm, curious about the coronary vein? Ask me anything about it."
      );
      await waitFor(() => {
        expect(createdAudios.length).toBeGreaterThanOrEqual(1);
        expect(createdAudios[0].playCalls).toBe(1);
      });

      // Greeting audio ends -> transitions to pulsing `"🎙 I'm listening"` hands-free state
      act(() => {
        createdAudios[0].onended?.();
      });

      await waitFor(() => {
        expect(usePlayerStore.getState().status).toBe("answering");
        const badge = screen.getByTestId("mic-state-badge");
        expect(badge).toHaveAttribute("data-mic-state", "listening");
        expect(badge).toHaveTextContent(/I'm listening/i);
      });

      // 2. Description is ALREADY open without clicking `Aa Read`
      await waitFor(() => {
        expect(screen.getByTestId("info-deeper-text")).toHaveTextContent(
          /Carries waste and deoxygenated blood away from the heart muscle/i
        );
      });

      // 3. `coronary-vein` shows `✨ Create dive-in`; `myocardium` shows `Dive in ↓`
      expect(screen.getByTestId("info-create-dive-btn")).toHaveTextContent(
        "✨ Create dive-in"
      );

      fireEvent.click(document.querySelector('svg [data-label="myocardium"]')!);
      expect(await screen.findByTestId("info-dive-btn")).toHaveTextContent(
        /Dive in/i
      );

      // Switch back to `coronary-vein` and click `✨ Create dive-in`
      fireEvent.click(
        document.querySelector('svg [data-label="coronary-vein"]')!
      );
      fireEvent.click(await screen.findByTestId("info-create-dive-btn"));

      // 4. Offer banner + `rendering…` chip appear immediately; lesson waits for spoken offer audio to end before resuming (`playing`)
      await waitFor(() => {
        expect(screen.getByTestId("render-offer-banner")).toHaveTextContent(
          "Great pick! I'm drawing a dive into the coronary vein. Let's keep watching meanwhile."
        );
        expect(screen.getByTestId("rendering-chip")).toHaveTextContent(
          /rendering…/i
        );
      });
      expect(usePlayerStore.getState().status).not.toBe("playing");

      act(() => {
        createdAudios[createdAudios.length - 1]?.onended?.();
      });
      await waitFor(() => {
        expect(usePlayerStore.getState().status).toBe("playing");
      });

      const toast = await screen.findByTestId("bonus-ready-toast");
      expect(toast).toHaveTextContent(
        /Your bonus level is ready: it plays after this scene/i
      );
      expect(screen.queryByTestId("rendering-chip")).not.toBeInTheDocument();
    });

    it("Supports mouse drag, touch drag, Esc cancel, muted typing field inside card, and ✨ Create dive-in for this area -> POST /v1/lessons/{id}/explainer", async () => {
      vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
      resetFlagsCache();
      useSessionStore.getState().setAudioUnlocked(false);
      useSessionStore.getState().setMicPermission("denied");
      useSessionStore.getState().setMicMuted(true);

      const explainerRequests: Array<unknown> = [];

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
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
              scenes: [
                {
                  idx: 2,
                  title: "Heart wall",
                  f13_request: "heart wall",
                  dive_into: "myocardium",
                  parts: [],
                },
              ],
              segments: [],
              parts: [],
              checkpoints: [],
              sources: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.endsWith("/v1/lessons/heart/explainer")) {
          explainerRequests.push(JSON.parse(String(init?.body ?? "{}")));
          return new Response(
            JSON.stringify({
              job_id: "job-area-42",
              lesson_id: "heart",
              status: "queued",
            }),
            { status: 202, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.endsWith("/v1/tts")) {
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { "Content-Type": "audio/wav" },
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      });

      render(
        <div>
          <div data-testid="player-stage">
            <svg data-stage-svg="true" viewBox="0 0 640 360">
              <rect x="0" y="0" width="640" height="360" />
            </svg>
          </div>
          <VoiceLayer lessonId="heart" />
        </div>
      );

      const stageSvg = document.querySelector(
        "svg[data-stage-svg]"
      ) as SVGSVGElement;
      Object.defineProperty(stageSvg, "getScreenCTM", {
        value: () => ({ a: 1, b: 0, c: 0, d: 1, e: 20, f: 10 }),
        configurable: true,
      });

      await waitFor(() => {
        expect(globalThis.fetch).toHaveBeenCalledWith(
          "https://api.wonderdive.test/v1/lessons/heart",
          expect.anything()
        );
      });

      act(() => {
        usePlayerStore.getState().setProgress({ sceneIndex: 2, currentTime: 16 });
        usePlayerStore.getState().play();
      });

      // 1. Start mouse drag, press Escape mid-drag -> cancels without selecting area
      fireEvent.mouseDown(stageSvg, { button: 0, clientX: 60, clientY: 50 });
      fireEvent.mouseMove(window, { clientX: 180, clientY: 160 });
      expect(screen.getByTestId("area-selection-box")).toBeInTheDocument();

      fireEvent.keyDown(window, { key: "Escape" });
      fireEvent.mouseUp(window, { clientX: 180, clientY: 160 });
      expect(usePlayerStore.getState().selectedArea).toBeNull();

      // 2. Touch drag across stage -> commits `selectArea({ sceneId, bbox })`
      fireEvent.touchStart(stageSvg, {
        touches: [{ clientX: 120, clientY: 90 }],
      });
      fireEvent.touchMove(window, {
        touches: [{ clientX: 260, clientY: 210 }],
      });
      fireEvent.touchEnd(window, {
        changedTouches: [{ clientX: 260, clientY: 210 }],
      });

      expect(usePlayerStore.getState().selectedArea).toEqual({
        sceneId: "scene-2",
        bbox: { x: 100, y: 80, width: 140, height: 120 },
      });

      // Escape clears committed `selectedArea`
      fireEvent.keyDown(window, { key: "Escape" });
      expect(usePlayerStore.getState().selectedArea).toBeNull();

      // 3. Mouse drag across stage -> commits area -> muted typing field + `✨ Create dive-in for this area`
      fireEvent.mouseDown(stageSvg, { button: 0, clientX: 70, clientY: 40 });
      fireEvent.mouseMove(window, { clientX: 230, clientY: 150 });
      fireEvent.mouseUp(window, { clientX: 230, clientY: 150 });

      expect(usePlayerStore.getState().selectedArea).toEqual({
        sceneId: "scene-2",
        bbox: { x: 50, y: 30, width: 160, height: 110 },
      });

      // Denied/muted mic -> typing field is shown inside the card
      expect(screen.getByTestId("card-question-form")).toBeInTheDocument();

      const createAreaBtn = await screen.findByTestId("create-area-dive-btn");
      expect(createAreaBtn).toHaveTextContent("✨ Create dive-in for this area");
      fireEvent.click(createAreaBtn);

      await waitFor(() => {
        expect(explainerRequests).toEqual([
          {
            area: {
              scene_id: "scene-2",
              bbox: { x: 50, y: 30, width: 160, height: 110 },
            },
          },
        ]);
        expect(usePlayerStore.getState().status).toBe("playing");
        expect(screen.getByTestId("rendering-chip")).toHaveTextContent(
          /rendering…/i
        );
      });
    });
  });
});
