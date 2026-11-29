import eventsHeartJson from "../fixtures/events-heart.json";
import { getLeaderboard, getLesson } from "./api";
import { ensureSession, getAccessToken } from "./auth";
import { getApiBaseUrl, getSupabasePublicConfig, isFixtureMode } from "./env";
import { getSupabaseBrowserClient } from "./supabase";
import type {
  ExplainerFailedEvent,
  ExplainerPlacement,
  ExplainerReadyEvent,
  ExplainerSource,
  LessonResponse,
  RealtimeEvent,
  SegmentManifest,
  SourceRef,
  TimedRealtimeEvent,
} from "./types";

const HEART_EVENTS = eventsHeartJson as unknown as TimedRealtimeEvent[];

const DEMO_LESSON_IDS = new Set([
  "demo-heart",
  "demo-volcano",
  "demo-photosynthesis",
  "heart",
]);

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export type RealtimeEventHandler = (event: RealtimeEvent) => void;

export type Unsubscribe = (() => void) & {
  unsubscribe: () => void;
};

export interface SubscribeOptions {
  /**
   * Multiplier applied to fixture event `at_ms` delays (e.g. 0.01 = 100x faster in tests).
   * Default: 1.
   */
  speedMultiplier?: number;
}

export interface ExplainerStatusPayload {
  job_id: string;
  lesson_id: string;
  status: "queued" | "running" | "ready" | "failed";
  stage?: string | null;
  pct?: number | null;
  source?: ExplainerSource | null;
  part_key?: string | null;
  title?: string | null;
  placement?: ExplainerPlacement | null;
  segments?: SegmentManifest[];
  sources?: SourceRef[];
  error?: string | null;
}

export interface TrackExplainerOptions {
  intervalMs?: number;
  initialDelayMs?: number;
  maxAttempts?: number;
}

/**
 * WeakSet marking events constructed strictly from authoritative API responses
 * (`GET /v1/lessons/{id}`, `GET /v1/lessons/{id}/explainers/{job_id}`,
 * `GET /v1/lessons/{id}/leaderboard`) rather than raw broadcast payloads.
 */
const AUTHORITATIVE_EVENTS = new WeakSet<object>();

function markAuthoritative<T extends RealtimeEvent>(event: T): T {
  AUTHORITATIVE_EVENTS.add(event as object);
  return event;
}

export function isAuthoritativeRealtimeEvent(event: RealtimeEvent): boolean {
  return Boolean(event && typeof event === "object" && AUTHORITATIVE_EVENTS.has(event as object));
}

export function isDemoLessonId(lessonId: string): boolean {
  return DEMO_LESSON_IDS.has((lessonId || "").trim());
}

function isSafeId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID_RE.test(value.trim());
}

/**
 * Fetch authoritative explainer job status from the owner-checked API endpoint
 * `GET /v1/lessons/{lessonId}/explainers/{jobId}`.
 * Returns `null` on invalid IDs, 404/403, or network error.
 */
export async function fetchExplainerStatus(
  lessonId: string,
  jobId: string
): Promise<ExplainerStatusPayload | null> {
  if (!isSafeId(lessonId) || !isSafeId(jobId)) {
    return null;
  }
  const baseUrl = getApiBaseUrl();
  if (!baseUrl) {
    return null;
  }
  const cleanLesson = lessonId.trim();
  const cleanJob = jobId.trim();
  try {
    const token = await getAccessToken();
    const headers: Record<string, string> = { Accept: "application/json" };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetch(
      `${baseUrl}/v1/lessons/${encodeURIComponent(cleanLesson)}/explainers/${encodeURIComponent(cleanJob)}`,
      { method: "GET", headers }
    );
    if (!res.ok) {
      return null;
    }
    const data = (await res.json()) as unknown;
    if (
      !data ||
      typeof data !== "object" ||
      typeof (data as Record<string, unknown>).job_id !== "string" ||
      typeof (data as Record<string, unknown>).status !== "string"
    ) {
      return null;
    }
    return data as ExplainerStatusPayload;
  } catch {
    return null;
  }
}

/**
 * Convert an authoritative `GET /v1/lessons/{id}/explainers/{job_id}` payload
 * into a verified `ExplainerReadyEvent` or `ExplainerFailedEvent` (or `null`
 * if still queued/running or incomplete).
 */
