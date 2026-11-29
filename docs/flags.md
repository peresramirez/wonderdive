# Flags: risks, limits, rules, and feature flags

Severity: 🔴 can break a live demo · 🟠 needs a workaround · 🟢 good to know.

## 1. Service limits (measured)
| | Limit / risk | How Wonderdive handles it |
|---|---|---|
| 🔴 | **F13 key expires** Mon 30 Nov 12:57 (48 h hackathon keys) | Cache every generated SVG in Storage; 3 featured > 3 min demos (`solar-system`, `dinosaurs`, `heart`) + 2 legacy demos pre-bundled in `apps/web/fixtures/demo/`; rotate to a fresh key for finals |
| 🟠 | **F13 allows 2 requests/s**, no streaming, one plate per request | Priority queue in `apps/api/app/jobs/lanes.py` + `services/f13` (550 ms spacing); early blocks get highest priority so `▶ Play` unlocks via the build-ahead ETA buffer |
| 🟠 | **F13 labelled drawings take 10–22 s** (diagrams 0.3–1.5 s) | Planner prefers fast diagrams for opening plates; prefetch while playing |
| 🟠 | **F13 takes text only** (no image input) | `content-analyst` (Gemini 4 multimodal) describes uploaded images/PDFs/audio in English words that `lesson-planner` turns into F13 requests |
| 🟠 | **Non-English F13 diagram requests** can return unlabelled drawings; `language` renames drawing parts | F13 prompts are always written in English; localized UI labels/narration/captions are generated for `EN`/`DE`/`ES`/`FR`/`PT` while animation code matches parts by normalized slug/id |
| 🟠 | **F13 rarely refuses** nonsense prompts | Validate kind, parts, and 2D bounding-box area after each draw |
| 🔴 | **Gradium: max 2 concurrent sessions per key** (TTS + STT count together) | 2-lane session pool (`apps/api/app/services/gradium/`) with retry/backoff; narration synthesized during build while live voice Q&A uses 1 STT + 1 TTS |
| 🟢 | **Gradium browser mic tokens** are region-bound and short-lived (~5 s) | `POST /v1/voice/token` mints a single-use token and returns the matching `ws_url` (`wss://eu.api.gradium.ai/api/speech/asr` default, configurable via `GRADIUM_REGION_HOST`); browser initializes mic + `AudioWorklet` before fetching the token so the WebSocket connects immediately |
| 🟢 | **Tavily** costs 1 credit per `basic`/`fast` search (`advanced` = 2); ~1–1.5 s latency | `basic`/`fast` by default; results cached per lesson and stored in `lesson_sources` |
| 🟠 | **Progressive build pacing** across `5–10+` units (scaled by complexity) | Build-ahead ETA gate unlocks `▶ Play` once ≥ 2–3 units (~30%) are ready and predicted remaining build stays ahead of playback; holds calmly in `"Building the next chapter… ~Ns"` if playback ever reaches the build edge |
| 🟠 | **Gemini sandboxes / images / video** require `v1beta`; cold Managed-Agent sandbox ~8 s | `apps/api/app/main.py` pre-warms a base image and warm spare at API startup (`start_prewarm_if_enabled`), hiding cold-start latency; clips (`FLAG_OMNI_CLIPS`) stay off by default |
| 🟢 | `gemini-4-hydrogen` rejects `thinking_level: "minimal"` | Use `thinking_level: "low"` |
| 🟠 | **FastAPI Cloud** WebSockets / long jobs & `uv.lock` image build | Progress flows over **Supabase Realtime** (`lesson:{id}` channel) + polling fallback (`GET /v1/lessons/{id}`, `GET /v1/lessons/{id}/explainers/{job_id}`). **Deploy note:** FastAPI Cloud's image build currently fails (`building_image_failed`) when `apps/api/uv.lock` is uploaded; keep `uv.lock` in git for local/CI reproducibility and deploy to FastAPI Cloud without `uv.lock`. |
| 🟠 | **Vercel** caps HTTP request bodies at **4.5 MB** | Uploads go directly from the browser to Supabase Storage via `POST /v1/uploads/sign` |
| 🟢 | **Supabase** anonymous auth + RLS | Anonymous sign-in enabled; RLS enforced on all 13 `public.*` tables (`supabase/migrations/`) |

