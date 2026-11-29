# API contract (web ↔ FastAPI)

Source of truth in code:
- **Python (Pydantic v2):** [`apps/api/app/models/`](../apps/api/app/models/__init__.py) and [`apps/api/app/agents/lesson_assistant/schemas.py`](../apps/api/app/agents/lesson_assistant/schemas.py)
- **TypeScript:** [`apps/web/lib/types.ts`](../apps/web/lib/types.ts) (hand-written 1-for-1 mirror, verified in `apps/api/tests/test_models.py`)
- **Cached demos & offline fixtures:** [`apps/web/fixtures/demo/`](../apps/web/fixtures/demo/) (3 featured: `solar-system`, `dinosaurs`, `heart`, plus `volcano`, `photosynthesis`) and [`apps/web/fixtures/`](../apps/web/fixtures/) (`lesson-heart.json`, `events-heart.json`, `answers.json`)

Base URL: `NEXT_PUBLIC_API_BASE_URL` (FastAPI Cloud; unset → web runs in offline fixture mode). All routes are mounted under `/v1`.
Auth: the web app sends the Supabase access token (`Authorization: Bearer <jwt>`, anonymous or signed-in); the API verifies it via `Depends(current_user)`. CORS allows only `WEB_ORIGINS`. Interactive OpenAPI docs are served at `/docs`.

All contract models enforce `extra="forbid"`. Errors always use `ApiErrorResponse` (with `X-Request-Id` header):
```json
{ "error": { "code": "f13_timeout", "message": "…" }, "request_id": "…" }
```

## Core HTTP endpoints