export function explainerStatusToEvent(
  lessonId: string,
  payload: ExplainerStatusPayload
): ExplainerReadyEvent | ExplainerFailedEvent | null {
  if (!payload || typeof payload !== "object") return null;

  if (payload.status === "ready") {
    const segments = Array.isArray(payload.segments) ? payload.segments : [];
    const placement = payload.placement;
    if (segments.length === 0 || !placement) {
      return null;
    }
    return markAuthoritative<ExplainerReadyEvent>({
      type: "explainer.ready",
      lesson_id: payload.lesson_id || lessonId,
      job_id: payload.job_id,
      source: payload.source === "question" ? "question" : "part",
      part_key: payload.part_key ?? null,
      title: payload.title || "Bonus Dive-In",
      segments,
      placement,
      sources: Array.isArray(payload.sources) ? payload.sources : [],
    });
  }

  if (payload.status === "failed") {
    return markAuthoritative<ExplainerFailedEvent>({
      type: "explainer.failed",
      lesson_id: payload.lesson_id || lessonId,
      job_id: payload.job_id,
      message: payload.error || "Could not finish creating that bonus dive-in.",
      sources: Array.isArray(payload.sources) ? payload.sources : [],
    });
  }

  return null;
}

// Local live-mode subscriber bus & active owner-checked explainer pollers
const liveSubscribers = new Map<string, Set<RealtimeEventHandler>>();
const activeExplainerPollers = new Map<string, () => void>();

function pollerKey(lessonId: string, jobId: string): string {
  return `${lessonId}::${jobId}`;
}

function dispatchToLiveSubscribers(lessonId: string, event: RealtimeEvent): void {
  const handlers = liveSubscribers.get(lessonId);
  if (!handlers || handlers.size === 0) return;
  for (const fn of [...handlers]) {
    try {
      fn(event);
    } catch {
      // Isolate subscriber errors
    }
  }
}

function stopPollersForLesson(lessonId: string): void {
  const prefix = `${lessonId}::`;
  for (const [key, stop] of [...activeExplainerPollers.entries()]) {
    if (key.startsWith(prefix)) {
      stop();
    }
  }
}

/**
 * Poll the owner-checked `GET /v1/lessons/{lessonId}/explainers/{jobId}` endpoint
 * until the job reaches `ready` or `failed`, then deliver the authoritative event
 * to all subscribers of `lessonId` (used for demo live dive-ins which are never
 * broadcast on shared channels, and as a reliable fallback for live lessons).
 */
export function trackExplainerJob(
  lessonId: string,
  jobId: string,
  options: TrackExplainerOptions = {}
): () => void {
  if (isFixtureMode() || !isSafeId(lessonId) || !isSafeId(jobId)) {
    return () => {};
  }
  const cleanLesson = lessonId.trim();
  const cleanJob = jobId.trim();
  const key = pollerKey(cleanLesson, cleanJob);
  const existing = activeExplainerPollers.get(key);
  if (existing) {
    return existing;
  }

  const intervalMs = Math.max(50, options.intervalMs ?? 1500);
  const initialDelayMs = Math.max(0, options.initialDelayMs ?? 600);
  const maxAttempts = Math.max(1, options.maxAttempts ?? 60);

  let stopped = false;
  let attempts = 0;
  let consecutiveNulls = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (activeExplainerPollers.get(key) === stop) {
      activeExplainerPollers.delete(key);
    }
  };

  const pollOnce = async () => {
    if (stopped) return;
    attempts += 1;
    const payload = await fetchExplainerStatus(cleanLesson, cleanJob);
    if (stopped) return;

    if (payload === null) {
      consecutiveNulls += 1;
      if (consecutiveNulls >= 3 || attempts >= maxAttempts) {
        stop();
        return;
      }
    } else {
      consecutiveNulls = 0;
      const authEvent = explainerStatusToEvent(cleanLesson, payload);
      if (authEvent) {
        stop();
        dispatchToLiveSubscribers(cleanLesson, authEvent);
        return;
      }
      if (attempts >= maxAttempts) {
        stop();
        return;
      }
    }

    timer = setTimeout(() => {
      void pollOnce();
    }, intervalMs);
  };

  activeExplainerPollers.set(key, stop);
  timer = setTimeout(() => {
    void pollOnce();
  }, initialDelayMs);

  return stop;
}

export function resetRealtimeTrackingForTests(): void {
  for (const stop of [...activeExplainerPollers.values()]) {
    stop();
  }
  activeExplainerPollers.clear();
  liveSubscribers.clear();
}

function makeUnsubscribe(fn: () => void): Unsubscribe {
  let called = false;
  const once = () => {
    if (called) return;
    called = true;
    fn();
  };
  return Object.assign(once, { unsubscribe: once });
}

interface LessonSyncTracker {
  emittedStoryCount: number;
  sceneSignatures: Map<number, string>;
  segmentSignatures: Map<number, string>;
  emittedLessonReady: boolean;
  emittedJobFailed: boolean;
}

