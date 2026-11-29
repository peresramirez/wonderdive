import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import lessonHeartJson from "@/fixtures/lesson-heart.json";
import {
  ATTENTION_CUE_DURATION_S,
  ATTENTION_CUE_GAIN,
  playAttentionCue,
  resetAttentionCueState,
} from "@/components/hud/sfx";
import {
  resetActiveDiveBadges,
  syncActiveDiveBadges,
} from "@/components/player/badges";
import {
  clearPendingConfirmCard,
  ConfirmCard,
  setVoicePillActive,
} from "@/components/shell/ConfirmCard";
import { ControlsPanel } from "@/components/shell/ControlsPanel";
import { computeStageCardPosition } from "@/components/voice/area-select";
import {
  NotificationBellDock,
  resetLessonNotifications,
} from "@/components/voice/BonusNotifications";
import {
  resetSharedVoiceAudio,
} from "@/components/voice/shared-audio";
import {
  isAdkFallbackActive,
  resetVoiceAgentSession,
} from "@/components/voice/voice-control";
import { VoiceLayer } from "@/components/voice/VoiceLayer";
import { resetFlagsCache } from "@/lib/flags";
import { usePlayerStore } from "@/lib/player-store";
import { useSessionStore } from "@/lib/session-store";
import type { LessonResponse, RealtimeEvent } from "@/lib/types";

const HEART_LESSON = lessonHeartJson as unknown as LessonResponse;

interface FakeAudioInstance {
  src: string;
  paused: boolean;
  muted: boolean;
  currentTime: number;
  playCalls: number;
  pauseCalls: number;
  playedUrls: string[];
  onended: (() => void) | null;
  onerror: (() => void) | null;
  play: () => Promise<void>;
  pause: () => void;
}

let createdAudios: FakeAudioInstance[] = [];

function installFakeAudio() {
  createdAudios = [];
  class FakeAudio implements FakeAudioInstance {
    src = "";
    paused = true;
    muted = false;
    currentTime = 0;
    playCalls = 0;
    pauseCalls = 0;
    playedUrls: string[] = [];
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor(src = "") {
      this.src = src;
      createdAudios.push(this);
    }

    async play(): Promise<void> {
      this.paused = false;
      this.playCalls += 1;
      this.playedUrls.push(this.src);
    }

    pause(): void {
      this.paused = true;
      this.pauseCalls += 1;
    }
  }

  vi.stubGlobal("Audio", FakeAudio);
}

function emitFixtureRealtimeEvent(event: RealtimeEvent) {
  const ch = new BroadcastChannel("wonderdive:fixture-events");
  ch.postMessage(event);
  ch.close();
}