## 2. Hackathon partner scope
| | Requirement | Status |
|---|---|---|
| 🔴 | **Track: F13** (Espresso API) | Every vector plate with named parts is drawn by F13 (`apps/api/app/services/f13/`) |
| 🔴 | **4 partner technologies** | **Google DeepMind** (Gemini 4 + Managed-Agent sandboxes + ADK 2.0), **Gradium** (locked-voice TTS + live STT), **Tavily** (grounded research + "Learn more" links), and **Aikido** (repo security scan). All four are load-bearing. |
| 🔴 | Public repo, README, API docs, 2-min video, built at the hackathon | `README.md`, `docs/`, `/pitch` deck, and 3 ≥ 2 min demos ready |
| 🟠 | Gemini side challenge: Gemini in the live core path, clean git history, zero exposed keys | Pre-commit/pre-push hooks + CI Gitleaks + canary Next.js bundle scan |
| 🟢 | Aikido "Most Secure Build" side challenge | CI CodeQL + Bandit + `npm audit` + `pip-audit` + Aikido full repo scan |

## 3. Security & privacy summary
- **Animation code** written by Gemini passes three layers: static AST screening → pre-warmed Google DeepMind Managed-Agent Linux sandbox (zero secrets) → browser `<iframe sandbox="allow-scripts">` (opaque origin, `default-src 'none'`, no network).
- **Untrusted inputs** (PDF/image/audio uploads, voice transcripts, typed wishes, quiz answers, nicknames, Tavily extracts, F13 SVGs) are strictly framed as data, schema-validated (`extra="forbid"`), and sanitized before rendering.
- **Points & leaderboards** are server-authoritative: only `apps/api` writes `points_ledger` via `service_role`; RLS blocks client writes. Shared-lesson visitors join anonymously with a moderated display name (no email required).
- **Voice ephemerality & graceful fallback**: microphone audio streams directly to Gradium STT via a single-use token and is never recorded or stored. No microphone opens on page load or on hover in Kid mode; if mic permission is denied or unanswered, the lesson still plays normally and **`🎙 Talk to AI`** falls back cleanly to typing. `GEMINI_STORE=false` is enforced by default.
- Full control matrix & rate limits: [`SECURITY.md`](../SECURITY.md).

## 4. Feature flags & runtime config

### How flags work
- Server flags live as environment variables read by `apps/api` (`apps/api/app/core/config.py`, `apps/api/app/routers/demo.py`, `apps/api/app/agents/lesson_assistant/flags.py`).
- The browser **never** reads `NEXT_PUBLIC_FLAG_*` env vars (CI enforces that only `NEXT_PUBLIC_API_BASE_URL`, `NEXT_PUBLIC_SUPABASE_URL`, and `NEXT_PUBLIC_SUPABASE_ANON_KEY` exist in `apps/web`). Instead, `apps/web/lib/flags.ts` fetches the active flags from `GET /v1/health` (and defaults all core flags on in offline fixture mode).

### Core flags (`apps/api/app/core/config.py`, reported by `GET /v1/health`)