| Method & path | Request (`app.models`) → Response | Notes |
|---|---|---|
| `GET /v1/health` | → `HealthResponse { ok, version, flags, configured: { f13, gemini, gradium, tavily, supabase }, sandbox? }` | Booleans only (never secret values); includes `sandbox` warm-pool status when Gemini is configured |
| `POST /v1/uploads/sign` | `UploadSignRequest { filename, mime, bytes }` → `UploadSignResponse { upload_id, signed_url, path, expires_in? }` | Allowed MIME: `image/{png,jpeg,webp}` (≤ 10 MB), `application/pdf` (≤ 20 MB), `audio/{mpeg,mp3,wav,x-wav,webm,ogg}` (≤ 25 MB); browser uploads directly to Supabase Storage (Vercel caps bodies at 4.5 MB) |
| `POST /v1/lessons` | `LessonCreateRequest { prompt, upload_ids?: [], audience?: kid\|teen\|adult, style?: cutout\|clips\|photo, language?: "en"\|"de"\|"es"\|"fr"\|"pt" }` → `202 LessonCreateResponse { lesson_id, job_id, status }` | Accepts `topic` alias for `prompt`; starts progressive `build_lesson` (10+ blocks / 5–8 chapters, locked voice + style); progress over Supabase Realtime |
| `GET /v1/lessons/{lesson_id}` | → `Lesson { id, title, prompt, audience, style, language, status, visibility, share_slug?, outro?, presentation?, scenes[], segments[], parts[], checkpoints[], sources[] }` | Returns `SegmentManifest[]` ready so far with browser-loadable asset URLs; player appends new blocks from Realtime |
| `GET /v1/lessons/{lesson_id}/assets/{asset_path}` | → `SVG / WAV / JS` bytes | Private local asset fallback when Storage signed URLs are not used (`X-Content-Type-Options: nosniff`) |
| `POST /v1/lessons/{lesson_id}/ask` | `AskRequest { question, scene_idx?, t?, part_key? }` → `AskResponse { kind: answer\|select_part\|navigate\|chit_chat\|render_offer\|clarify, text, deeper_text?, audio_url?, part_key?, action?, offer_explainer, resume?, job_id?, eta_s?, options?, sources: SourceRef[] }` | Accepts `text` alias for `question`. Out-of-lesson questions start `build_explainer(source="question")` and return `kind: "render_offer"` while playback continues |
| `GET /v1/ask/audio/{audio_id}.wav` | → `audio/wav` | Serves cached/in-flight Gradium TTS clips produced by `/ask` |
| `POST /v1/lessons/{lesson_id}/agent` | `AgentTurnRequest { question?, scene_idx?, t?, part_key?, badges?, confirmation?: { call_id, confirmed, payload? } }` → `AgentTurnResponse { kind: answer\|select_part\|navigate\|chit_chat\|render_offer\|confirmation_required\|clarify, text, deeper_text?, audio_url?, part_key?, action?, target_label?, offer_explainer, resume, job_id?, eta_s?, sources[], options?, confirmation_required?, session_id? }` | **Primary voice-turn endpoint in production** (`FLAG_ADK_AGENT=on` in prod; `403 adk_agent_disabled` when off). Unambiguous commands (`pause`, `continue`, `next`, `back`, `replay`, `open`, prepared `D1..Dn` doors & prepared part notes) take the zero-model fast path (`X-Agent-Path: fast`, ~10–35 ms). STT mishearings, `EN`/`ES`/`DE` dive phrases, open questions, and ambiguous intents run the bounded Google ADK 2.0 `LessonAssistant` on `GEMINI_MODEL_AGENT` (`gemini-3.1-flash-lite`, ~0.7 s p50, `max_llm_calls=3`) with 6 tools including direct `create_dive_in` (`resume: true`) and `ask_clarification` (`kind: "clarify"`, up to 3 `options`). Falls back in-process to `/ask` on timeout/error. Returns `X-Agent-Path`, `X-Agent-Route` (`fast` \| `adk:answer\|navigate\|create\|clarify` \| `fallback_ask`), `X-First-Text-Ms`, and `X-Total-Ms` |
| `GET /v1/agent/audio/{audio_id}.wav` | → `audio/wav` | Serves cached/in-flight Gradium TTS clips produced by `/agent` |
| `POST /v1/voice/token` | `VoiceTokenRequest { lesson_id? }` → `VoiceTokenResponse { token, expires_at, ws_url }` | Issues a short-lived, single-use, region-pinned Gradium STT token (`Cache-Control: no-store`) + matching `ws_url` (`wss://<GRADIUM_REGION_HOST>/api/speech/asr`, default `eu.api.gradium.ai`) |
| `POST /v1/tts` | `TtsRequest { text, voice?, audience? }` → `audio/wav` | Short spoken answers only (`1..400` chars); returns `X-Audio-Duration` |
| `POST /v1/animate` | `AnimateRequest { wish, scene_id \| (parts + viewBox), lesson_id?, model?, previous?: { code, error } }` → `AnimateResponse { code, summary, model?, lines, verified, timings: { gemini_ms, server_ms, sandbox_ms?, attempts[] } }` | Static AST screen + Google DeepMind Managed-Agent sandbox verification before returning to the browser iframe |
| `POST /v1/lessons/{lesson_id}/parts/{part_key}/explainer` | `ExplainerCreateRequest { question? }` (optional `?scene_idx=&t=`) → `202 ExplainerCreateResponse { job_id, lesson_id?, part_key?, status }` | Starts `build_explainer(source="part")` bonus level; delivers segments via `explainer.ready` (or `explainer.failed`) |
| `POST /v1/lessons/{lesson_id}/explainer` | `AreaExplainerCreateRequest { area: { scene_id, bbox: [x, y, w, h] }, question?, scene_idx?, t? }` → `202 ExplainerCreateResponse` | Starts `build_explainer` for a user-drawn rectangular region in the scene SVG's `viewBox` coordinates |
| `GET /v1/lessons/{lesson_id}/explainers/{job_id}` | → `ExplainerStatusResponse { job_id, lesson_id, status, stage?, pct?, source?, part_key?, title?, placement?, segments[], sources[], error?, sandbox_error?, duration_ms?, timings }` | Polling fallback for bonus-level status, placement, and generated segments |
| `GET /v1/lessons/{lesson_id}/explainers/{job_id}/assets/{asset_name}` | → `SVG / WAV / JS` bytes | Serves cached or Storage-backed explainer assets (`nosniff`, `CSP: default-src 'none'`) |
| `POST /v1/quiz/{quiz_id}/answer` | `QuizAnswerRequest { answer, ms?, quiz_id?, attempt_id? }` → `QuizAnswerResponse { quiz_id?, correct, feedback, points_delta, total_points?, streak?, replay?: { scene_idx, segment_idx?, t } }` | Also mounted at `POST /v1/quiz/answer` (with `quiz_id` in body). `answer` capped at 80 chars, injection-screened; points written server-side only |
| `POST /v1/quiz/review` | `QuizReviewRequest { mistakes: [{ quiz_id, chosen_answer }] }` → `QuizReviewResponse { explanations: [{ quiz_id, explanation, cached }] }` | Authenticated + rate-limited (`20 rpm / 10 burst`) end-of-lesson mistake explanations (`quiz-master` `mode="explain"`, ≤ 60 words per missed quiz, cached per `(quiz_id, chosen_answer)`, falls back to stored explanation) |
| `GET /v1/me/points` | → `PointsResponse { total, streak, recent: [{ id?, lesson_id, delta, reason, created_at? }] }` | Summed from append-only `points_ledger` |
| `POST /v1/lessons/{lesson_id}/share` | `ShareRequest { visibility?: unlisted\|public\|private }` → `ShareResponse { url, slug, visibility }` | Creator only; share URL validated against `WEB_ORIGINS` |
| `POST /v1/play/{slug}/join` | `PlayJoinRequest { display_name }` → `PlayJoinResponse { lesson_id, player: { user_id, display_name, points, streak, joined_at? } }` | Anonymous-first visitor join (`1..24` chars, no control/`<`/`>`, profanity filter, max 100 players). Joined players open the full Field Guide `LessonShell` (`Playing as <name>`) with voice agent, private dive-ins, and quiz checkpoints |
| `GET /v1/lessons/{lesson_id}/leaderboard` | → `LeaderboardResponse { lesson_id?, players: [{ rank, user_id?, name, points, streak, is_me }], me? }` | Also served by slug at `GET /v1/play/{slug}/leaderboard`; shown on the `EndScreen` and `TopBar` menu (creator sees all, visitors top 10 + `me`) |