describe("Issue #95 · Notification bell dock, cursor/badge part popup, softer cue, ADK agent, and Field Guide overlays", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "");
    resetFlagsCache();
    resetActiveDiveBadges();
    resetLessonNotifications();
    resetVoiceAgentSession();
    resetSharedVoiceAudio();
    resetAttentionCueState();
    clearPendingConfirmCard();
    setVoicePillActive(false);
    usePlayerStore.getState().reset("heart");
    useSessionStore.getState().resetSession();
    installFakeAudio();
  });

  afterEach(() => {
    clearPendingConfirmCard();
    setVoicePillActive(false);
    resetActiveDiveBadges();
    resetLessonNotifications();
    resetVoiceAgentSession();
    resetSharedVoiceAudio();
    resetAttentionCueState();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe("1. Notification bell dock next to the stage (~1.5 s preview -> bell + red count badge)", () => {
    it("shows bonus-ready preview for ~1.5 s, collapses by 2 s with red count badge, expands on click, supports Watch now, and closes on Esc / outside click", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });

      act(() => {
        useSessionStore.getState().setAudioUnlocked(true);
        usePlayerStore.getState().play();
      });

      render(
        <div>
          <div data-testid="stage-wrapper">
            <div data-testid="player-stage" />
          </div>
          <NotificationBellDock />
          <VoiceLayer lessonId="heart" />
        </div>
      );

      const bellBtn = screen.getByTestId("notification-bell-button");
      expect(bellBtn).toHaveAttribute("data-count", "0");
      expect(
        screen.queryByTestId("notification-bell-badge")
      ).not.toBeInTheDocument();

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
            after_segment_id: "seg-2",
            at_end: false,
            reason: "After heart wall",
          },
          sources: [
            {
              title: "Red Blood Cells — NCBI",
              url: "https://www.ncbi.nlm.nih.gov/books/NBK2263/",
            },
          ],
        });
      });

      // Immediately: bell pulses once + red badge count = 1 + ~1.5 s preview card shown
      await waitFor(() => {
        expect(bellBtn).toHaveAttribute("data-pulsing", "true");
      });
      expect(screen.getByTestId("notification-bell-badge")).toHaveTextContent("1");
      expect(screen.getByTestId("notification-preview")).toBeInTheDocument();
      expect(screen.getByTestId("bonus-ready-toast")).toHaveTextContent(
        /Inside a Red Blood Cell/i
      );

      // Pulse settles after ~650 ms while preview is still briefly visible (< 1.5 s)
      act(() => {
        vi.advanceTimersByTime(800);
      });
      expect(bellBtn).toHaveAttribute("data-pulsing", "false");
      expect(screen.getByTestId("bonus-ready-toast")).toBeInTheDocument();

      // 2.0 s later (total 2000 ms): preview has collapsed into the bell; stage has zero toasts!
      act(() => {
        vi.advanceTimersByTime(1200);
      });
      expect(screen.queryByTestId("notification-preview")).not.toBeInTheDocument();
      expect(screen.queryByTestId("bonus-ready-toast")).not.toBeInTheDocument();
      expect(screen.getByTestId("notification-bell-badge")).toHaveTextContent("1");

      // Click bell -> notification list expands with Watch now, Learn more link, and dismiss
      fireEvent.click(bellBtn);
      expect(screen.getByTestId("notification-bell-panel")).toBeInTheDocument();
      expect(screen.getByTestId("bonus-ready-toast")).toBeInTheDocument();
      expect(
        screen.getByRole("link", { name: /Learn more: Red Blood Cells/i })
      ).toHaveAttribute("href", "https://www.ncbi.nlm.nih.gov/books/NBK2263/");

      // Escape collapses the notification list
      fireEvent.keyDown(window, { key: "Escape" });
      expect(
        screen.queryByTestId("notification-bell-panel")
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("notification-bell-badge")).toHaveTextContent("1");

      // Expand again, click outside -> collapses
      fireEvent.click(bellBtn);
      expect(screen.getByTestId("notification-bell-panel")).toBeInTheDocument();
      fireEvent.mouseDown(screen.getByTestId("player-stage"));
      expect(
        screen.queryByTestId("notification-bell-panel")
      ).not.toBeInTheDocument();

      // Expand again, click Watch now -> starts bonus branch and removes notification
      fireEvent.click(bellBtn);
      fireEvent.click(screen.getByTestId("bonus-watch-now-btn"));
      expect(usePlayerStore.getState().status).toBe("branch");
      expect(usePlayerStore.getState().activeBranchPart).toBe("red-blood-cell");
      expect(
        screen.queryByTestId("notification-bell-badge")
      ).not.toBeInTheDocument();
    });
  });

  describe("2. Part popup at cursor (4 stage corners, never under cursor) + badge anchor on keyboard/voice", () => {
    it("flips to stay 100% inside the stage and never under the cursor at all 4 stage corners", () => {
      const containerRect = {
        left: 100,
        top: 80,
        right: 1100,
        bottom: 642,
        width: 1000,
        height: 562,
      } as DOMRect;
      const cardWidth = 316;
      const cardHeight = 232;

      const corners = [
        { name: "top-left", clientX: 118, clientY: 98 },
        { name: "top-right", clientX: 1082, clientY: 98 },
        { name: "bottom-left", clientX: 118, clientY: 624 },
        { name: "bottom-right", clientX: 1082, clientY: 624 },
      ];

      for (const corner of corners) {
        const pos = computeStageCardPosition({
          svg: null,
          containerRect,
          partKey: "left-ventricle",
          clickPoint: { clientX: corner.clientX, clientY: corner.clientY },
          cardWidth,
          cardHeight,
        });

        // 100% inside the stage with 12px margin
        expect(pos.left, `${corner.name} left`).toBeGreaterThanOrEqual(12);
        expect(pos.top, `${corner.name} top`).toBeGreaterThanOrEqual(12);
        expect(
          pos.left + cardWidth,
          `${corner.name} right`
        ).toBeLessThanOrEqual(containerRect.width - 12);
        expect(
          pos.top + cardHeight,
          `${corner.name} bottom`
        ).toBeLessThanOrEqual(containerRect.height - 12);

        // Never under the cursor!
        const cursorStageX = corner.clientX - containerRect.left;
        const cursorStageY = corner.clientY - containerRect.top;
        const underCursor =
          cursorStageX >= pos.left &&
          cursorStageX <= pos.left + cardWidth &&
          cursorStageY >= pos.top &&
          cursorStageY <= pos.top + cardHeight;
        expect(underCursor, `${corner.name} under cursor`).toBe(false);

        // Short horizontal move (~18 px) to enter card
        const horizGap =
          cursorStageX < pos.left
            ? pos.left - cursorStageX
            : cursorStageX - (pos.left + cardWidth);
        expect(horizGap, `${corner.name} gap`).toBeLessThanOrEqual(24);
      }
    });

    it("anchors to click point when clicking a D1/D2 badge, and anchors to the part's badge on keyboard/voice selection", async () => {
      act(() => {
        useSessionStore.getState().setAudioUnlocked(true);
        useSessionStore.getState().setMicPermission("denied");
        usePlayerStore.getState().setProgress({ sceneIndex: 1, segmentIndex: 1, currentTime: 9 });
        usePlayerStore.getState().play();
      });

      syncActiveDiveBadges(1, [
        {
          label: "D1",
          index: 1,
          partKey: "tricuspid-valve",
          name: "Tricuspid valve",
          hasDive: false,
          isSceneDiveDoor: false,
        },
        {
          label: "D2",
          index: 2,
          partKey: "left-ventricle",
          name: "Left ventricle",
          hasDive: true,
          isSceneDiveDoor: true,
        },
      ]);

      render(
        <div>
          <div data-testid="player-stage">
            <svg data-stage-svg="true" viewBox="0 0 640 360">
              <g data-label="left-ventricle">
                <circle cx="520" cy="280" r="4" />
              </g>
            </svg>
            <div data-testid="dive-badges-layer">
              <button
                type="button"
                data-testid="dive-badge-D2"
                data-badge-label="D2"
                data-part-key="left-ventricle"
                style={{ left: "120px", top: "90px", width: "30px", height: "22px" }}
              >
                D2
              </button>
            </div>
          </div>
          <VoiceLayer lessonId="heart" />
        </div>
      );

      const stageEl = screen.getByTestId("player-stage");
      vi.spyOn(stageEl, "getBoundingClientRect").mockReturnValue({
        x: 50,
        y: 40,
        left: 50,
        top: 40,
        right: 1050,
        bottom: 600,
        width: 1000,
        height: 560,
        toJSON: () => ({}),
      });

      // 1. Pointer click on D2 badge at client (880, 140) -> stage (830, 100) -> flips left of cursor!
      const badgeBtn = screen.getByTestId("dive-badge-D2");
      fireEvent.click(badgeBtn, { detail: 1, clientX: 880, clientY: 140 });

      const card = await screen.findByTestId("info-card");
      expect(card).toHaveTextContent("D2");
      expect(card).toHaveTextContent(/Left ventricle/i);
      const clickCardLeft = Number.parseFloat(card.style.left);
      // Flipped left of stage x=830 (830 - 316 - 18 = 496)
      expect(clickCardLeft).toBeCloseTo(496, 0);

      // 2. Keyboard activation (`detail: 0`, `clientX: 0, clientY: 0`) -> anchors to D2 badge at left=120, width=30 -> 120 + 30 + 14 = 164!
      fireEvent.click(badgeBtn, { detail: 0, clientX: 0, clientY: 0 });
      await waitFor(() => {
        const kbLeft = Number.parseFloat(
          screen.getByTestId("info-card").style.left
        );
        expect(kbLeft).toBeCloseTo(164, 0);
      });
    });
  });

  describe("3. Softer WebAudio attention cue (`sfx.ts`)", () => {
    it("plays a quiet 40–80 ms downward tick once per eventKey (never repeating on re-render) and respects Sound off", () => {
      const scheduledOscs: Array<{
        startFreq: number;
        endFreq: number;
        peakGain: number;
        duration: number;
      }> = [];

      class MockAudioContext {
        state = "running";
        currentTime = 10;
        destination = {};
        resume = vi.fn().mockResolvedValue(undefined);
        createOscillator() {
          const record = { startFreq: 0, endFreq: 0, peakGain: 0, duration: 0 };
          scheduledOscs.push(record);
          return {
            type: "sine",
            frequency: {
              setValueAtTime: (f: number) => {
                record.startFreq = f;
              },
              exponentialRampToValueAtTime: (f: number, stopAt: number) => {
                record.endFreq = f;
                record.duration = stopAt - 10;
              },
            },
            connect: vi.fn(),
            start: vi.fn(),
            stop: vi.fn(),
          };
        }
        createGain() {
          const current = scheduledOscs[scheduledOscs.length - 1];
          return {
            gain: {
              setValueAtTime: vi.fn(),
              exponentialRampToValueAtTime: (val: number) => {
                if (current && val > current.peakGain) {
                  current.peakGain = val;
                }
              },
            },
            connect: vi.fn(),
          };
        }
      }

      vi.stubGlobal("AudioContext", MockAudioContext);

      // Sound off (`muted = true` by default) -> plays nothing
      expect(usePlayerStore.getState().muted).toBe(true);
      expect(playAttentionCue("listen-1")).toBe(false);
      expect(scheduledOscs).toHaveLength(0);

      // Unmute sound -> plays once for "listen-1"
      usePlayerStore.getState().toggleMute();
      expect(playAttentionCue("listen-1")).toBe(true);
      expect(scheduledOscs).toHaveLength(1);
      expect(scheduledOscs[0].duration).toBeGreaterThanOrEqual(0.04);
      expect(scheduledOscs[0].duration).toBeLessThanOrEqual(0.08);
      expect(scheduledOscs[0].duration).toBeCloseTo(ATTENTION_CUE_DURATION_S, 3);
      expect(scheduledOscs[0].peakGain).toBeLessThanOrEqual(0.025);
      expect(scheduledOscs[0].peakGain).toBeCloseTo(ATTENTION_CUE_GAIN, 4);
      // Downward envelope -> no bell ring
      expect(scheduledOscs[0].endFreq).toBeLessThan(scheduledOscs[0].startFreq);

      // Repeated calls with same eventKey (e.g. React re-renders) -> NEVER repeats!
      expect(playAttentionCue("listen-1")).toBe(false);
      expect(playAttentionCue("listen-1")).toBe(false);
      expect(scheduledOscs).toHaveLength(1);

      // Distinct new eventKey -> plays once
      expect(playAttentionCue("listen-2")).toBe(true);
      expect(scheduledOscs).toHaveLength(2);
    });
  });

  describe("4. ADK Agent (`POST /v1/lessons/{id}/agent`), confirmation roundtrip, `/ask` session fallback, and shared audio", () => {
    it("calls /agent with badges, opens ConfirmCard on confirmation_required, resumes on the same session, and plays audio_url through the single shared audio element", async () => {
      vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
      resetFlagsCache();

      act(() => {
        useSessionStore.getState().setAudioUnlocked(true);
        useSessionStore.getState().setMicPermission("denied");
        usePlayerStore.getState().toggleMute(); // Sound ON
        usePlayerStore.getState().setProgress({
          sceneIndex: 1,
          segmentIndex: 1,
          currentTime: 9.5,
        });
        usePlayerStore.getState().play();
      });

      syncActiveDiveBadges(1, [
        {
          label: "D1",
          index: 1,
          partKey: "right-atrium",
          name: "Right atrium",
          hasDive: false,
          isSceneDiveDoor: false,
        },
        {
          label: "D4",
          index: 4,
          partKey: "tricuspid-valve",
          name: "Tricuspid valve",
          hasDive: false,
          isSceneDiveDoor: false,
        },
      ]);

      const agentCalls: Array<{
        body: Record<string, unknown>;
        sessionHeader: string | null;
      }> = [];

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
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
          return new Response(JSON.stringify(HEART_LESSON), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/v1/lessons/heart/agent")) {
          const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          const headersObj = (init?.headers ?? {}) as Record<string, string>;
          agentCalls.push({
            body: parsedBody,
            sessionHeader: headersObj["X-Session-Id"] ?? null,
          });

          if (!parsedBody.confirmation) {
            return new Response(
              JSON.stringify({
                kind: "confirmation_required",
                text: "Sure! Should I create a dive-in for D4 · Tricuspid valve?",
                audio_url: "/v1/agent/audio/confirm-d4.wav",
                part_key: "tricuspid-valve",
                target_label: "D4",
                offer_explainer: true,
                eta_s: 20,
                sources: [],
                session_id: "wd-anon-heart-session-1",
                confirmation_required: {
                  call_id: "adk-call-99",
                  tool_name: "create_dive_in",
                  hint: "Create dive-in for D4?",
                  title: "Dive into D4 · Tricuspid valve?",
                  subtitle: "Draws a custom bonus level while you watch",
                  badge: "D4",
                  part_key: "tricuspid-valve",
                  part_name: "Tricuspid valve",
                  variant: "create",
                  eta_s: 20,
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }

          return new Response(
            JSON.stringify({
              kind: "render_offer",
              text: "Great pick! Drawing that dive-in while we keep watching.",
              audio_url: "/v1/agent/audio/render-d4.wav",
              part_key: "tricuspid-valve",
              job_id: "job-adk-d4",
              eta_s: 18,
              offer_explainer: false,
              sources: [],
              session_id: "wd-anon-heart-session-1",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      render(
        <div data-testid="lesson-shell">
          <ControlsPanel
            scenes={HEART_LESSON.scenes}
            allParts={HEART_LESSON.parts}
            mobileSheetOpen={false}
            onMobileSheetOpenChange={vi.fn()}
          />
          <NotificationBellDock />
          <VoiceLayer lessonId="heart" />
        </div>
      );

      // 1. Open Talk to AI -> submit "Create a dive-in for D4"
      fireEvent.click(screen.getByTestId("controls-talk-to-ai"));
      const cmdInput = await screen.findByTestId("voice-command-input");
      fireEvent.change(cmdInput, {
        target: { value: "Create a dive-in for D4" },
      });
      fireEvent.submit(screen.getByTestId("voice-command-form"));

      // Turn 1 hits /agent with scene badges map -> opens ConfirmCard (Start dive / Not now)
      await waitFor(() => {
        expect(screen.getByTestId("confirm-card")).toHaveTextContent(
          /Dive into D4 · Tricuspid valve\?/i
        );
      });
      expect(screen.getByTestId("confirm-card-accept")).toHaveTextContent(
        /Start dive/i
      );
      expect(screen.getByTestId("confirm-card-cancel")).toHaveTextContent(
        /Not now/i
      );
      expect(agentCalls).toHaveLength(1);
      expect(agentCalls[0].body).toMatchObject({
        question: "Create a dive-in for D4",
        scene_idx: 1,
        badges: { D1: "right-atrium", D4: "tricuspid-valve" },
      });

      // Click Start dive -> sends confirmation back on the same session ("wd-anon-heart-session-1")
      fireEvent.click(screen.getByTestId("confirm-card-accept"));

      await waitFor(() => {
        expect(agentCalls).toHaveLength(2);
        expect(screen.getByTestId("rendering-chip")).toHaveTextContent(
          /rendering…/i
        );
        expect(createdAudios[0]?.playedUrls).toHaveLength(2);
      });
      // Stays paused while the spoken render-d4.wav offer line plays, then resumes on `onended`
      expect(usePlayerStore.getState().status).toBe("paused");

      act(() => {
        createdAudios[0].onended?.();
      });
      await waitFor(() => {
        expect(usePlayerStore.getState().status).toBe("playing");
      });

      expect(agentCalls[1].sessionHeader).toBe("wd-anon-heart-session-1");
      expect(agentCalls[1].body).toMatchObject({
        scene_idx: 1,
        confirmation: {
          call_id: "adk-call-99",
          confirmed: true,
        },
      });

      // Both Turn 1 and Turn 2 audio_url clips played through the SINGLE shared Audio element!
      expect(createdAudios).toHaveLength(1);
      expect(createdAudios[0].playedUrls).toEqual([
        "https://api.wonderdive.test/v1/agent/audio/confirm-d4.wav",
        "https://api.wonderdive.test/v1/agent/audio/render-d4.wav",
      ]);
    });

    it("falls back to /ask for the rest of the session on 403 adk_agent_disabled, 404, or 5xx", async () => {
      vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
      resetFlagsCache();

      act(() => {
        useSessionStore.getState().setAudioUnlocked(true);
        useSessionStore.getState().setMicPermission("denied");
        usePlayerStore.getState().pause("voice");
      });

      const hitPaths: string[] = [];

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        const pathname = new URL(url).pathname;
        hitPaths.push(pathname);

        if (pathname === "/v1/health") {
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
        if (pathname === "/v1/lessons/heart") {
          return new Response(JSON.stringify(HEART_LESSON), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (pathname === "/v1/lessons/heart/agent") {
          return new Response(
            JSON.stringify({ error: { code: "agent_error", message: "boom" } }),
            { status: 502, headers: { "Content-Type": "application/json" } }
          );
        }
        if (pathname === "/v1/lessons/heart/ask") {
          return new Response(
            JSON.stringify({
              kind: "answer",
              part_key: "aorta",
              text: "The aorta carries oxygenated blood from the left ventricle.",
              offer_explainer: false,
              sources: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        throw new Error(`Unexpected path: ${pathname}`);
      });

      render(<VoiceLayer lessonId="heart" />);

      // Turn 1: tries /agent (502) -> falls back to /ask and remembers session fallback
      const input = await screen.findByTestId("voice-command-input");
      fireEvent.change(input, { target: { value: "What is the aorta?" } });
      fireEvent.submit(screen.getByTestId("voice-command-form"));

      expect(await screen.findByTestId("info-card")).toHaveTextContent(
        /carries oxygenated blood/i
      );
      expect(isAdkFallbackActive("heart")).toBe(true);
      expect(hitPaths.filter((p) => p === "/v1/lessons/heart/agent")).toHaveLength(1);
      expect(hitPaths.filter((p) => p === "/v1/lessons/heart/ask")).toHaveLength(1);

      // Turn 2 in the same session: skips /agent completely and calls /ask directly!
      const cardForm = screen.getByTestId("card-question-form");
      const cardInput = cardForm.querySelector("input")!;
      fireEvent.change(cardInput, { target: { value: "Tell me more" } });
      fireEvent.submit(cardForm);

      await waitFor(() => {
        expect(hitPaths.filter((p) => p === "/v1/lessons/heart/ask")).toHaveLength(2);
      });
      expect(hitPaths.filter((p) => p === "/v1/lessons/heart/agent")).toHaveLength(1);
    });
  });

  describe("5. Field Guide brand styling on voice overlays", () => {
    it("styles ConfirmCard and NotificationBellDock with Field Guide sheet, forest, and ochre tokens", () => {
      render(
        <div>
          <ConfirmCard
            action={{
              badge: "D2",
              title: "Dive into D2 · Left ventricle?",
              subtitle: "Prepared dive-in ready",
              onConfirm: vi.fn(),
              onCancel: vi.fn(),
            }}
          />
          <NotificationBellDock />
        </div>
      );

      const confirmEl = screen.getByTestId("confirm-card");
      expect(confirmEl.className).toContain("bg-fg-sheet");
      expect(confirmEl.className).not.toContain("bg-hud-gold");

      const acceptBtn = screen.getByTestId("confirm-card-accept");
      expect(acceptBtn.className).toContain("bg-fg-forest");

      const bellBtn = screen.getByTestId("notification-bell-button");
      expect(bellBtn.className).toContain("rounded-full");
      expect(bellBtn.className).toContain("bg-fg-sheet");
    });
  });
});
