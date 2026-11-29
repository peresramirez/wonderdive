import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasRunnableSegmentAnimation } from "@/components/player/HowItWasMade.model";
import { LessonShell } from "@/components/shell/LessonShell";
import { VoiceLayer } from "@/components/voice/VoiceLayer";
import {
  getLessonNotificationsSnapshot,
  resetLessonNotifications,
} from "@/components/voice/BonusNotifications";
import lessonHeartJson from "@/fixtures/lesson-heart.json";
import * as authModule from "@/lib/auth";
import { usePlayerStore } from "@/lib/player-store";
import * as realtimeModule from "@/lib/realtime";
import * as supabaseModule from "@/lib/supabase";
import type {
  ExplainerReadyEvent,
  LessonResponse,
  RealtimeEvent,
  SegmentManifest,
} from "@/lib/types";

const HEART_LESSON = lessonHeartJson as unknown as LessonResponse;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Security regressions for Issue #126 (Findings 1, 2, 4)", () => {
  beforeEach(() => {
    realtimeModule.resetRealtimeTrackingForTests();
    resetLessonNotifications();
    usePlayerStore.getState().reset("demo-heart");
  });

  afterEach(() => {
    realtimeModule.resetRealtimeTrackingForTests();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // ── Finding 4: Fail-closed verified animation provenance + demo bundles play ───────────────────────────

  it("Finding 4: refuses to run animation_code unless provenance status is explicitly 'verified'", () => {
    const baseSeg = HEART_LESSON.segments[0]!;
    const validCode = "api.loop((t) => api.set(api.root, { scale: 1 + 0.02 * api.wave(t, 2) }));";

    // Legacy plain URL string -> status "none" -> MUST NOT RUN
    expect(
      hasRunnableSegmentAnimation({
        ...baseSeg,
        animation: "/v1/demo/assets/anim-seg-0.txt",
        animation_code: validCode,
      })
    ).toBeNull();

    // Absent / null animation -> status "none" -> MUST NOT RUN
    expect(
      hasRunnableSegmentAnimation({
        ...baseSeg,
        animation: null,
        animation_code: validCode,
      })
    ).toBeNull();

    // Pending / fallback -> MUST NOT RUN
    expect(
      hasRunnableSegmentAnimation({
        ...baseSeg,
        animation: { status: "pending", model: "gemini-4-carbon" } as unknown as string,
        animation_code: validCode,
      })
    ).toBeNull();
    expect(
      hasRunnableSegmentAnimation({
        ...baseSeg,
        animation: { status: "fallback", reason: "sandbox failed" } as unknown as string,
        animation_code: validCode,
      })
    ).toBeNull();

    // Verified provenance -> RUNS
    const runnable = hasRunnableSegmentAnimation({
      ...baseSeg,
      animation: {
        status: "verified",
        model: "gemini-4-carbon",
        sandbox_ms: 140,
        checks_passed: ["ast_screen", "sandbox_run"],
        url: "/v1/demo/assets/anim-seg-0.txt",
      } as unknown as string,
      animation_code: validCode,
    });
    expect(runnable).toEqual({ code: validCode, verified: true });
  });

  it("Finding 4: all 3 demo bundles (heart, volcano, photosynthesis) carry verified provenance so animations still play", () => {
    const demoRoot = path.resolve(__dirname, "../fixtures/demo");
    for (const demoName of ["heart", "volcano", "photosynthesis"]) {
      const lesson = JSON.parse(
        readFileSync(path.join(demoRoot, demoName, "lesson.json"), "utf8")
      ) as LessonResponse;
      expect(lesson.segments.length).toBeGreaterThanOrEqual(14);
      for (const seg of lesson.segments) {
        const runnable = hasRunnableSegmentAnimation(seg);
        expect(
          runnable,
          `${demoName} ${seg.id} must have verified runnable animation`
        ).not.toBeNull();
        expect(runnable?.verified).toBe(true);
      }

      const explainers = JSON.parse(
        readFileSync(path.join(demoRoot, demoName, "explainers.json"), "utf8")
      ) as ExplainerReadyEvent[];
      expect(explainers.length).toBeGreaterThanOrEqual(3);
      for (const exp of explainers) {
        for (const bseg of exp.segments) {
          const runnable = hasRunnableSegmentAnimation(bseg);
          expect(
            runnable,
            `${demoName} ${exp.job_id} ${bseg.id} must have verified runnable animation`
          ).not.toBeNull();
          expect(runnable?.verified).toBe(true);
        }
      }
    }
  });

  // ── Finding 1: Demo live dive-in owner-checked polling (user A sees it, user B gets 404 -> nothing) ────

  it("Finding 1: trackExplainerJob polls owner-checked GET /explainers/{job_id} and delivers ready event only to creator", async () => {
    vi.useFakeTimers();
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    vi.spyOn(authModule, "getAccessToken").mockResolvedValue("user-a-jwt");

    const received: RealtimeEvent[] = [];
    const unsub = realtimeModule.subscribe("demo-heart", (ev) => {
      received.push(ev);
    });

    let pollCount = 0;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/lessons/demo-heart/explainers/job-exp-user-a")) {
        pollCount += 1;
        if (pollCount === 1) {
          return jsonResponse({
            job_id: "job-exp-user-a",
            lesson_id: "demo-heart",
            status: "running",
            stage: "sandbox_verify",
            pct: 70,
          });
        }
        return jsonResponse({
          job_id: "job-exp-user-a",
          lesson_id: "demo-heart",
          status: "ready",
          source: "question",
          title: "User A Private Dive",
          placement: { after_segment_id: "seg-1", at_end: false, reason: "Next boundary" },
          segments: [
            {
              ...HEART_LESSON.segments[0]!,
              id: "bonus-user-a-0",
              animation: { status: "verified", model: "gemini-4-carbon", sandbox_ms: 95 },
              animation_code: "api.loop((t) => api.set(api.root, { scale: 1 }));",
            },
          ],
          sources: [],
        });
      }
      return jsonResponse({ error: { code: "explainer_not_found", message: "Not found" } }, 404);
    });

    realtimeModule.trackExplainerJob("demo-heart", "job-exp-user-a", {
      initialDelayMs: 50,
      intervalMs: 100,
    });

    await vi.advanceTimersByTimeAsync(60);
    expect(pollCount).toBe(1);
    expect(received).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(120);
    expect(pollCount).toBe(2);
    expect(received).toHaveLength(1);
    expect(received[0]?.type).toBe("explainer.ready");
    expect((received[0] as ExplainerReadyEvent).title).toBe("User A Private Dive");
    expect(realtimeModule.isAuthoritativeRealtimeEvent(received[0]!)).toBe(true);

    // Verify Authorization header was sent
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.wonderdive.test/v1/lessons/demo-heart/explainers/job-exp-user-a",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ Authorization: "Bearer user-a-jwt" }),
      })
    );

    // User B polling a job_id they do not own receives 404 -> zero events emitted
    received.length = 0;
    realtimeModule.trackExplainerJob("demo-heart", "job-exp-other-user", {
      initialDelayMs: 20,
      intervalMs: 50,
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(received).toHaveLength(0);

    unsub();
  });

  // ── Finding 2: Broadcast payloads are untrusted hints — never render or run broadcast fields ───────────

  it("Finding 2: realtime.ts treats Supabase broadcast messages as untrusted hints and refetches authoritative API data", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://demo.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-public-key");
    vi.spyOn(authModule, "ensureSession").mockResolvedValue({
      access_token: "viewer-jwt",
    } as never);
    vi.spyOn(authModule, "getAccessToken").mockResolvedValue("viewer-jwt");

    let broadcastCb: ((msg: { event: string; payload: Record<string, unknown> }) => void) | null =
      null;
    const fakeChannel = {
      on: vi.fn((_type: string, _filter: unknown, cb: typeof broadcastCb) => {
        broadcastCb = cb;
        return fakeChannel;
      }),
      subscribe: vi.fn(() => fakeChannel),
    };
    const fakeClient = {
      channel: vi.fn(() => fakeChannel),
      removeChannel: vi.fn(),
      realtime: { setAuth: vi.fn() },
      auth: { onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })) },
    };
    vi.spyOn(supabaseModule, "getSupabaseBrowserClient").mockReturnValue(fakeClient as never);

    const authoritativeSeg: SegmentManifest = {
      ...HEART_LESSON.segments[0]!,
      id: "seg-0",
      idx: 0,
      narration: "Authoritative server narration",
      animation: {
        status: "verified",
        model: "gemini-4-carbon",
        sandbox_ms: 88,
      } as unknown as string,
      animation_code: "api.loop((t) => api.set(api.root, { opacity: 1 }));",
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/lessons/lesson-123/explainers/job-forged")) {
        return jsonResponse({ error: { code: "explainer_not_found", message: "Not found" } }, 404);
      }
      if (url.endsWith("/v1/lessons/lesson-123/explainers/job-real")) {
        return jsonResponse({
          job_id: "job-real",
          lesson_id: "lesson-123",
          status: "ready",
          source: "part",
          title: "Server Authoritative Bonus",
          placement: { after_segment_id: "seg-0", at_end: false, reason: "Server reason" },
          segments: [authoritativeSeg],
          sources: [],
        });
      }
      if (url.endsWith("/v1/lessons/lesson-123")) {
        return jsonResponse({
          ...HEART_LESSON,
          id: "lesson-123",
          status: "building",
          segments: [authoritativeSeg],
        });
      }
      return jsonResponse({}, 404);
    });

    const delivered: RealtimeEvent[] = [];
    const unsub = realtimeModule.subscribe("lesson-123", (ev) => {
      delivered.push(ev);
    });

    // Wait for async ensureSession + channel setup
    await vi.waitFor(() => expect(broadcastCb).not.toBeNull());

    // 1. Attacker broadcasts forged `explainer.ready` with unknown job_id -> 404 -> dropped!
    broadcastCb!({
      event: "explainer.ready",
      payload: {
        lesson_id: "lesson-123",
        job_id: "job-forged",
        title: "ATTACKER SPOOFED TITLE",
        segments: [
          {
            ...authoritativeSeg,
            animation_code: "window.__pwned = true;",
          },
        ],
        placement: { after_segment_id: "seg-0", at_end: false, reason: "spoofed" },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(delivered).toHaveLength(0);

    // 2. Attacker broadcasts forged payload for real job_id -> ONLY authoritative server data delivered!
    broadcastCb!({
      event: "explainer.ready",
      payload: {
        lesson_id: "lesson-123",
        job_id: "job-real",
        title: "ATTACKER OVERWRITE",
        segments: [{ ...authoritativeSeg, animation_code: "evil_attacker_code();" }],
        placement: { after_segment_id: "seg-0", at_end: false, reason: "spoofed" },
      },
    });
    await vi.waitFor(() =>
      expect(delivered.some((e) => e.type === "explainer.ready")).toBe(true)
    );
    const expEv = delivered.find((e) => e.type === "explainer.ready") as ExplainerReadyEvent;
    expect(expEv.title).toBe("Server Authoritative Bonus");
    expect(expEv.segments[0]?.animation_code).toBe(authoritativeSeg.animation_code);
    expect(expEv.segments[0]?.animation_code).not.toContain("evil_attacker_code");

    // 3. Attacker broadcasts forged `segment.ready` with malicious animation_code -> refetches GET /lessons/lesson-123
    broadcastCb!({
      event: "segment.ready",
      payload: {
        idx: 0,
        manifest: {
          ...authoritativeSeg,
          narration: "POISONED NARRATION",
          animation_code: "attacker_injected_js();",
        },
      },
    });
    await vi.waitFor(() =>
      expect(delivered.some((e) => e.type === "segment.ready")).toBe(true)
    );
    const segEv = delivered.find((e) => e.type === "segment.ready");
    expect(segEv && segEv.type === "segment.ready" && segEv.manifest.narration).toBe(
      "Authoritative server narration"
    );
    expect(segEv && segEv.type === "segment.ready" && segEv.manifest.animation_code).not.toContain(
      "attacker_injected_js"
    );

    unsub();
  });

  it("Finding 1 & 2 (components): LessonShell & VoiceLayer ignore unverified live explainer.ready broadcasts when API returns 404", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    vi.spyOn(authModule, "getAccessToken").mockResolvedValue("user-b-jwt");

    const handlers: Array<(ev: RealtimeEvent) => void> = [];
    vi.spyOn(realtimeModule, "subscribe").mockImplementation((_lid, handler) => {
      handlers.push(handler);
      const unsub = () => {};
      return Object.assign(unsub, { unsubscribe: unsub });
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/lessons/demo-heart")) {
        return jsonResponse({ ...HEART_LESSON, id: "demo-heart" });
      }
      if (url.endsWith("/v1/me/points")) {
        return jsonResponse({ total: 0, streak: 0, recent: [] });
      }
      if (url.includes("/explainers/job-user-a-private")) {
        return jsonResponse({ error: { code: "explainer_not_found", message: "Not found" } }, 404);
      }
      return jsonResponse({}, 404);
    });

    render(
      <div>
        <LessonShell lessonId="demo-heart" />
        <VoiceLayer lessonId="demo-heart" />
      </div>
    );

    await vi.waitFor(() => expect(handlers.length).toBeGreaterThanOrEqual(2));

    // Simulate an attacker / leaked broadcast delivering user A's explainer.ready directly
    const spoofedEvent: ExplainerReadyEvent = {
      type: "explainer.ready",
      lesson_id: "demo-heart",
      job_id: "job-user-a-private",
      source: "question",
      title: "Leaked Private Dive-In",
      placement: { after_segment_id: "seg-0", at_end: false, reason: "Leaked" },
      segments: [HEART_LESSON.segments[0]!],
      sources: [],
    };

    await act(async () => {
      for (const h of handlers) {
        h(spoofedEvent);
      }
      await new Promise((r) => setTimeout(r, 30));
    });

    // Neither LessonShell nor VoiceLayer should display or notify about the unverified / 404 explainer
    expect(screen.queryByTestId("chapter-bonus-job-user-a-private")).not.toBeInTheDocument();
    expect(getLessonNotificationsSnapshot().items).toHaveLength(0);
  });
});
