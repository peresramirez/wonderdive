/**
 * Wonderdive API & Realtime contract types (`web ↔ FastAPI`).
 *
 * Source of truth: hand-written to mirror `apps/api/app/models/` and `docs/api.md`
 * 1-for-1 (validated against the same JSON fixtures in `apps/api/tests/test_models.py`,
 * since the API skeleton in #1 lands in parallel before OpenAPI export exists).
 */

export type Audience = "kid" | "teen" | "adult";
export type VisualStyle = "cutout" | "clips" | "photo";
export type LessonStatus = "queued" | "building" | "ready" | "failed";
export type SegmentStatus = "queued" | "building" | "ready" | "failed";
export type JobStatus = "queued" | "running" | "ready" | "failed";
export type ShareVisibility = "private" | "unlisted" | "public";
export type UploadKind = "image" | "pdf" | "audio";

export type AllowedUploadMime =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "application/pdf"
  | "audio/mpeg"
  | "audio/mp3"
  | "audio/wav"
  | "audio/x-wav"
  | "audio/webm"
  | "audio/ogg";

export type AllowedGeminiModel =
  | "gemini-4-hydrogen"
  | "gemini-4-argon"
  | "gemini-4-carbon"
  | "gemini-4-neon";

// ── Errors & Health ──────────────────────────────────────────────────────────

export interface ErrorDetail {
  code: string;
  message: string;
}

export interface ApiErrorResponse {
  error: ErrorDetail;
  request_id?: string | null;
  timings?: Record<string, unknown> | null;
}

export interface ServiceConfigured {
  f13: boolean;
  gemini: boolean;
  gradium: boolean;
  tavily: boolean;
  supabase: boolean;
}

export interface HealthResponse {
  ok: boolean;
  version: string;
  versions?: Record<string, string>;
  flags: Record<string, boolean>;
  configured: ServiceConfigured;
}

// ── Sources & Uploads ────────────────────────────────────────────────────────

export interface SourceRef {
  id?: string | null;
  title: string;
  url: string;
  snippet?: string | null;
  domain?: string | null;
  used_for?: string | null;
}

export interface UploadSignRequest {
  filename: string;
  mime: AllowedUploadMime;
  bytes: number;
}

export interface UploadSignResponse {
  upload_id: string;
  signed_url: string;
  path: string;
  expires_in?: number | null;
}

// ── Lessons, Scenes, Segments, Parts, Checkpoints ────────────────────────────

export type CameraHold = "full" | "part" | "tight";
export type CheckpointKind = "multiple_choice" | "short_answer";

export interface CaptionWord {
  w: string;
  /** Offset in milliseconds from segment start. */
  t: number;
  /** Optional word duration in milliseconds. */
  d?: number | null;
}

export interface CameraSpec {
  hold: CameraHold;
  /** Target part anchor, e.g. `"part:left-ventricle"`. */
  push_to?: string | null;
  dive_at_end: boolean;
  zoom?: number | null;
}

export interface PartHighlight {
  part: string;
  /** Offset in milliseconds from segment start. */
  at: number;
  duration_ms?: number | null;
}

export interface SegmentManifest {
  /** Stable segment identifier (e.g. `"seg-3"`), referenced by `placement.after_segment_id`. */
  id?: string | null;
  idx: number;
  /** 0-based index into `lesson.scenes`. */
  scene: number;
  start_ms: number;
  duration_ms: number;
  status: SegmentStatus;
  narration: string;
  /** Browser-loadable URL to the scene SVG. */
  svg: string;
  /** Browser-loadable URL to the segment narration audio. */
  audio?: string | null;
  captions: CaptionWord[];
  camera: CameraSpec;
  /** Optional URL to animation JS module/script. */
  animation?: string | null;
  /** Optional inline sandbox animation JS function body. */
  animation_code?: string | null;
  highlights: PartHighlight[];
}

export interface ScenePart {
  part_key: string;
  scene_idx: number;
  name: string;
  note: string;
  note_audio_url?: string | null;
  has_explainer?: boolean;
}

export interface Scene {
  idx: number;
  title: string;
  f13_request: string;
  svg_url?: string | null;
  scale?: string | null;
  dive_into?: string | null;
  narration?: string | null;
  audio_url?: string | null;
  animation_code?: string | null;
  parts: ScenePart[];
}