function emitAuthoritativeLessonDiff(
  lesson: LessonResponse,
  tracker: LessonSyncTracker,
  handler: RealtimeEventHandler
): void {
  const scenes = Array.isArray(lesson.scenes) ? lesson.scenes : [];
  const segments = Array.isArray(lesson.segments) ? lesson.segments : [];

  if (
    (scenes.length > 0 || segments.length > 0) &&
    segments.length > tracker.emittedStoryCount
  ) {
    tracker.emittedStoryCount = Math.max(segments.length, 1);
    handler(
      markAuthoritative({
        type: "story.ready",
        title: lesson.title,
        segments: segments.length,
        scenes: scenes.length,
      })
    );
  }

  for (const sc of scenes) {
    const sig = JSON.stringify(sc);
    if (tracker.sceneSignatures.get(sc.idx) !== sig) {
      tracker.sceneSignatures.set(sc.idx, sig);
      handler(
        markAuthoritative({
          type: "scene.ready",
          idx: sc.idx,
          scene: sc,
        })
      );
    }
  }

  for (const seg of segments) {
    if (seg.status === "ready") {
      const sig = JSON.stringify(seg);
      if (tracker.segmentSignatures.get(seg.idx) !== sig) {
        tracker.segmentSignatures.set(seg.idx, sig);
        handler(
          markAuthoritative({
            type: "segment.ready",
            idx: seg.idx,
            manifest: seg,
          })
        );
      }
    } else if (seg.status === "building") {
      const sig = `building:${seg.scene}`;
      if (tracker.segmentSignatures.get(seg.idx) !== sig) {
        tracker.segmentSignatures.set(seg.idx, sig);
        handler(
          markAuthoritative({
            type: "segment.building",
            idx: seg.idx,
            scene: seg.scene,
          })
        );
      }
    }
  }

  if (lesson.status === "ready" && !tracker.emittedLessonReady) {
    tracker.emittedLessonReady = true;
    const totalDuration = segments.reduce(
      (sum, seg) => sum + Math.max(0, seg.duration_ms || 0),
      0
    );
    handler(
      markAuthoritative({
        type: "lesson.ready",
        lesson_id: lesson.id,
        duration_ms: totalDuration,
        segments_count: segments.length,
      })
    );
  } else if (lesson.status === "failed" && !tracker.emittedJobFailed) {
    tracker.emittedJobFailed = true;
    handler(
      markAuthoritative({
        type: "job.failed",
        code: "build_failed",
        message: "Lesson build did not complete.",
      })
    );
  }
}

/**
 * Subscribes to progressive lesson build, bonus explainer (`explainer.ready`),
 * and live leaderboard (`leaderboard.updated`) events.
 *
 * Security model:
 * - Live mode: Supabase Realtime broadcast channels are public, so every incoming
 *   broadcast is treated as an **untrusted hint only**. Never renders or executes
 *   fields from the broadcast payload — instead refetches authoritative data from
 *   the API (`GET /v1/lessons/{id}`, `GET /v1/lessons/{id}/explainers/{job_id}`,
 *   `GET /v1/lessons/{id}/leaderboard`) and emits events built strictly from the
 *   API response. Demo live dive-ins are never broadcast; they are delivered via
 *   owner-checked polling (`trackExplainerJob`).
 * - Fixture mode: replays timed events directly from `fixtures/events-heart.json`
 *   and listens to `BroadcastChannel` so multi-window leaderboard updates work offline.
 */
