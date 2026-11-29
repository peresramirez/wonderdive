import { ApiClientError, askLesson } from "@/lib/api";
import { getAccessToken } from "@/lib/auth";
import { getApiBaseUrl, isFixtureMode } from "@/lib/env";
import type {
  ApiErrorResponse,
  AskRequest,
  AskResponse,
  Scene,
} from "@/lib/types";
import {
  extractBadgeLabel,
  getActiveDiveBadges,
  resolveBadgeTarget,
  type ActiveDiveBadge,
} from "@/components/player/badges";

export type VoiceNavigateAction =
  | "dive"
  | "back"
  | "continue"
  | "replay"
  | "next"
  | "open"
  | "pause";

export interface VoiceNavigatePayload {
  action: VoiceNavigateAction;
  target: string | null;
  label: string | null;
}

export interface AgentConfirmationRequired {
  call_id?: string | null;
  tool_name?: string | null;
  hint?: string | null;
  title?: string | null;
  subtitle?: string | null;
  badge?: string | null;
  part_key?: string | null;
  part_name?: string | null;
  question?: string | null;
  variant?: "dive" | "create" | "default" | null;
  eta_s?: number | null;
}

export interface NormalizedAgentConfirmation {
  callId: string | null;
  title: string | null;
  subtitle: string | null;
  badge: string | null;
  partKey: string | null;
  partName: string | null;
  question: string | null;
  variant: "dive" | "create" | "default";
  etaSeconds: number | null;
}

export type VoiceResponseKind =
  | AskResponse["kind"]
  | "clarify"
  | "confirmation_required";

export type VoiceAskResponse = Omit<AskResponse, "kind" | "action"> & {
  kind: VoiceResponseKind;
  action?: VoiceNavigateAction | null;
  target_label?: string | null;
  navigate?: VoiceNavigatePayload | null;
  options?: string[] | null;
  resume?: boolean | null;
  confirmation_required?: AgentConfirmationRequired | boolean | null;
  call_id?: string | null;
  session_id?: string | null;
};

export interface ConfirmationDecisionWire {
  call_id: string;
  confirmed: boolean;
  payload?: Record<string, unknown> | null;
}

const DEFAULT_REPLIES: Record<VoiceNavigateAction, string> = {
  dive: "Sure, let me show you around!",
  back: "Going back to the previous chapter.",
  continue: "Continuing the lesson.",
  replay: "Replaying this chapter for you.",
  next: "Moving to the next chapter.",
  open: "Opening that part for you.",
  pause: "Paused. Let me know what you'd like to explore.",
};

const VALID_NAV_ACTIONS = new Set<string>([
  "dive",
  "back",
  "continue",
  "replay",
  "next",
  "open",
  "pause",
]);

const LOCAL_NAV_LEADING_PREFIXES = [
  "please ",
  "okay ",
  "ok ",
  "hey ",
  "can you ",
  "could you ",
  "can we ",
  "let's ",
  "lets ",
] as const;

const LOCAL_NAV_TRAILING_SUFFIXES = [" please", " now", " card"] as const;

const LOCAL_NAV_RE =
  /^(?:(?<continue>continue|resume|play(?: the video)?|keep playing|keep going|keep watching|carry on|weiter)|(?<back>go back(?: to (?:the )?(?:previous|last) (?:scene|chapter))?|back up|previous (?:scene|chapter)|zur[uü]ck)|(?<next>(?:go to (?:the )?)?next (?:chapter|scene)|skip (?:ahead|this chapter|to (?:the )?next (?:chapter|scene)))|(?<replay>replay(?: this(?: (?:scene|chapter))?)?|start this (?:scene|chapter) over|repeat that|say that again)|(?<pause>pause(?: the video)?|hold on|freeze)|(?<dive>(?:dive|zoom|go|jump|enter|take me) (?:in(?:to|side)?|deeper)(?: (?:the )?(?<diveTarget>[A-Za-z0-9-]+(?: [A-Za-z0-9-]+){0,7}))?)|(?<open>(?:open|show me|inspect|pull up|select) (?:the )?(?<openTarget>[A-Za-z0-9-]+(?: [A-Za-z0-9-]+){0,7})))$/i;

/** Per-lesson session fallback set when `/agent` returns 403 `adk_agent_disabled`, 404, or 5xx. */
const adkFallbackLessons = new Set<string>();
/** Per-lesson `session_id` returned by `/v1/lessons/{id}/agent` for confirmation roundtrips. */
const agentSessionIds = new Map<string, string>();

export function resetVoiceAgentSession(lessonId?: string): void {
  if (lessonId) {
    adkFallbackLessons.delete(lessonId);
    agentSessionIds.delete(lessonId);
    return;
  }
  adkFallbackLessons.clear();
  agentSessionIds.clear();
}