export interface QuizReplay {
  scene_idx: number;
  segment_idx?: number | null;
  /** Playback timestamp in seconds to rewind to. */
  t: number;
}

export interface Checkpoint {
  quiz_id: string;
  after_scene: number;
  after_segment: number;
  about_scene: number;
  kind: CheckpointKind;
  question: string;
  options: string[];
  points: number;
  replay?: QuizReplay | null;
}

export interface LessonCreateRequest {
  prompt: string;
  upload_ids?: string[];
  audience?: Audience;
  style?: VisualStyle;
  language?: string;
}

export interface LessonCreateResponse {
  lesson_id: string;
  job_id: string;
  status?: JobStatus;
}

export interface Lesson {
  id: string;
  title: string;
  prompt: string;
  audience: Audience;
  style: VisualStyle;
  language: string;
  status: LessonStatus;
  visibility: ShareVisibility;
  share_slug?: string | null;
  outro?: string | null;
  scenes: Scene[];
  segments: SegmentManifest[];
  parts: ScenePart[];
  checkpoints: Checkpoint[];
  sources: SourceRef[];
}

export type LessonResponse = Lesson;

// ── Ask (Voice & Typed Q&A + Background Bonus Render Offer) ──────────────────

export const RENDER_OFFER_TEXT =
  "That is an interesting question! Let me draw that for you. Let us keep watching meanwhile.";

export type AskResponseKind =
  | "answer"
  | "select_part"
  | "navigate"
  | "chit_chat"
  | "render_offer"
  | "clarify";

export type AgentResponseKind = AskResponseKind | "confirmation_required";

export type NavigateAction = "continue" | "back" | "dive" | "replay";

export interface AskRequest {
  question: string;
  scene_idx?: number;
  t?: number;
  part_key?: string | null;
}

export interface AskResponse {
  kind: AskResponseKind;
  text: string;
  deeper_text?: string | null;
  audio_url?: string | null;
  part_key?: string | null;
  action?: NavigateAction | null;
  offer_explainer: boolean;
  /** When true (e.g. after starting a new dive-in), resume lesson playback after speaking the reply. */
  resume?: boolean | null;
  /** Background bonus-level job ID when `kind === "render_offer"`. */
  job_id?: string | null;
  /** Estimated seconds until `explainer.ready` when `kind === "render_offer"`. */
  eta_s?: number | null;
  /** Short clarifying option labels (up to 3) when `kind === "clarify"`. */
  options?: string[] | null;
  sources: SourceRef[];
}

// ── Voice Token & Short TTS ──────────────────────────────────────────────────

export interface VoiceTokenRequest {
  lesson_id?: string | null;
}

export interface VoiceTokenResponse {
  token: string;
  expires_at: string;
  ws_url?: string | null;
}

export interface TtsRequest {
  text: string;
  voice?: string | null;
  audience?: Audience | null;
}

// ── Sandbox Animation & On-Demand Explainer ──────────────────────────────────

export interface ViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AnimPart {
  id: number;
  name: string;
  box: ViewBox;
  part_key?: string | null;
  cx?: number | null;
  cy?: number | null;
}

export interface AnimatePrevious {
  code: string;
  error: string;
}

export interface AnimateRequest {
  wish: string;
  scene_id?: string | null;
  lesson_id?: string | null;
  parts?: AnimPart[] | null;
  viewBox?: ViewBox | null;
  model?: AllowedGeminiModel | null;
  previous?: AnimatePrevious | null;
}

export interface AnimateTimings {
  gemini_ms: number;
  server_ms: number;
  sandbox_ms?: number | null;
  attempts: number[];
}

export interface AnimateResponse {
  code: string;
  summary: string;
  model?: AllowedGeminiModel | string | null;
  lines: number;
  verified?: boolean;
  timings: AnimateTimings;
}

export interface ExplainerCreateRequest {
  question?: string | null;
}

export interface ExplainerCreateResponse {
  job_id: string;
  lesson_id?: string | null;
  part_key?: string | null;
  status?: JobStatus;
}

// ── Quiz & Points ────────────────────────────────────────────────────────────

export interface QuizAnswerRequest {
  quiz_id?: string | null;
  attempt_id?: string | null;
  answer: string;
  ms?: number;
}

export interface QuizAnswerResponse {
  quiz_id?: string | null;
  correct: boolean;
  feedback: string;
  points_delta: number;
  total_points?: number | null;
  streak?: number | null;
  replay?: QuizReplay | null;
}