export function subscribe(
  lessonId: string,
  handler: RealtimeEventHandler,
  options: SubscribeOptions = {}
): Unsubscribe {
  if (!isFixtureMode()) {
    let cancelled = false;
    let bucket = liveSubscribers.get(lessonId);
    if (!bucket) {
      bucket = new Set();
      liveSubscribers.set(lessonId, bucket);
    }
    bucket.add(handler);

    const supabaseCfg = getSupabasePublicConfig();
    const client = supabaseCfg ? getSupabaseBrowserClient() : null;
    let activeChannel: ReturnType<NonNullable<typeof client>["channel"]> | null = null;
    let authSubscription: { unsubscribe: () => void } | null = null;

    const lessonTracker: LessonSyncTracker = {
      emittedStoryCount: 0,
      sceneSignatures: new Map(),
      segmentSignatures: new Map(),
      emittedLessonReady: false,
      emittedJobFailed: false,
    };
    let lessonFetchInFlight = false;
    let lessonFetchPending = false;
    const inflightExplainerJobs = new Set<string>();
    let leaderboardFetchInFlight = false;

    const refetchAuthoritativeLesson = () => {
      if (cancelled) return;
      if (lessonFetchInFlight) {
        lessonFetchPending = true;
        return;
      }
      lessonFetchInFlight = true;
      void getLesson(lessonId)
        .then((loaded) => {
          if (cancelled) return;
          emitAuthoritativeLessonDiff(loaded, lessonTracker, handler);
        })
        .catch(() => {
          // Ignore transient fetch errors; next hint or poll will retry
        })
        .finally(() => {
          lessonFetchInFlight = false;
          if (!cancelled && lessonFetchPending) {
            lessonFetchPending = false;
            refetchAuthoritativeLesson();
          }
        });
    };

    const refetchAuthoritativeExplainer = (hintJobId: unknown) => {
      if (cancelled || !isSafeId(hintJobId)) return;
      const cleanJobId = hintJobId.trim();
      if (inflightExplainerJobs.has(cleanJobId)) return;
      inflightExplainerJobs.add(cleanJobId);
      void fetchExplainerStatus(lessonId, cleanJobId)
        .then((status) => {
          if (cancelled || !status) return;
          const authEvent = explainerStatusToEvent(lessonId, status);
          if (authEvent) {
            handler(authEvent);
          }
        })
        .finally(() => {
          inflightExplainerJobs.delete(cleanJobId);
        });
    };

    const refetchAuthoritativeLeaderboard = () => {
      if (cancelled || leaderboardFetchInFlight) return;
      leaderboardFetchInFlight = true;
      void getLeaderboard(lessonId)
        .then((lb) => {
          if (cancelled) return;
          handler(
            markAuthoritative({
              type: "leaderboard.updated",
              lesson_id: lb.lesson_id ?? lessonId,
              players: lb.players,
            })
          );
        })
        .catch(() => {
          // Ignore transient leaderboard fetch errors
        })
        .finally(() => {
          leaderboardFetchInFlight = false;
        });
    };

    if (client) {
      if (typeof client.auth?.onAuthStateChange === "function") {
        const { data } = client.auth.onAuthStateChange((_event, nextSession) => {
          if (cancelled || !nextSession?.access_token) return;
          client.realtime?.setAuth?.(nextSession.access_token);
        });
        authSubscription = data?.subscription ?? null;
      }

      void (async () => {
        const session = await ensureSession();
        if (cancelled) return;
        if (session?.access_token) {
          client.realtime?.setAuth?.(session.access_token);
        }

        const channel = client.channel(`lesson:${lessonId}`);
        activeChannel = channel;
        channel
          .on("broadcast", { event: "*" }, (msg) => {
            if (cancelled) return;
            const eventType = typeof msg?.event === "string" ? msg.event : "";
            const rawPayload =
              msg?.payload && typeof msg.payload === "object"
                ? (msg.payload as Record<string, unknown>)
                : {};

            // Broadcast payloads are untrusted: treat every event strictly as a hint
            // and refetch authoritative data from the API.
            if (eventType === "explainer.ready" || eventType === "explainer.failed") {
              refetchAuthoritativeExplainer(rawPayload.job_id);
              return;
            }
            if (eventType === "leaderboard.updated") {
              refetchAuthoritativeLeaderboard();
              return;
            }
            refetchAuthoritativeLesson();
          })
          .subscribe();
      })();
    }

    return makeUnsubscribe(() => {
      cancelled = true;
      authSubscription?.unsubscribe();
      if (client && activeChannel) {
        void client.removeChannel(activeChannel);
      }
      const subs = liveSubscribers.get(lessonId);
      if (subs) {
        subs.delete(handler);
        if (subs.size === 0) {
          liveSubscribers.delete(lessonId);
          stopPollersForLesson(lessonId);
        }
      }
    });
  }

  // Fixture mode: replay timed events from fixtures/events-heart.json
  let active = true;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const multiplier =
    typeof options.speedMultiplier === "number" && options.speedMultiplier >= 0
      ? options.speedMultiplier
      : 1;

  HEART_EVENTS.forEach((event, index) => {
    const rawDelay =
      typeof event.at_ms === "number" ? event.at_ms : (index + 1) * 1200;
    const delayMs = Math.max(0, Math.round(rawDelay * multiplier));
    const timer = setTimeout(() => {
      if (!active) return;
      handler(structuredClone(event));
    }, delayMs);
    timers.push(timer);
  });

  // Cross-window fixture BroadcastChannel for multiplayer leaderboard sync (#15)
  let broadcast: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== "undefined") {
    try {
      broadcast = new BroadcastChannel("wonderdive:fixture-events");
      broadcast.onmessage = (ev: MessageEvent<RealtimeEvent>) => {
        if (!active || !ev.data || typeof ev.data.type !== "string") return;
        handler(ev.data);
      };
    } catch {
      broadcast = null;
    }
  }

  return makeUnsubscribe(() => {
    active = false;
    for (const t of timers) {
      clearTimeout(t);
    }
    timers.length = 0;
    broadcast?.close();
  });
}
