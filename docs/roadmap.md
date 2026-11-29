# Roadmap: hackathon build log (Sat 16:00 → Sun 14:00)

> **Historical build plan (kept for reference):** All core waves below — progressive block builder, Field Guide lesson stage, cross-browser voice agent + ADK 2.0 option, on-demand dive-ins & bonus levels, quiz checkpoints + XP + leaderboard, 3 cached ≥ 2 min demos, `/pitch` deck, and full security hardening — are now implemented on `main`. See [`README.md`](../README.md) and [`docs/demo.md`](demo.md) for current live status.

Two workstreams. **A** = API + AI (FastAPI, skills, jobs, Supabase schema). **B** = web + player (Next.js, Field Guide stage, voice UI, quiz, leaderboard). Times are CET; the hack checkpoints are fixed.

```mermaid
gantt
  title Build plan (CET)
  dateFormat  YYYY-MM-DD HH:mm
  axisFormat  %a %H:%M
  section Foundations
  Docs, F13 client (done)               :done, d0, 2026-11-28 15:45, 30m
  Scaffold apps, accounts, first deploy :p0, 2026-11-28 16:15, 75m
  section Demo path
  Lesson pipeline (A) + player port (B) :p1, after p0, 3h30m
  Uploads, animation, hover + info card :p2, after p1, 2h
  Checkpoint demo path end to end       :milestone, m1, 2026-11-28 23:09, 0m
  section Must-haves
  Voice agent on hover                  :p3, 2026-11-28 23:00, 3h
  Quiz, points, share, leaderboard      :p4, 2026-11-29 02:00, 2h
  Bonus levels (part explainer job)     :p5, 2026-11-29 02:00, 3h
  Hardening, flags, demo lesson cached  :p6, 2026-11-29 05:00, 54m
  Freeze                                :milestone, m2, 2026-11-29 05:54, 0m
  section Story
  Video, deck, pitch, watch-test        :p7, 2026-11-29 05:54, 6h45m
  Submit                                :milestone, m3, 2026-11-29 12:39, 0m
```

## Phase 0 · Foundations (16:15–17:30)
- **User**: create the Supabase project (enable anonymous auth), the Vercel project, the FastAPI Cloud app; put
  secrets in FastAPI Cloud (`fastapi cloud env set --secret …`) and Vercel.
- A: `apps/api` FastAPI skeleton (`main.py`, `core/config` with flags, `/v1/health`), deploy with `fastapi deploy`;
  first Supabase migration (tables + RLS + leaderboard view, from [architecture.md](architecture.md) §8).
- B: `apps/web` Next.js skeleton, Supabase client, deploy to Vercel; port the sandbox runtime to `public/sandbox.html`.
- **Done when**: both deploys answer, `/v1/health` lists keys present and flags.

## Phase 1 · A lesson from a topic (17:30–21:00)
- A: port `labs/gemini-node/client.mjs` roles to Python; `services/tavily` + skill `researcher` (sources for the script); skills
  `storyboard`, `lesson-planner`, `narrator`, `f13-request-writer`; the **block builder**: segment scheduler with vendor lanes (F13 2/s, Gradium 2, Gemini 6),
  segment manifests to Storage + `segment.ready` events; `POST /v1/lessons`, `GET /v1/lessons/{id}`.
- B: port `labs/zoom-theatre` theatre into React (`components/player`) so it plays **segment by segment** from
  manifests; Field Guide lesson page with vector stage + block timeline; landing page composer.
- **Done when**: typing "the human heart" shows the block timeline filling and starts playing within ~15 s, while the
  rest of a 4–6 scene dive keeps building.

## Phase 2 · Demo path end to end (21:00–23:09)
- A: `content-analyst` with uploads (image, PDF, audio) via signed URLs; `svg-animator` per scene (`/v1/animate`).
- B: uploads in the chat box; per-scene animation in the sandbox; hover pause + info card (Listen / Read / Dive in).
- **Checkpoint 23:09**: upload a photo of a textbook page → lesson plays, animated, pausable. Deploy it.

## Phase 3 · Voice agent (23:00–02:00)
- A: `/v1/voice/token`, `voice-intent`, `part-explainer`, `/v1/lessons/{id}/ask`, `/v1/tts`.
- B: mic capture (AudioWorklet, PCM 24 kHz) to Gradium STT with the token; listening card ("I'm listening…"),
  "select the part" flow, answer playback; resume on hover-off.

## Phase 4 · Quiz, points, share, leaderboard (02:00–04:00)
- A: `quiz-master` at plan time, `/v1/quiz/{id}/answer` (grade + ledger), share + join + leaderboard endpoints.
- B: checkpoint UI with rewind-and-replay, XP/streak HUD, share button, `/play/[slug]` name screen, leaderboard panel
  on the right (toggle button), Realtime updates.

## Phase 5 · Bonus levels (02:00–05:00, A in parallel)
- `build_explainer` job: part-explainer → F13 zoom level → narration → animation → verify (browser fix loop first;
  Managed-Agent sandbox behind `FLAG_REMOTE_SANDBOX` once its latency is measured) → `explainer.ready`.

## Phase 6 · Hardening (05:00–05:54)
- Rate limits, timeouts, flags checked; Sources drawer + learn-more links polished; Aikido scan; cache the demo lesson;
  record a fallback run. **Freeze 05:54**, then video, deck, pitch.

## Cut lines (decide at the time shown)
| When | If behind | Cut |
|---|---|---|
| 21:00 | lesson pipeline not playing | uploads = images + PDF only (`FLAG_UPLOAD_AUDIO` off) |
| 23:09 | demo path not end to end | animation from 3 pre-tested wishes only; `FLAG_OMNI_CLIPS` stays off |
| 02:00 | voice agent unstable | manual `🎙 Talk to AI` only (`FLAG_HOVER_LISTEN` off); typed fallback in the info card |
| 04:00 | quiz/share not done | multiple choice by tap only; leaderboard for the creator only |
| 05:00 | bonus levels slow | explainer = F13 zoom level + narration, no new animation; remote sandbox off |

## Definition of done (demo)
A shared link opens a lesson made from an uploaded page; it draws itself and dives; hovering pauses and the voice agent
answers about a selected part; one bonus level generates in the background; a checkpoint rewinds on a wrong answer and
awards points; the leaderboard shows two players. Secret scan clean, keys only on servers.