export interface PointsEntry {
  id?: string | null;
  lesson_id: string;
  delta: number;
  reason: string;
  created_at?: string | null;
}

export interface PointsResponse {
  total: number;
  streak: number;
  recent: PointsEntry[];
}

// ── Share, Play Join & Leaderboard ───────────────────────────────────────────

export interface ShareRequest {
  visibility?: ShareVisibility;
}

export interface ShareResponse {
  url: string;
  slug: string;
  visibility: ShareVisibility;
}

export interface PlayJoinRequest {
  display_name: string;
}

export interface PlayerInfo {
  user_id: string;
  display_name: string;
  points: number;
  streak: number;
  joined_at?: string | null;
}

export interface PlayJoinResponse {
  lesson_id: string;
  player: PlayerInfo;
}

export interface LeaderboardEntry {
  rank: number;
  user_id?: string | null;
  name: string;
  points: number;
  streak: number;
  is_me?: boolean;
}

export interface LeaderboardResponse {
  lesson_id?: string | null;
  players: LeaderboardEntry[];
  me?: LeaderboardEntry | null;
}

// ── Realtime Events (`lesson:{id}` channel & fixture replay) ─────────────────

export type ExplainerSource = "question" | "part";

export interface ExplainerPlacement {
  /** Scene-boundary segment ID to insert after (`null` when `at_end` is `true`). */
  after_segment_id: string | null;
  at_end: boolean;
  reason: string;
}

export interface BaseRealtimeEvent {
  /** Offset in ms from subscription start when replaying `events-heart.json`. */
  at_ms?: number | null;
}

export interface JobProgressEvent extends BaseRealtimeEvent {
  type: "job.progress";
  job_id?: string | null;
  stage: string;
  pct: number;
  message: string;
}

export interface StoryReadyEvent extends BaseRealtimeEvent {
  type: "story.ready";
  title?: string | null;
  segments: number;
  scenes?: number | null;
}

export interface SegmentBuildingEvent extends BaseRealtimeEvent {
  type: "segment.building";
  idx: number;
  scene?: number | null;
}

export interface SegmentReadyEvent extends BaseRealtimeEvent {
  type: "segment.ready";
  idx: number;
  manifest: SegmentManifest;
}

export interface SceneReadyEvent extends BaseRealtimeEvent {
  type: "scene.ready";
  idx: number;
  scene?: Scene | null;
}

export interface LessonReadyEvent extends BaseRealtimeEvent {
  type: "lesson.ready";
  lesson_id: string;
  duration_ms?: number | null;
  segments_count?: number | null;
}

export interface ExplainerReadyEvent extends BaseRealtimeEvent {
  type: "explainer.ready";
  lesson_id: string;
  job_id: string;
  source: ExplainerSource;
  part_key?: string | null;
  title: string;
  segments: SegmentManifest[];
  placement: ExplainerPlacement;
  sources?: SourceRef[];
}

export interface ExplainerFailedEvent extends BaseRealtimeEvent {
  type: "explainer.failed";
  lesson_id: string;
  job_id: string;
  message: string;
  sources: SourceRef[];
}

export interface LeaderboardUpdatedEvent extends BaseRealtimeEvent {
  type: "leaderboard.updated";
  lesson_id?: string | null;
  players: LeaderboardEntry[];
}

export interface JobFailedEvent extends BaseRealtimeEvent {
  type: "job.failed";
  job_id?: string | null;
  code: string;
  message: string;
}

export type RealtimeEvent =
  | JobProgressEvent
  | StoryReadyEvent
  | SegmentBuildingEvent
  | SegmentReadyEvent
  | SceneReadyEvent
  | LessonReadyEvent
  | ExplainerReadyEvent
  | ExplainerFailedEvent
  | LeaderboardUpdatedEvent
  | JobFailedEvent;

export type TimedRealtimeEvent = RealtimeEvent & { at_ms: number };

// ── Fixture Bundle Shapes (`apps/web/fixtures/*.json`) ───────────────────────

export interface CannedQuizResult {
  accepted_answers: string[];
  correct: QuizAnswerResponse;
  wrong: QuizAnswerResponse;
}

export interface AnswersFixture {
  lesson_id: string;
  select_part_prompt: AskResponse;
  render_offer: AskResponse;
  ask: Record<string, AskResponse>;
  quiz: Record<string, CannedQuizResult>;
}