export function isAdkFallbackActive(lessonId: string): boolean {
  return adkFallbackLessons.has(lessonId);
}

export function getAgentSessionId(lessonId: string): string | null {
  return agentSessionIds.get(lessonId) ?? null;
}

function normalizeLocalNavInput(question: string): string {
  let normalized = question
    .trim()
    .split(/\s+/)
    .join(" ")
    .slice(0, 200);
  let end = normalized.length;
  while (end > 0 && ".!? ".includes(normalized[end - 1])) {
    end -= 1;
  }
  normalized = normalized.slice(0, end).trim();
  for (let i = 0; i < 3 && normalized; i++) {
    const lower = normalized.toLowerCase();
    let stripped = false;
    for (const prefix of LOCAL_NAV_LEADING_PREFIXES) {
      if (lower.startsWith(prefix)) {
        normalized = normalized.slice(prefix.length).trimStart();
        stripped = true;
        break;
      }
    }
    if (!stripped) break;
  }
  const lower = normalized.toLowerCase();
  for (const suffix of LOCAL_NAV_TRAILING_SUFFIXES) {
    if (lower.endsWith(suffix)) {
      normalized = normalized.slice(0, -suffix.length).trimEnd();
      break;
    }
  }
  return normalized;
}

/**
 * Extracts a normalized `VoiceNavigatePayload` from an API response (supporting
 * structured `response.navigate` as well as `/agent` top-level `action` + `target_label`).
 */
export function extractNavigatePayload(
  response: VoiceAskResponse
): VoiceNavigatePayload | null {
  if (response.kind !== "navigate") return null;
  if (response.navigate && VALID_NAV_ACTIONS.has(response.navigate.action)) {
    return {
      action: response.navigate.action,
      target: response.navigate.target ?? response.part_key ?? null,
      label: response.navigate.label ?? response.target_label ?? null,
    };
  }
  if (response.action && VALID_NAV_ACTIONS.has(response.action)) {
    return {
      action: response.action,
      target: response.part_key ?? null,
      label: response.target_label ?? null,
    };
  }
  return null;
}

/**
 * Extracts normalized ADK tool-confirmation metadata when `/v1/lessons/{id}/agent`
 * returns `kind: "confirmation_required"` or `confirmation_required: true | {...}`.
 */
export function extractConfirmationRequired(
  response: VoiceAskResponse
): NormalizedAgentConfirmation | null {
  if (
    response.kind !== "confirmation_required" &&
    !response.confirmation_required
  ) {
    return null;
  }

  const detail =
    typeof response.confirmation_required === "object" &&
    response.confirmation_required !== null
      ? response.confirmation_required
      : null;

  const rawVariant = detail?.variant;
  const variant: "dive" | "create" | "default" =
    rawVariant === "dive" || rawVariant === "create" || rawVariant === "default"
      ? rawVariant
      : "create";

  return {
    callId: detail?.call_id?.trim() || response.call_id?.trim() || null,
    title: detail?.title?.trim() || detail?.hint?.trim() || null,
    subtitle: detail?.subtitle?.trim() || null,
    badge: detail?.badge?.trim() || response.target_label?.trim() || null,
    partKey: detail?.part_key?.trim() || response.part_key?.trim() || null,
    partName: detail?.part_name?.trim() || null,
    question: detail?.question?.trim() || null,
    variant,
    etaSeconds:
      typeof detail?.eta_s === "number"
        ? detail.eta_s
        : typeof response.eta_s === "number"
          ? response.eta_s
          : null,
  };
}

/**
 * Extracts up to 3 cleaned option labels from a `kind: "clarify"` agent reply.
 */
export function extractClarifyOptions(response: VoiceAskResponse): string[] {
  if (response.kind !== "clarify" || !Array.isArray(response.options)) {
    return [];
  }
  return response.options
    .map((opt) => (typeof opt === "string" ? opt.trim() : ""))
    .filter((opt) => opt.length > 0)
    .slice(0, 3);
}

/**
 * Formats clarify options as readable inline text so InfoCard/VoiceLayer displays them
 * without requiring chip UI changes.
 */
export function formatClarifyOptionsText(
  options: readonly string[] | null | undefined
): string | null {
  if (!options || options.length === 0) return null;
  const cleaned = options
    .map((opt) => opt.trim())
    .filter((opt) => opt.length > 0)
    .slice(0, 3);
  if (cleaned.length === 0) return null;
  return cleaned.map((opt, idx) => `${idx + 1}. ${opt}`).join(" · ");
}

/**
 * Returns true when the voice layer should stay in hands-free listening mode after speaking
 * the agent reply (including `clarify`, so the learner's next spoken turn resolves it on the same session).
 */
