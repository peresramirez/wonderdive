import answersJson from "../fixtures/answers.json";
import eventsHeartJson from "../fixtures/events-heart.json";
import lessonHeartJson from "../fixtures/lesson-heart.json";
import { getAccessToken } from "./auth";
import { getApiBaseUrl, isFixtureMode } from "./env";
import type {
  AnimateRequest,
  AnimateResponse,
  AnswersFixture,
  ApiErrorResponse,
  AskRequest,
  AskResponse,
  ExplainerCreateRequest,
  ExplainerCreateResponse,
  HealthResponse,
  LeaderboardEntry,
  LeaderboardResponse,
  LessonCreateRequest,
  LessonCreateResponse,
  LessonResponse,
  PlayJoinRequest,
  PlayJoinResponse,
  PointsResponse,
  QuizAnswerRequest,
  QuizAnswerResponse,
  ShareRequest,
  ShareResponse,
  TimedRealtimeEvent,
  TtsRequest,
  UploadSignRequest,
  UploadSignResponse,
  VoiceTokenRequest,
  VoiceTokenResponse,
} from "./types";

const HEART_LESSON = lessonHeartJson as unknown as LessonResponse;
const HEART_ANSWERS = answersJson as unknown as AnswersFixture;
const HEART_EVENTS = eventsHeartJson as unknown as TimedRealtimeEvent[];

const INITIAL_FIXTURE_PLAYERS: LeaderboardEntry[] = (() => {
  const leaderboardEvent = HEART_EVENTS.find(
    (ev) => ev.type === "leaderboard.updated"
  );
  if (leaderboardEvent && leaderboardEvent.type === "leaderboard.updated") {
    return leaderboardEvent.players;
  }
  return [
    { rank: 1, name: "Mila", points: 30, streak: 2 },
    { rank: 2, name: "Leo", points: 20, streak: 1 },
    { rank: 3, name: "Tariq", points: 10, streak: 1 },
  ];
})();

export class ApiClientError extends Error {
  readonly code: string;
  readonly status: number;
  readonly requestId?: string | null;

  constructor(
    message: string,
    options: { code: string; status: number; requestId?: string | null }
  ) {
    super(message);
    this.name = "ApiClientError";
    this.code = options.code;
    this.status = options.status;
    this.requestId = options.requestId;
  }
}

// Local fixture state for points & multiplayer leaderboard across browser tabs
const FIXTURE_STORAGE_KEY = "wonderdive:fixture:leaderboard";
let memoryFixturePlayer: { name: string; points: number; streak: number } = {
  name: "You",
  points: 0,
  streak: 0,
};

function sanitizeNickname(raw: string): string {
  const cleaned = raw
    .replace(/\p{Cc}|[<>]/gu, "")
    .trim()
    .slice(0, 24);
  return cleaned || "Explorer";
}

function readFixtureLeaderboard(): LeaderboardEntry[] {
  let customPlayers: Array<{ name: string; points: number; streak: number }> = [];
  if (typeof window !== "undefined" && window.localStorage) {
    try {
      const raw = window.localStorage.getItem(FIXTURE_STORAGE_KEY);
      if (raw) {
        customPlayers = JSON.parse(raw);
      }
    } catch {
      // Ignore storage errors
    }
  }

  const merged = INITIAL_FIXTURE_PLAYERS.map((p) => ({
    name: p.name,
    points: p.points,
    streak: p.streak,
    is_me: false,
  }));

  for (const cp of customPlayers) {
    const existing = merged.find((m) => m.name === cp.name);
    if (existing) {
      existing.points = cp.points;
      existing.streak = cp.streak;
      if (cp.name === memoryFixturePlayer.name) existing.is_me = true;
    } else {
      merged.push({
        name: cp.name,
        points: cp.points,
        streak: cp.streak,
        is_me: cp.name === memoryFixturePlayer.name,
      });
    }
  }

  if (!merged.some((m) => m.is_me)) {
    merged.push({
      name: memoryFixturePlayer.name,
      points: memoryFixturePlayer.points,
      streak: memoryFixturePlayer.streak,
      is_me: true,
    });
  }

  merged.sort((a, b) => b.points - a.points || b.streak - a.streak);
  return merged.map((entry, index) => ({
    rank: index + 1,
    name: entry.name,
    points: entry.points,
    streak: entry.streak,
    is_me: entry.is_me,
  }));
}