## Cached demo routes (`/v1/demo/*` and `/v1/lessons/demo-*`)

Implemented in [`apps/api/app/routers/demo.py`](../apps/api/app/routers/demo.py) for the 3 featured > 3 min stage demos (`solar-system`, `dinosaurs`, `heart` — plus legacy `volcano`, `photosynthesis`; see [demo.md](demo.md)):

| Method & path | Purpose | Notes |
|---|---|---|
| `GET /v1/demo/status` | Reports `FLAG_DEMO_CACHE` state, available demos, bundle sizes, and fallback recording readiness | Public health-style check (no secrets) |
| `POST /v1/demo/start` & `POST /v1/demo/lessons` | Starts a cached demo (`{"demo": "solar-system"\|"dinosaurs"\|"heart"\|"volcano"\|"photosynthesis"}`) → `202 LessonCreateResponse` | Returns `lesson_id: "demo-<name>"` (always available unless `FLAG_DEMO_CACHE=off`) |
| `GET /v1/demo/lesson`, `GET /v1/demo/events`, `GET /v1/demo/answers` | Returns cached `Lesson`, deterministic `RealtimeEvent[]`, or `AnswersFixture` (`?demo=solar-system\|dinosaurs\|heart\|volcano\|photosynthesis`) | Used for instant demo playback and verification |
| `POST /v1/demo/ask` | Prepared part Q&A + prepared dive-in hits (`< 10 ms`) or per-user live `build_explainer` for novel questions | Never mutates the on-disk bundle or other users' state |
| `POST /v1/demo/explainer` | Triggers prepared or live per-user dive-in for a demo lesson | Per-user sliding window: `6 / min`, burst `3` for live generation |
| `POST /v1/demo/quiz/{quiz_id}/answer` | Grades demo checkpoints and updates demo leaderboard | Also intercepts `/v1/quiz/{id}/answer` when `lesson_id` is a demo |
| `POST /v1/demo/share`, `POST /v1/demo/play/{slug}/join`, `GET /v1/demo/leaderboard` | Share & multiplayer leaderboard for `solar-system-demo`, `dinosaurs-demo`, `heart-demo` (and `volcano-demo`, `photosynthesis-demo`) | Persists to Supabase when configured, else per-process demo store |
| `GET /v1/demo/{demo_name}/assets/{asset_path}` & `GET /v1/demo/assets/{asset_path}` | Serves sanitized demo SVGs, 24 kbps MP3s, and animation code | Sets `X-Content-Type-Options: nosniff` and `CSP: default-src 'none'; style-src 'unsafe-inline'` on SVGs |
| `GET /v1/demo/recording` | Serves the Tier-4 recorded H.264 walkthrough (`apps/web/fixtures/demo/recording.mp4`) | Fallback when browser/audio is unavailable |
| Direct demo lesson aliases | `GET /v1/lessons/demo-{name}`, `/segments`, `/assets/*`, `/parts/{part_key}/explainer`, `/explainer`, `/explainers/{job_id}`, `/share`, `/leaderboard`, and `/v1/play/{name}-demo/*` | Plus bare `heart` alias when `FLAG_DEMO_CACHE=on`; merges per-user live dive-ins on read |