export function shouldKeepListeningAfterReply(
  response: VoiceAskResponse
): boolean {
  if (
    response.kind === "clarify" ||
    response.kind === "answer" ||
    response.kind === "chit_chat" ||
    response.kind === "select_part"
  ) {
    return true;
  }
  if (response.kind === "navigate") {
    const nav = extractNavigatePayload(response);
    return nav?.action === "pause";
  }
  return false;
}

/**
 * Returns true when the lesson should automatically resume playback after speaking this reply
 * (e.g. a direct background dive-in `render_offer` with `resume: true`).
 */
export function shouldResumeLessonAfterReply(
  response: VoiceAskResponse
): boolean {
  if (response.resume === true) return true;
  return response.kind === "render_offer";
}

/**
 * Normalizes a `/v1/lessons/{id}/agent` reply so `clarify` replies always surface
 * their options as readable `deeper_text` and `render_offer` replies expose `resume: true`.
 */
export function normalizeAgentReply(data: VoiceAskResponse): VoiceAskResponse {
  if (data.kind === "render_offer") {
    return {
      ...data,
      resume: data.resume ?? true,
    };
  }
  if (data.kind !== "clarify") {
    return data;
  }
  const options = extractClarifyOptions(data);
  const deeperText =
    data.deeper_text?.trim() || formatClarifyOptionsText(options);
  return {
    ...data,
    options: options.length > 0 ? options : data.options ?? null,
    deeper_text: deeperText,
  };
}

/**
 * Deterministic local parser used in offline/fixture mode so `"dive into D2"`,
 * `"dive into the tricuspid valve"`, `"open D4"`, `"go back"`, `"continue"`,
 * `"replay this chapter"`, `"next chapter"`, and `"pause"` work seamlessly
 * without a running API server.
 */
export function parseLocalVoiceCommand(
  question: string,
  badges: readonly ActiveDiveBadge[] = getActiveDiveBadges().badges,
  scene: Scene | null = null
): VoiceAskResponse | null {
  const effectiveBadges =
    badges.length > 0 ? badges : getActiveDiveBadges().badges;
  const normalized = normalizeLocalNavInput(question);
  if (!normalized) return null;
  const m = LOCAL_NAV_RE.exec(normalized);
  if (!m?.groups) return null;

  const actions: VoiceNavigateAction[] = [
    "continue",
    "back",
    "next",
    "replay",
    "pause",
    "dive",
    "open",
  ];

  for (const action of actions) {
    if (!m.groups[action]) continue;

    if (action === "open") {
      const rawTarget = (m.groups.openTarget || "").trim();
      if (/\b(?:how|why|what|when|where|who)\b/i.test(rawTarget)) {
        return null;
      }
      const matched =
        resolveBadgeTarget(rawTarget, effectiveBadges) ??
        resolveBadgeTarget(question, effectiveBadges);
      const label = matched?.label ?? extractBadgeLabel(rawTarget) ?? null;
      const target = matched?.partKey ?? null;
      if (!target && !label) return null;
      return {
        kind: "navigate",
        text: matched
          ? `Opening ${matched.name} for you.`
          : DEFAULT_REPLIES.open,
        audio_url: null,
        part_key: target,
        action: "open",
        target_label: label,
        navigate: { action: "open", target, label },
        offer_explainer: false,
        sources: [],
      };
    }

    if (action === "dive") {
      const rawTarget = (m.groups.diveTarget || "").trim();
      const matched =
        resolveBadgeTarget(rawTarget, effectiveBadges) ??
        resolveBadgeTarget(question, effectiveBadges) ??
        (scene?.dive_into
          ? effectiveBadges.find((b) => b.partKey === scene.dive_into) ?? null
          : null);
      const target = matched?.partKey ?? scene?.dive_into ?? null;
      const label =
        matched?.label ??
        extractBadgeLabel(rawTarget) ??
        extractBadgeLabel(question) ??
        null;
      return {
        kind: "navigate",
        text: DEFAULT_REPLIES.dive,
        audio_url: null,
        part_key: target,
        action: "dive",
        target_label: label,
        navigate: { action: "dive", target, label },
        offer_explainer: false,
        sources: [],
      };
    }

    return {
      kind: "navigate",
      text: DEFAULT_REPLIES[action],
      audio_url: null,
      part_key: null,
      action,
      navigate: { action, target: null, label: null },
      offer_explainer: false,
      sources: [],
    };
  }

  return null;
}

export function buildAgentBadgesMap(
  badges: readonly ActiveDiveBadge[] = getActiveDiveBadges().badges
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const badge of badges) {
    const label = badge.label?.trim();
    const partKey = badge.partKey?.trim();
    if (label && partKey) {
      map[label] = partKey;
    }
  }
  return map;
}

function shouldFallbackToAskOnError(err: unknown): boolean {
  if (!(err instanceof ApiClientError)) return false;
  if (err.status === 404) return true;
  if (err.status >= 500 && err.status < 600) return true;
  if (err.status === 403 && err.code === "adk_agent_disabled") return true;
  return false;
}