| Flag | Default | When off |
|---|---|---|
| `FLAG_PROGRESSIVE_PLAYBACK` | `true` | Wait for the whole lesson before playing instead of unlocking Play via the build-ahead ETA buffer |
| `FLAG_UPLOADS` | `true` | Text prompt only (hides file attachments) |
| `FLAG_UPLOAD_AUDIO` | `true` | Images + PDF uploads only |
| `FLAG_VOICE_AGENT` | `true` | Typed questions only; `POST /v1/voice/token` returns `503 voice_disabled` |
| `FLAG_HOVER_LISTEN` | `true` | Manual `🎙 Talk to AI` / click-to-ask instead of hover-triggered listening |
| `FLAG_PART_EXPLAINER` | `true` | Prepared notes only; explainer creation endpoints return `403 feature_disabled` |
| `FLAG_REMOTE_SANDBOX` | `true` | Fail-closed: skips Google DeepMind Managed-Agent sandbox and drops unverified animation code from published lessons (falls back cleanly to built-in draw-on) |
| `FLAG_QUIZ` | `true` | Disables checkpoints (`403` on quiz submission) |
| `FLAG_POINTS` | `true` | Grading works without awarding XP (`points_delta = 0`) |
| `FLAG_SHARE` | `true` | Disables share-link creation and `/play/{slug}/join` |
| `FLAG_LEADERBOARD` | `true` | Disables leaderboard queries and Realtime leaderboard broadcasts |
| `FLAG_OMNI_CLIPS` | `false` | Cut-out F13 vector style only (skips slow ~30 s Omni video clips) |
| `FLAG_PHOTO_REVEAL` | `true` | Disables F13 `photo: true` wipe reveal |
| `FLAG_GAME_HUD` | `true` | Plain player chrome without XP/streak/scale HUD |
| `FLAG_RESEARCH` | `true` | Gemini-only planning & answers with no Tavily search or "Learn more" links |

### Router-specific flags & runtime knobs

| Env var | Default | Behaviour |
|---|---|---|
| `FLAG_DEMO_CACHE` | *(unset)* | **Unset**: explicit `/lesson/demo-solar-system`, `demo-dinosaurs`, `demo-heart` (plus `demo-volcano`, `demo-photosynthesis`) and `POST /v1/demo/start {"demo": ...}` are served from cached bundles with per-user live dive-in overlays. **`on`**: also aliases `/lesson/heart` to `demo-heart` and enables anonymous stage auth fallback if Supabase is unreachable. **`off`**: disables all demo endpoints (`403`/`404`). |
| `FLAG_ADK_AGENT` | `off` locally · **`on` in production** | **`on` (production):** voice turns route to `POST /v1/lessons/{lesson_id}/agent` — deterministic fast path (~10–35 ms, zero model calls) handles unambiguous navigation, prepared `D1..Dn` doors, and prepared part notes; STT mishearings, `EN`/`ES`/`DE` dive phrases, open questions, and ambiguous turns run the bounded Google ADK 2.0 `LessonAssistant` on `GEMINI_MODEL_AGENT` (~0.7 s p50, `max_llm_calls=3`, 6 tools including `ask_clarification` and direct `create_dive_in`, plus in-process `/ask` fallback on timeout/error). **`off`:** `/agent` returns `403 adk_agent_disabled` and the web client falls back automatically to `POST /v1/lessons/{lesson_id}/ask`. |
| `GEMINI_MODEL_AGENT` | `gemini-3.1-flash-lite` | Voice-agent-only Gemini model used by `LessonAssistant` (isolated from `GEMINI_MODEL_LIVE` so voice turns stay sub-second while keeping 90%+ tool-routing accuracy). |
| `AGENT_MODEL_TIMEOUT_S` / `AGENT_TURN_TIMEOUT_S` | `6.0` / `8.0` | Per-model-call and per-turn asyncio budgets in `/agent` before in-process `/ask` fallback (`HttpOptions.timeout` clamped to `>= 10,000 ms` per Gemini server minimum). |
| `GRADIUM_REGION_HOST` | `eu.api.gradium.ai` | Region host used both for minting single-use STT tokens and returning `ws_url` (`wss://<host>/api/speech/asr`). |
| `GEMINI_STORE` | `false` | Keeps Gemini model retention disabled for learner content. |
| `LOG_HASH_SECRET` | *(ephemeral 32-byte key)* | Server HMAC-SHA256 key for 12-hex `user` hashes in structured interaction logs ([logging.md](logging.md)). |
| `LOG_LEVEL` | `INFO` | Controls structured JSON log verbosity (`DEBUG`, `INFO`, `WARNING`, `ERROR`); see [logging.md](logging.md). |