## Core nested shapes

- **`SegmentManifest`** (5–10 s progressive block, 0-based `idx` and `scene`, stable `id` for bonus-level placement):
  ```json
  {
    "id": "seg-1",
    "idx": 1,
    "scene": 1,
    "start_ms": 7498,
    "duration_ms": 8870,
    "status": "ready",
    "narration": "Four chambers and four one-way valves beat in rhythm…",
    "svg": "/v1/demo/heart/assets/scenes-1.svg",
    "audio": "/v1/demo/heart/assets/audio-seg-1.mp3",
    "captions": [{ "w": "Four", "t": 80, "d": 210 }],
    "camera": { "hold": "full", "push_to": "part:left-ventricle", "dive_at_end": true, "zoom": 1.22, "transition": "zoom_dive" },
    "animation": {
      "status": "verified",
      "model": "gemini-4-hydrogen",
      "sandbox_ms": 1180,
      "checks_passed": ["code_screen", "acorn_ast", "sandbox_vm_frames", "dom_verdict"]
    },
    "animation_code": "…",
    "highlights": [{ "part": "left-ventricle", "at": 6100, "duration_ms": 1600 }]
  }
  ```
- **`CameraSpec.transition`**: `"zoom_dive" | "step_reveal" | "morph" | "pan" | "fade"`. The player enforces a 2D-area guard (`> 4%` of stage) and automatically falls back from `zoom_dive` to `step_reveal` on equations, lines, or labels.
- **`LessonPresentationProfile`**: `{ voice_id, language, audience, visual_style }` — locked at lesson creation so every main segment, dive-in, bonus level, and spoken answer shares one voice and visual style.
- **`ScenePart`**: `{ part_key, scene_idx, name, note, note_audio_url?, has_explainer }`.
- **`Checkpoint`**: `{ quiz_id, after_scene, after_segment, about_scene, kind: "multiple_choice"|"short_answer", question, options[], points, replay?: { scene_idx, segment_idx?, t }, audio_url? }` (never exposes the answer key to the browser).
- **`SourceRef`**: `{ id?, title, url, snippet?, domain?, used_for? }` (`url` must be `http://` or `https://`).

## Realtime events (Supabase channel `lesson:{id}` — discriminated by `type`)

Every event carries `"type"` (and optional `"at_ms"` in fixture event logs for deterministic replay):
- `job.progress`: `{ type: "job.progress", job_id?, stage, pct, message }`
- `story.ready`: `{ type: "story.ready", title?, segments, scenes? }`
- `segment.building`: `{ type: "segment.building", idx, scene? }`
- `segment.ready`: `{ type: "segment.ready", idx, manifest: SegmentManifest }`
- `scene.ready`: `{ type: "scene.ready", idx, scene?: Scene }`
- `lesson.ready`: `{ type: "lesson.ready", lesson_id, duration_ms?, segments_count? }`
- `explainer.ready`: `{ type: "explainer.ready", lesson_id, job_id, source: "question"|"part", part_key?, title, segments: SegmentManifest[], placement: { after_segment_id: string|null, at_end: boolean, reason: string }, sources?: SourceRef[] }`
- `explainer.failed`: `{ type: "explainer.failed", lesson_id, job_id, message, sources: SourceRef[] }`
- `leaderboard.updated`: `{ type: "leaderboard.updated", lesson_id?, players: LeaderboardEntry[] }`
- `job.failed`: `{ type: "job.failed", job_id?, code, message }`

## Internal services (server-only, not HTTP)
`services/f13` (draw, see [`apps/api/app/services/f13/README.md`](../apps/api/app/services/f13/README.md)) ·
`services/gemini` (LLM roles, image, video, pre-warmed Managed-Agent sandbox) ·
`services/gradium` (2-lane TTS pool with word timings, single-use region-pinned STT token minting) ·
`services/supabase` (Postgres, signed Storage URLs, Realtime) ·
`services/tavily` (search, extract, crawl: research and learn-more links) ·
`agents/lesson_assistant` (Google ADK 2.0 voice assistant).