async function postAgentTurn(
  lessonId: string,
  payload: Record<string, unknown>,
  explicitSessionId?: string | null
): Promise<VoiceAskResponse> {
  const baseUrl = (getApiBaseUrl() ?? "").replace(/\/+$/, "");
  const token = await getAccessToken();
  const sessionId =
    explicitSessionId?.trim() || agentSessionIds.get(lessonId) || null;

  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (sessionId) {
    headers["X-Session-Id"] = sessionId;
  }

  const response = await fetch(
    `${baseUrl}/v1/lessons/${encodeURIComponent(lessonId)}/agent`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    }
  );

  if (!response.ok) {
    let errBody: ApiErrorResponse | null = null;
    try {
      errBody = (await response.json()) as ApiErrorResponse;
    } catch {
      // Non-JSON error body
    }
    throw new ApiClientError(
      errBody?.error?.message ?? `Agent request failed (${response.status})`,
      {
        code: errBody?.error?.code ?? `http_${response.status}`,
        status: response.status,
        requestId: errBody?.request_id,
      }
    );
  }

  const data = normalizeAgentReply((await response.json()) as VoiceAskResponse);
  if (data.session_id) {
    agentSessionIds.set(lessonId, data.session_id);
  }
  return data;
}

/**
 * Sends a voice/typed utterance through the Google ADK Lesson Assistant (#102):
 * - Calls `POST /v1/lessons/{id}/agent` first with `{ question, scene_idx, t, part_key, badges }`.
 * - On `403 adk_agent_disabled`, `404`, or `5xx`, remembers fallback for that session and
 *   calls `POST /v1/lessons/{id}/ask`.
 * - In offline fixture mode, parses local navigation commands first and falls back to fixture `askLesson`.
 */
export async function askVoiceAgent(
  lessonId: string,
  body: AskRequest,
  options: {
    badges: readonly ActiveDiveBadge[];
    scene: Scene | null;
  }
): Promise<VoiceAskResponse> {
  const effectiveBadges =
    options.badges.length > 0 ? options.badges : getActiveDiveBadges().badges;
  const cleanAskBody: AskRequest = {
    question: body.question,
    scene_idx: body.scene_idx,
    t: body.t,
    part_key: body.part_key ?? null,
  };

  if (isFixtureMode()) {
    const localNav = parseLocalVoiceCommand(
      cleanAskBody.question,
      effectiveBadges,
      options.scene
    );
    if (localNav) {
      return localNav;
    }
    return (await askLesson(lessonId, cleanAskBody)) as VoiceAskResponse;
  }

  if (!adkFallbackLessons.has(lessonId)) {
    const badgesMap = buildAgentBadgesMap(effectiveBadges);
    const agentPayload: Record<string, unknown> = {
      question: cleanAskBody.question,
      scene_idx: cleanAskBody.scene_idx ?? 0,
      t: cleanAskBody.t ?? 0,
      part_key: cleanAskBody.part_key ?? null,
      ...(Object.keys(badgesMap).length > 0 ? { badges: badgesMap } : {}),
    };

    try {
      return await postAgentTurn(lessonId, agentPayload);
    } catch (err) {
      if (!shouldFallbackToAskOnError(err)) {
        throw err;
      }
      adkFallbackLessons.add(lessonId);
    }
  }

  return (await askLesson(lessonId, cleanAskBody)) as VoiceAskResponse;
}

/**
 * Resumes an ADK `confirmation_required` turn on the same session (`POST /v1/lessons/{id}/agent`)
 * with `{ confirmation: { call_id, confirmed } }`.
 */
export async function submitAgentConfirmation(
  lessonId: string,
  options: {
    callId: string;
    confirmed: boolean;
    sceneIdx: number;
    t: number;
    partKey?: string | null;
    badges?: readonly ActiveDiveBadge[];
    sessionId?: string | null;
    payload?: Record<string, unknown> | null;
  }
): Promise<VoiceAskResponse> {
  const effectiveBadges =
    options.badges && options.badges.length > 0
      ? options.badges
      : getActiveDiveBadges().badges;
  const badgesMap = buildAgentBadgesMap(effectiveBadges);
  const confirmation: ConfirmationDecisionWire = {
    call_id: options.callId,
    confirmed: options.confirmed,
    ...(options.payload ? { payload: options.payload } : {}),
  };

  const agentPayload: Record<string, unknown> = {
    scene_idx: options.sceneIdx,
    t: options.t,
    part_key: options.partKey ?? null,
    ...(Object.keys(badgesMap).length > 0 ? { badges: badgesMap } : {}),
    confirmation,
  };

  return postAgentTurn(lessonId, agentPayload, options.sessionId);
}