function writeFixturePlayerScore(name: string, points: number, streak: number) {
  memoryFixturePlayer = { name, points, streak };
  if (typeof window === "undefined" || !window.localStorage) return;

  try {
    const raw = window.localStorage.getItem(FIXTURE_STORAGE_KEY);
    const list: Array<{ name: string; points: number; streak: number }> = raw
      ? JSON.parse(raw)
      : [];
    const existing = list.find((item) => item.name === name);
    if (existing) {
      existing.points = points;
      existing.streak = streak;
    } else {
      list.push({ name, points, streak });
    }
    window.localStorage.setItem(FIXTURE_STORAGE_KEY, JSON.stringify(list));

    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel("wonderdive:fixture-events");
      channel.postMessage({
        type: "leaderboard.updated",
        lesson_id: "heart",
        players: readFixtureLeaderboard(),
      });
      channel.close();
    }
  } catch {
    // Ignore storage quota / sandbox errors
  }
}

async function getAuthHeaders(): Promise<Record<string, string>> {
  const token = await getAccessToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

interface RequestJsonOptions {
  includeAuth?: boolean;
}

async function requestJson<T>(
  routePath: string,
  init: RequestInit = {},
  options: RequestJsonOptions = {}
): Promise<T> {
  const baseUrl = getApiBaseUrl();
  if (!baseUrl) {
    throw new ApiClientError("API base URL is unset (running in fixture mode)", {
      code: "fixture_mode",
      status: 0,
    });
  }

  const authHeaders =
    options.includeAuth === false ? {} : await getAuthHeaders();
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...authHeaders,
    ...(init.headers as Record<string, string> | undefined),
  };

  if (init.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(`${baseUrl}${routePath}`, {
    ...init,
    headers,
  });

  if (!response.ok) {
    let payload: ApiErrorResponse | null = null;
    try {
      payload = (await response.json()) as ApiErrorResponse;
    } catch {
      // Non-JSON error body
    }
    throw new ApiClientError(
      payload?.error?.message ?? `Request failed (${response.status})`,
      {
        code: payload?.error?.code ?? `http_${response.status}`,
        status: response.status,
        requestId: payload?.request_id,
      }
    );
  }

  return (await response.json()) as T;
}

export async function getHealth(): Promise<HealthResponse> {
  if (isFixtureMode()) {
    return {
      ok: true,
      version: "0.1.0-fixture",
      versions: { api: "0.1.0-fixture", f13: "espresso", gemini: "gemini-4" },
      flags: {
        FLAG_PROGRESSIVE_PLAYBACK: true,
        FLAG_UPLOADS: true,
        FLAG_UPLOAD_AUDIO: true,
        FLAG_VOICE_AGENT: true,
        FLAG_HOVER_LISTEN: true,
        FLAG_PART_EXPLAINER: true,
        FLAG_REMOTE_SANDBOX: true,
        FLAG_QUIZ: true,
        FLAG_POINTS: true,
        FLAG_SHARE: true,
        FLAG_LEADERBOARD: true,
        FLAG_OMNI_CLIPS: true,
        FLAG_PHOTO_REVEAL: true,
        FLAG_GAME_HUD: true,
        FLAG_RESEARCH: true,
      },
      configured: {
        f13: true,
        gemini: true,
        gradium: true,
        tavily: true,
        supabase: false,
      },
    };
  }
  return requestJson<HealthResponse>(
    "/v1/health",
    { method: "GET" },
    { includeAuth: false }
  );
}

export async function signUpload(
  body: UploadSignRequest
): Promise<UploadSignResponse> {
  if (isFixtureMode()) {
    const safeName = body.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
    const uploadId = `upl-${Date.now().toString(36)}`;
    return {
      upload_id: uploadId,
      signed_url: `/fixtures/heart/${encodeURIComponent(safeName)}`,
      path: `uploads/fixture/${uploadId}/${safeName}`,
      expires_in: 300,
    };
  }
  return requestJson<UploadSignResponse>("/v1/uploads/sign", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function createLesson(
  body: LessonCreateRequest
): Promise<LessonCreateResponse> {
  if (isFixtureMode()) {
    return {
      lesson_id: "heart",
      job_id: "job-heart-build",
      status: "queued",
    };
  }
  return requestJson<LessonCreateResponse>("/v1/lessons", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function getLesson(lessonId: string): Promise<LessonResponse> {
  if (isFixtureMode()) {
    const cloned = structuredClone(HEART_LESSON);
    return {
      ...cloned,
      id: lessonId || cloned.id,
    };
  }
  return requestJson<LessonResponse>(
    `/v1/lessons/${encodeURIComponent(lessonId)}`,
    { method: "GET" }
  );
}

export async function askLesson(
  lessonId: string,
  body: AskRequest
): Promise<AskResponse> {
  if (isFixtureMode()) {
    if (body.part_key && HEART_ANSWERS.ask[body.part_key]) {
      return structuredClone(HEART_ANSWERS.ask[body.part_key]);
    }
    if (/red blood cell|hemoglobin|what's inside|whats inside/i.test(body.question)) {
      return structuredClone(HEART_ANSWERS.render_offer);
    }
    if (!body.part_key && /this part|that part|which part/i.test(body.question)) {
      return structuredClone(HEART_ANSWERS.select_part_prompt);
    }
    const firstKey = Object.keys(HEART_ANSWERS.ask)[0];
    if (firstKey && HEART_ANSWERS.ask[firstKey]) {
      return structuredClone(HEART_ANSWERS.ask[firstKey]);
    }
    return structuredClone(HEART_ANSWERS.select_part_prompt);
  }
  return requestJson<AskResponse>(
    `/v1/lessons/${encodeURIComponent(lessonId)}/ask`,
    {
      method: "POST",
      body: JSON.stringify(body),
    }
  );
}

export async function createVoiceToken(
  body?: VoiceTokenRequest
): Promise<VoiceTokenResponse> {
  if (isFixtureMode()) {
    return {
      token: "fixture-voice-ephemeral-session",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    };
  }
  return requestJson<VoiceTokenResponse>("/v1/voice/token", {
    method: "POST",
    body: body ? JSON.stringify(body) : undefined,
  });
}

export async function synthesizeSpeech(body: TtsRequest): Promise<ArrayBuffer> {
  if (isFixtureMode()) {
    return new ArrayBuffer(0);
  }
  const baseUrl = getApiBaseUrl();
  const authHeaders = await getAuthHeaders();
  const res = await fetch(`${baseUrl}/v1/tts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new ApiClientError(`TTS request failed (${res.status})`, {
      code: `http_${res.status}`,
      status: res.status,
    });
  }
  return res.arrayBuffer();
}

export async function animateScene(
  body: AnimateRequest
): Promise<AnimateResponse> {
  if (isFixtureMode()) {
    return {
      code: "// fixture animation stub\nexport function tick() {}",
      summary: `Animated scene for: ${body.wish.slice(0, 60)}`,
      lines: 2,
      verified: true,
      timings: { gemini_ms: 380, server_ms: 420, sandbox_ms: 40, attempts: [380] },
    };
  }
  return requestJson<AnimateResponse>("/v1/animate", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function requestPartExplainer(
  lessonId: string,
  partKey: string,
  body?: ExplainerCreateRequest
): Promise<ExplainerCreateResponse> {
  if (isFixtureMode()) {
    return {
      job_id: partKey === "red-blood-cell" ? "job-exp-rbc" : `job-exp-${partKey}`,
      lesson_id: lessonId,
      part_key: partKey,
      status: "queued",
    };
  }
  return requestJson<ExplainerCreateResponse>(
    `/v1/lessons/${encodeURIComponent(lessonId)}/parts/${encodeURIComponent(partKey)}/explainer`,
    {
      method: "POST",
      body: body ? JSON.stringify(body) : undefined,
    }
  );
}

export async function submitQuizAnswer(
  quizId: string,
  body: QuizAnswerRequest
): Promise<QuizAnswerResponse> {
  if (isFixtureMode()) {
    const entry =
      HEART_ANSWERS.quiz[quizId] ?? Object.values(HEART_ANSWERS.quiz)[0];
    const normalized = body.answer.trim().toLowerCase();
    const isCorrect = entry
      ? entry.accepted_answers.some((a) => normalized === a.toLowerCase() || normalized.includes(a.toLowerCase()))
      : normalized.length > 0;

    const result: QuizAnswerResponse = structuredClone(
      isCorrect ? entry.correct : entry.wrong
    );

    if (result.correct) {
      writeFixturePlayerScore(
        memoryFixturePlayer.name,
        memoryFixturePlayer.points + result.points_delta,
        memoryFixturePlayer.streak + 1
      );
    } else {
      writeFixturePlayerScore(
        memoryFixturePlayer.name,
        memoryFixturePlayer.points,
        0
      );
    }
    return result;
  }

  return requestJson<QuizAnswerResponse>(
    `/v1/quiz/${encodeURIComponent(quizId)}/answer`,
    {
      method: "POST",
      body: JSON.stringify(body),
    }
  );
}

export async function getMyPoints(): Promise<PointsResponse> {
  if (isFixtureMode()) {
    return {
      total: memoryFixturePlayer.points,
      streak: memoryFixturePlayer.streak,
      recent:
        memoryFixturePlayer.points > 0
          ? [
              {
                lesson_id: "heart",
                delta: memoryFixturePlayer.points,
                reason: "checkpoint",
              },
            ]
          : [],
    };
  }
  return requestJson<PointsResponse>("/v1/me/points", { method: "GET" });
}

export async function shareLesson(
  lessonId: string,
  body: ShareRequest = { visibility: "unlisted" }
): Promise<ShareResponse> {
  if (isFixtureMode()) {
    const slug = lessonId === "heart" ? "heart-demo" : `${lessonId}-share`;
    const origin =
      typeof window !== "undefined" ? window.location.origin : "http://localhost:3000";
    return {
      slug,
      url: `${origin}/play/${slug}`,
      visibility: body.visibility ?? "unlisted",
    };
  }
  return requestJson<ShareResponse>(
    `/v1/lessons/${encodeURIComponent(lessonId)}/share`,
    {
      method: "POST",
      body: JSON.stringify(body),
    }
  );
}

export async function joinSharedLesson(
  slug: string,
  body: PlayJoinRequest
): Promise<PlayJoinResponse> {
  const safeName = sanitizeNickname(body.display_name);
  if (isFixtureMode()) {
    writeFixturePlayerScore(safeName, 0, 0);
    const lessonId = slug.startsWith("heart") ? "heart" : slug;
    return {
      lesson_id: lessonId,
      player: {
        user_id: `player-${safeName.toLowerCase().replace(/\s+/g, "-")}`,
        display_name: safeName,
        points: 0,
        streak: 0,
      },
    };
  }
  return requestJson<PlayJoinResponse>(
    `/v1/play/${encodeURIComponent(slug)}/join`,
    {
      method: "POST",
      body: JSON.stringify({ display_name: safeName }),
    }
  );
}

export async function getLeaderboard(
  lessonId: string
): Promise<LeaderboardResponse> {
  if (isFixtureMode()) {
    const players = readFixtureLeaderboard();
    const me = players.find((p) => p.is_me) ?? null;
    return { lesson_id: lessonId, players, me };
  }
  return requestJson<LeaderboardResponse>(
    `/v1/lessons/${encodeURIComponent(lessonId)}/leaderboard`,
    { method: "GET" }
  );
}

export const api = {
  isFixtureMode,
  getHealth,
  signUpload,
  createLesson,
  getLesson,
  askLesson,
  createVoiceToken,
  synthesizeSpeech,
  animateScene,
  requestPartExplainer,
  submitQuizAnswer,
  getMyPoints,
  shareLesson,
  joinSharedLesson,
  getLeaderboard,
};
