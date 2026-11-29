# Architecture

Three deployables and a set of managed services:

| Layer | Runs on | Owns |
|---|---|---|
| **Web** (`apps/web`, Next.js) | Vercel | Field Guide landing & composer (`EN`/`DE`/`ES`/`FR`/`PT` language picker, 3 featured demos), dashboard, lesson stage player (build view + ETA gate, content-aware camera, `D1`/`D2` dive badges, "How it was made" proof panel), cross-browser voice agent UI, 10 s quiz UI + recap, shared-play Field Guide shell + leaderboard, `/pitch` deck, per-request cryptographic nonce CSP, and `/sandbox.html` host |
| **API** (`apps/api`, FastAPI) | FastAPI Cloud | Every call to F13, Gemini, Gradium, Tavily; 12 prompt skills; Google ADK 2.0 voice agent (`FLAG_ADK_AGENT`); `compose.py` multi-drawing & backdrop composer + `colorize.py` 16-token semantic SVG colorist; priority-lane background jobs; pre-warmed Google DeepMind sandbox pool; lesson-scoped `_access.py` voice & dive-in isolation; cached multi-demo router (`solar-system`, `dinosaurs`, `heart`, plus `volcano`, `photosynthesis`); server-authoritative points |
| **Data** | Supabase | Auth (anonymous + email), Postgres (13 tables with RLS + leaderboard views), Storage (signed uploads, sanitized SVGs, audio, clips), Realtime (job, segment, explainer, and leaderboard events) |

Rule: **no third-party key ever reaches the browser.** The only browser-to-vendor connection is the Gradium
microphone stream, which uses a **single-use, region-pinned token** and `ws_url` issued by `POST /v1/voice/token`.

## 1. System context

```mermaid
flowchart LR
  user(["Learner (browser)"])
  subgraph Vercel["Vercel"]
    web["Web app · Next.js<br/>Field Guide UI, player, voice,<br/>quizzes, leaderboard, /pitch"]
    sbx["Sandbox frame (/sandbox.html)<br/>opaque origin, no network,<br/>runs verified animation code"]
  end
  subgraph FastAPI_Cloud["FastAPI Cloud"]
    api["API · FastAPI<br/>routers -> skills -> services<br/>ADK 2.0 agent (FLAG_ADK_AGENT)"]
    jobs["Priority-lane jobs<br/>build_lesson, build_explainer,<br/>verify_animation"]
  end
  subgraph Supabase["Supabase"]
    auth["Auth (anonymous + email)"]
    db[("Postgres + RLS<br/>13 tables, leaderboard views")]
    store[("Storage<br/>uploads, SVG, audio")]
    rt["Realtime<br/>lesson:{id} events"]
  end
  f13["F13 Espresso (Track)<br/>text -> SVG plates with named parts"]
  gem["Google DeepMind · Gemini 4<br/>Carbon · Hydrogen"]
  gbox["Google DeepMind Sandbox<br/>Managed-Agent Linux VM<br/>(pre-warmed base + spare)"]
  gtts["Gradium TTS<br/>locked voice + word timings"]
  gstt["Gradium STT<br/>eu.api.gradium.ai"]
  tav["Tavily<br/>search + extract + learn-more links"]
  aik["Aikido + CodeQL<br/>repo & CI security scan"]

  user --> web
  web <--> api
  web --> sbx
  web -- "upload with signed URL" --> store
  web -- "subscribe" --> rt
  web -- "24 kHz PCM + single-use token" --> gstt
  api --> jobs
  api --> auth & db & store
  api --> gem & gtts & tav
  api -- "mint region-pinned token" --> gstt
  jobs --> f13 & gem & gbox & gtts & tav
  aik -. "CI / repo scan" .- api
```

## 2. Components

```mermaid
flowchart TB
  subgraph web["apps/web · Next.js on Vercel"]
    dash["Field Guide landing + composer<br/>topic, image/PDF/audio, language, 3 demos"]
    player["Lesson stage player<br/>draw-on, content-aware camera, D1/D2 badges,<br/>How it was made proof panel"]
    hud["Game HUD & Leaderboard<br/>XP, streak, scale meter, Finish -> leaderboard"]
    voice["Voice agent UI<br/>shared AudioContext + 24 kHz AudioWorklet,<br/>Talk to AI, confirm card, cursor part popup"]
    quiz["Checkpoint UI<br/>10 s timer · strike & continue · AI recap"]
    host["Sandbox host<br/>MessageChannel bridge -> /sandbox.html"]
  end
  subgraph api["apps/api · FastAPI on FastAPI Cloud"]
    routers["routers (/v1)<br/>uploads, lessons, ask, agent, voice, animate,<br/>explainer, quiz (+review), points, share, play, demo"]
    adk["agents/lesson_assistant<br/>Google ADK 2.0 + SkillToolset + 6 tools<br/>(GEMINI_MODEL_AGENT: flash-lite)"]
    skills["skills (12 prompt packs)<br/>researcher, content-analyst, storyboard,<br/>lesson-planner, f13-request-writer, svg-colorist,<br/>svg-animator, narrator, part-explainer,<br/>placement-planner, quiz-master, voice-intent"]
    services["services<br/>f13, compose, colorize, pdf, gemini (llm, sandbox),<br/>gradium, supabase, tavily"]
    jobs["jobs & lanes<br/>build_lesson, build_explainer,<br/>verify_animation, lanes, audit_audio"]
  end
  dash --> routers
  voice --> routers
  quiz --> routers
  player --> host
  player --> hud
  routers --> adk --> skills
  routers --> skills --> services
  routers --> jobs --> skills
```

The lesson stage builds on the theatre clock ported from `labs/zoom-theatre/` into React (`apps/web/components/player/`), styled in the warm paper **Field Guide** design system (`docs/branding/`). Model-written animation code executes only inside `/sandbox.html` (`<iframe sandbox="allow-scripts">` with an opaque origin, `default-src 'none'`, Acorn AST screen, and a point-to-point `MessageChannel`).

## 3. Create a lesson

```mermaid
sequenceDiagram
  autonumber
  actor L as Learner
  participant W as Web
  participant S as Supabase
  participant A as API
  participant G as Gemini
  participant B as DeepMind Sandbox
  participant F as F13
  participant V as Gradium TTS
  participant T as Tavily
  L->>W: topic + optional files, audience, style, language
  opt uploads attached
    W->>A: POST /v1/uploads/sign (per file)
    A-->>W: signed upload URL
    W->>S: PUT file to Storage
  end
  W->>A: POST /v1/lessons
  A->>S: insert lesson + job (queued)
  A-->>W: 202 lesson_id, job_id
  W->>S: subscribe to lesson:{id} events
  Note over A: background job build_lesson (locks voice + style)
  par warm sandbox + research + storyboard
    A->>B: acquire warm Managed-Agent sandbox
    opt uploads attached
      A->>G: content-analyst (images, PDF, audio)
      G-->>A: concepts, facts, misconceptions
    end
    A->>T: search + extract key concepts
    T-->>A: sources, extracts, learn-more links
    A->>G: storyboard (Hydrogen: outline + segment 0)
    G-->>A: opening segment + title
  end
  A->>G: lesson-planner (Carbon: 5-10+ units scaled by complexity, grounded to uploads)
  G-->>A: ordered chapters, F13 requests, dive doors, checkpoints
  par priority lanes (early blocks first)
    A->>F: draw 1-3 F13 plates (2 req/s queue)
    F-->>A: SVGs with named parts -> compose + 9-token backdrop -> 16-token colorize
  and narration (2 sessions max, one locked voice)
    A->>V: synthesize segments
    V-->>A: audio + word timings
  and animation + verification
    A->>G: svg-animator JS per plate
    G-->>A: candidate JS
    A->>B: AST screen + sandbox VM + DOM/bounds check
    B-->>A: verified code + provenance
  end
  A->>S: store sanitized SVG, audio, code, manifests
  S-->>W: segment.ready (ETA model unlocks Play when build stays ahead)
  S-->>W: lesson.ready
```

## 3b. Progressive block building, no-gap ETA buffer & content-aware camera

Instead of waiting for the full 5–10+ unit lesson to finish, the player streams blocks as they arrive and uses measured block timings to prevent playback gaps:

1. **Live build view (`BuildProgress`).** After clicking **Create video**, `/lesson/[id]` displays ordered build stages instead of an empty frame: **Researching** (Tavily source titles + PDF/upload grounding summary) → **Planning** (ordered chapter titles, 5–10+ units scaled by complexity) → **Building blocks `n/N`** (tile strip + first F13 drawing preview).
2. **Pre-warmed sandbox + parallel opening.** `apps/api/app/main.py` pre-warms a base Managed-Agent sandbox image and spare at startup (~8 s cold start hidden). `storyboard` and `research` run in parallel while `lesson-planner` expands and grounding-checks the full chapter plan.
3. **Per-block pipeline in priority lanes (`apps/api/app/jobs/lanes.py`).** Early blocks take top priority across F13 (`1–3` composed drawings + fixed 9-token scene backdrop via `compose.py` at ≤ 2 req/s), semantic 16-token Field Guide SVG coloring (`colorize.py` + `svg-colorist` in `< 2 s`), Gradium TTS (2 concurrent sessions, one locked voice), and part-scoped Gemini animation verified in the warm DeepMind sandbox.
4. **No-gap Play unlock & waiting state (`build-eta`).** As blocks emit `ready_at` timestamps, the client measures real average build time per block against block playback duration and shows `"Ready to play in ~Ns"`. **`▶ Play`** unlocks only when at least 2–3 units (~30%) are ready **and** the ETA model predicts remaining blocks will finish ahead of the playhead (*"Play now anyway"* stays available as a secondary action). If playback ever catches up to the build edge, the player holds calmly in **`"Building the next chapter… ~Ns"`** and resumes automatically — never showing *"All chapters complete"* until `lesson.ready` and the final block finishes.
5. **Content-aware camera (`apps/web/components/player/camera-transitions.ts`).** Every segment specifies a `camera.transition` (`zoom_dive`, `step_reveal`, `morph`, `pan`, or `fade`). A 2D-area guard (`> 4%` of stage width and height with filled/closed geometry) zooms only into real 2D parts and falls back to `step_reveal` for equations, connector lines, axes, or labels.
6. **"How it was made" proof panel (`apps/web/components/player/HowItWasMade.tsx`).** Animation publishing is **fail-closed**: only code verified in the Managed-Agent sandbox (AST screen + `node:vm` + nonce-authenticated DOM & bounds verdict) is emitted in segment manifests; anything else falls back cleanly to native vector draw-on.

```mermaid
flowchart LR
  chat["Field Guide composer<br/>topic, PDF/photo/voice, language"] --> page["Build view on /lesson/id<br/>Researching -> Planning -> Blocks n/N"]
  page --> plan["Gemini planner + Tavily<br/>5-10+ ordered units by complexity"]
  plan --> s1["Block 0"] & s2["Block 1..2"] & sn["Blocks 3..N"]
  subgraph worker["Per-block priority lanes"]
    direction TB
    pic["1–3 F13 drawings + backdrop<br/>+ 16-token semantic color"] --> anim["Gemini part motion<br/>verified in DeepMind sandbox"]
    voice["Gradium narration<br/>1 locked voice + word timings"]
    anim --> pack["segment.ready + ready_at"]
    voice --> pack
  end
  s1 & s2 & sn --> worker
  worker --> eta["No-gap ETA gate<br/>measured block time vs duration<br/>unlocks Play when build stays ahead"]
  eta --> play["Player · auto-wait at edge if needed<br/>dive-ins slot at chapter breaks"]
```

**Scheduler lanes** (priority = segment index, main lesson prioritized over bonus renders):

| Lane | Limit | Why | Measured timing |
|---|---|---|---|
| F13 plates | 2 requests/s (550 ms spacing) | F13 rate limit | Diagrams 0.3–1.5 s, labelled drawings 10–22 s |
| Gradium voice | **2 concurrent sessions** | Gradium per-key cap (TTS + STT combined) | ~4 s per 5–10 s segment |
| Gemini animation | Parallel lane (`lanes.py`) | Quota-bounded | 5–8 s on Hydrogen |
| DeepMind sandbox | **Pre-warmed base + warm spare** at API startup, reused per lesson | Safety + quality verification | ~1–2 s per check once warm (~8 s cold start hidden) |

## 3c. Research with Tavily (sources, extracts, learn-more links)

Tavily grounds narration, checkpoints, bonus levels, and out-of-lesson voice answers (`TAVILY_API_KEY`, strictly server-side; `basic`/`fast` = 1 credit, ~1–1.5 s latency):

| When | Call | What we keep |
|---|---|---|
| Building a lesson | `search` (`basic`, 5 results) + `extract` on top pages | Grounded facts + source URLs stored in `lesson_sources` |
| Voice Q&A / info card | `search` (`fast`) when a question goes beyond the lesson | Short spoken reply + 1–3 clickable "Learn more" links |
| Bonus level / dive-in | `search` + `extract` on the part or novel question | Grounded narration + sources attached to `explainer.ready` |
| Checkpoints | `search` to cross-check answer keys | Fewer ambiguous or incorrect answer keys |

Web extracts are treated strictly as untrusted data (length-capped, prompt-injection stripped); URLs are validated to `http://` / `https://` (`apps/web/components/voice/safe-url.ts`) and open with `rel="noopener noreferrer"`.

## 4. Real-time voice agent for Q&A with tool use (`hover → Gradium STT → Google ADK 2.0 → Gradium TTS`), `D1`/`D2` badges & audio

```mermaid
sequenceDiagram
  autonumber
  actor L as Learner
  participant P as Player + Voice Agent UI
  participant A as API
  participant STT as Gradium STT (EU)
  participant G as Voice Agent (Google ADK 2.0)
  participant TTS as Gradium TTS
  participant TV as Tavily
  L->>P: hover/pause, click part, or tap Talk to AI
  P->>P: pause clock & unlock shared AudioContext + 24 kHz AudioWorklet
  P->>A: POST /v1/voice/token
  A->>STT: mint single-use token (server key)
  A-->>P: token + region-pinned ws_url (eu.api.gradium.ai)
  L->>STT: live speech (24 kHz 16-bit mono PCM)
  STT-->>P: transcript + VAD end-of-turn
  P->>A: POST /v1/lessons/{id}/agent
  Note over P,A: prod default, falls back to /ask on 403, 404 or 5xx
  alt deterministic fast path (~10-35 ms, zero model calls)
    A-->>P: unambiguous nav, prepared D-badge, or part note (X-Agent-Path: fast)
  else ADK Q&A + tool routing (~0.7 s p50, GEMINI_MODEL_AGENT)
    A->>G: LessonAssistant: spoken Q&A + tools (create_dive_in · navigate · answer_about_part · search_sources · ask_clarification)
    alt clear dive-in / bonus request
      A-->>P: render_offer (job_id, eta_s, resume: true) -> blinking strip row + lesson resumes
    else ambiguous intent (e.g. bare "dive in" when prepared door exists)
      A-->>P: clarify (short question + <=3 options) -> keeps listening on same session
    else covered or research-backed answer
      opt beyond lesson context
        A->>TV: fast search
        TV-->>A: facts + links
      end
      A->>TTS: speak short answer (locked lesson voice)
      TTS-->>A: WAV clip
      A-->>P: text, deeper_text, audio_url, learn-more links
      P->>L: plays audio + shows cursor popup / info card
    end
  end
```

**Cross-browser audio & hover-listen reliability (`apps/web/lib/gradium-mic.ts` & `audio-unlock.ts`):**
- Uses one shared `AudioContext` at the device's native sample rate (Safari 44.1/48 kHz, Firefox OS rate, Chrome), unlocked on the first user gesture, and resamples to 24 kHz 16-bit mono PCM inside `/worklets/pcm-processor.js` (no `audio/webm` fallback traps).
- Initializes mic capture + `AudioWorklet` **before** minting the ~5 s Gradium token so the WebSocket connects within milliseconds of issuance, with one automatic fresh-token reconnect on unexpected close.
- Moving the cursor off the stage while speaking (`engaged`) never cuts off the mic or auto-resumes the video; leaving before speaking (`listening`) keeps a 6 s grace window with a countdown before resuming.
- Never calls `navigator.permissions.query({ name: "microphone" })` (unsupported in Firefox) and releases mic tracks immediately on turn end, cancel, tab hide, or page leave.
- **Denied or unanswered mic permission:** If microphone permission is denied, dismissed, or unavailable, **the lesson still plays normally** (narration audio still works via the shared `AudioContext`) and **`🎙 Talk to AI`** falls back cleanly to typing in the voice/controls box.

### 4b. Voice agent for Q&A and tool use on Google ADK 2.0 (`FLAG_ADK_AGENT`, **ON in production**)

In production (`FLAG_ADK_AGENT=on`), voice turns go to `POST /v1/lessons/{lesson_id}/agent`—our **voice agent for Q&A and tool use**, answering learner questions out loud (about any part or the lesson) and invoking validated tools to act (with in-process fallback to `/ask` on timeout/error and client fallback on `403`/`404`/`5xx`):

- **Tightened zero-model fast path (`apps/api/app/agents/lesson_assistant/fast_path.py`):** Unambiguous commands (`pause`, `continue`, `next`, `back`, `replay`, `open <verified badge/part>`, `dive into <verified prepared dive door>`, and exact English prepared-part lookups) resolve in **~10–35 ms** (`X-Agent-Path: fast`).
- **STT & multilingual normalization (`normalize.py`) + fast ADK model (`agent.py`):** Common STT mishearings of *"dive in"* (`"die in"`, `"type in"`, `"drive in"`, `"diving into"`) and `ES`/`DE` forms (`"sumérgete en"`, `"tauche ein"`) pass both `raw` and `normalized_hint` inside `<untrusted_learner_message>` to `GEMINI_MODEL_AGENT` (`gemini-3.1-flash-lite`, **~680 ms p50 / ~990 ms p95**, `RunConfig(max_llm_calls=3)`, session trimming `MAX_SESSION_EVENTS = 20`).
- **`SkillToolset`** (`discovery_mode=EAGER`) preloads `skills/voice-intent` and `skills/part-explainer`.
- **Six validated function tools** (part-key and `D1..Dn` badge checks, 500-char question cap, untrusted-data framing):
  1. `get_lesson_context(scene_idx)` — scene narration, dive door, and `D1..Dn` badge table.
  2. `answer_about_part(part_key)` — serves prepared part notes/audio directly (`skip_summarization=True`).
  3. `navigate(action, target_label)` — resolves `dive | back | continue | replay | next | open | pause`.
  4. `create_dive_in(part_key, question)` — queues `build_explainer` directly on clear create intent (`resume: true`, spoken confirmation, per-user caps enforced; confirmation card retained for explicit confirm payloads).
  5. `ask_clarification(question, options)` — returns `kind: "clarify"` with up to 3 short options when intent is genuinely ambiguous, keeping the mic open to resolve on the next turn in the same ADK session.
  6. `search_sources(query)` — server-side Tavily search with prompt-injection stripping.
- Emits structured `agent.turn` (`route: fast | adk:answer|navigate|create|clarify | fallback_ask`), `agent.model`, `agent.tool`, `agent.tts_queue`, and `agent.confirm` logs with HMAC-hashed `user`/`session` IDs ([logging.md](logging.md)).

## 5. On-demand dive-ins & bonus levels (without stopping playback)

```mermaid
sequenceDiagram
  autonumber
  actor L as Learner
  participant P as Player
  participant A as API
  participant J as Job build_explainer
  participant B as DeepMind Sandbox
  participant F as F13
  participant V as Gradium TTS
  participant S as Supabase
  L->>P: asks novel question, clicks part, or draws SVG region
  P->>A: POST /v1/lessons/{id}/ask or /explainer
  A->>J: start build_explainer (max 2 in flight/learner)
  A-->>P: render_offer / 202 job_id
  P->>L: blinking construction row after chapter + lesson keeps playing
  J->>F: draw 1-3 mini F13 plates + backdrop + semantic colorize
  J->>V: synthesize narration (same locked lesson voice)
  J->>B: generate + verify animation code (max 2 repairs)
  J->>J: placement-planner picks best chapter boundary after playhead (or end)
  J->>S: store segments + placement
  S-->>P: explainer.ready (row turns into ✦ chip + sidebar card: Watch now / Keep watching)
  P->>L: slots bonus blocks cleanly at boundary, then resumes main story
```

**Two sandboxes, two jobs:**

| Sandbox | Where | Used for |
|---|---|---|
| **Google DeepMind sandbox** (Gemini Managed Agent) | Google Cloud Linux VM (`v1beta`, pre-warmed base + warm spare at API startup, zero secrets) | **Fail-closed verifier:** runs static AST screen + `node:vm` (`codeGeneration: { strings: false, wasm: false }`) + nonce-authenticated `.wonderdive/check_dom.mjs` DOM verdict + in-frame bounds check (up to 2 Gemini repairs); only verified code is published (`AnimationProvenance`), anything else falls back to native vector draw-on and **"How it was made"** only displays verified provenance |
| **Browser sandbox** (`/sandbox.html`) | Learner's browser (`<iframe sandbox="allow-scripts">`, opaque origin `null`, `default-src 'none'`, Acorn AST screen) | Second defense-in-depth layer executing the verified animation over a dedicated `MessageChannel` |

## 6. Quiz checkpoints, XP, strikes & mistakes recap

```mermaid
sequenceDiagram
  autonumber
  actor L as Learner
  participant P as Player + EndScreen
  participant A as API
  participant G as Gemini (quiz-master)
  participant S as Supabase
  P->>P: reaches checkpoint after scene k (10 s ticking timer)
  P->>L: question about earlier scene j (j <= k)
  L->>P: answer (<= 80 chars) or 10 s timeout
  P->>A: POST /v1/quiz/{id}/answer
  A->>A: injection gate + deterministic match
  opt needs semantic grading
    A->>G: quiz-master mode=grade (untrusted data)
    G-->>A: correct + feedback
  end
  alt correct
    A->>S: append points_ledger (service_role only) + broadcast leaderboard.updated
    A-->>P: correct, points_delta, total_points, streak
    P->>L: XP burst + streak, video continues
  else wrong or time up
    A-->>P: wrong (0 pts, streak reset) + 1-line why + optional replay target
    P->>L: strike (X) in HUD, shows right answer ~2 s, video continues
  end
  opt lesson finished with mistakes
    P->>A: POST /v1/quiz/review (missed quiz_ids + chosen answers)
    A->>G: quiz-master mode=explain (<= 60 words/mistake, cached)
    A-->>P: tailored mistake explanations + Rewatch links on EndScreen
  end
```

## 7. Player states

```mermaid
stateDiagram-v2
  [*] --> Building
  Building --> Playing: ETA build-ahead gate met + Play clicked
  Playing --> WaitingEdge: reaches unfinished block ("Building next chapter… ~Ns")
  WaitingEdge --> Playing: segment.ready arrives
  Playing --> Diving: chapter boundary / zoom_dive
  Diving --> Playing: next chapter
  Playing --> Checkpoint: 10 s quiz after block
  Checkpoint --> Playing: right (+XP) or wrong/timeout (strike, continues)
  Playing --> Paused: hover / tap / Talk to AI
  Paused --> Listening: mic active (6 s hover-out grace, engaged stays open)
  Listening --> Clarifying: ambiguous intent (<= 3 options)
  Clarifying --> Listening: same ADK session
  Listening --> Answering: part or general question
  Answering --> Paused
  Paused --> Branch: prepared dive-in or live bonus ready
  Branch --> Playing: bonus done
  Paused --> Playing: resume
  Playing --> Finished: lesson.ready + last block -> mistakes recap & leaderboard
  Finished --> [*]
```

## 8. Data model (Supabase Postgres)

13 `public.*` tables with Row-Level Security enabled on every table (`supabase/migrations/`):

```mermaid
erDiagram
  PROFILES ||--o{ LESSONS : owns
  LESSONS ||--o{ UPLOADS : has
  LESSONS ||--o{ SCENES : has
  SCENES ||--o{ PARTS : has
  SCENES ||--o{ SEGMENTS : "split into"
  PARTS ||--o| EXPLAINERS : "may get"
  LESSONS ||--o{ QUIZZES : has
  QUIZZES ||--o{ ATTEMPTS : receives
  PROFILES ||--o{ ATTEMPTS : makes
  PROFILES ||--o{ POINTS_LEDGER : earns
  LESSONS ||--o{ JOBS : runs
  LESSONS ||--o{ LESSON_SOURCES : cites
  LESSONS ||--o{ LESSON_PLAYERS : "shared with"
  PROFILES ||--o{ LESSON_PLAYERS : "plays as"
  PROFILES {
    uuid id PK
    text display_name
    text audience
  }
  LESSONS {
    uuid id PK
    uuid owner_id FK
    text title
    text prompt
    text audience
    text style
    text status
    text share_slug
    text visibility
  }
  LESSON_SOURCES {
    uuid id PK
    uuid lesson_id FK
    text url
    text title
    text snippet
    text used_for
  }
  LESSON_PLAYERS {
    uuid lesson_id FK
    uuid user_id FK
    text display_name
    timestamptz joined_at
  }
  UPLOADS {
    uuid id PK
    uuid lesson_id FK
    text kind
    text storage_path
    jsonb analysis
  }
  SCENES {
    uuid id PK
    uuid lesson_id FK
    int idx
    text f13_request
    text svg_path
    text narration
    text audio_path
    text animation_code
    text dive_part
    text scale
  }
  SEGMENTS {
    uuid id PK
    uuid scene_id FK
    int idx
    int start_ms
    int duration_ms
    text narration
    text audio_path
    text animation_path
    jsonb camera
    text status
    jsonb timings
  }
  PARTS {
    uuid id PK
    uuid scene_id FK
    text part_key
    text name
    text note
    text note_audio_path
  }
  EXPLAINERS {
    uuid id PK
    uuid part_id FK
    uuid job_id FK
    text status
  }
  QUIZZES {
    uuid id PK
    uuid lesson_id FK
    int after_scene
    int about_scene
    text question
    jsonb options
    text answer
  }
  ATTEMPTS {
    uuid id PK
    uuid quiz_id FK
    uuid user_id FK
    text answer
    bool correct
  }
  POINTS_LEDGER {
    uuid id PK
    uuid user_id FK
    uuid lesson_id FK
    int delta
    text reason
  }
  JOBS {
    uuid id PK
    uuid lesson_id FK
    text kind
    text status
    jsonb input
    jsonb output
    jsonb timings
  }
```

- **Row-Level Security:** learners read/write only their own lessons and attempts; unlisted lessons are readable by slug join (`20261128180000_unlisted_by_slug.sql`). `points_ledger` is append-only and writable exclusively by `apps/api` using `service_role`.
- **Storage paths:** `uploads/{user}/{id}/…`, `lessons/{lesson}/scenes/{idx}.svg`, `…/audio/{idx}.wav`, `…/parts/{part}.wav`, `…/explainers/{job}/…`.

## 9. Share and leaderboard

```mermaid
sequenceDiagram
  autonumber
  actor C as Creator
  actor V as Visitor
  participant W as Web
  participant A as API
  participant S as Supabase
  C->>W: Click Share
  W->>A: POST /v1/lessons/{id}/share (unlisted)
  A->>S: set share_slug, visibility
  A-->>W: link /play/{slug}
  C-->>V: sends link
  V->>W: opens /play/{slug} (Field Guide Join Gate)
  W->>S: anonymous sign-in
  V->>W: enters nickname (1..24 chars)
  W->>A: POST /v1/play/{slug}/join
  A->>S: insert lesson_players (moderated)
  V->>W: plays same Field Guide LessonShell (voice agent, private dive-ins, quiz)
  W->>A: POST /v1/quiz/{id}/answer
  A->>S: append points_ledger + broadcast leaderboard.updated
  S-->>W: live leaderboard shown on EndScreen (and TopBar menu)
```

## 10. Deployment and secrets

```mermaid
flowchart LR
  subgraph browser["Learner's browser"]
    app["Next.js app"]
    frame["Sandbox iframe (/sandbox.html)"]
  end
  subgraph vercel["Vercel"]
    next["Next.js build<br/>NEXT_PUBLIC_API_BASE_URL<br/>NEXT_PUBLIC_SUPABASE_URL<br/>NEXT_PUBLIC_SUPABASE_ANON_KEY"]
  end
  subgraph fastapi["FastAPI Cloud"]
    py["FastAPI app<br/>secrets: ESPRESSO_API_KEY, GEMINI_API_KEY,<br/>GRADIUM_API_KEY, TAVILY_API_KEY,<br/>SUPABASE_SERVICE_ROLE_KEY, SUPABASE_JWT_SECRET"]
  end
  subgraph supa["Supabase"]
    pg[("Postgres + RLS")]
    st[("Storage")]
    rtm["Realtime"]
  end
  app --> next
  app --> py
  app --> pg & st & rtm
  py --> pg & st
  frame -. "MessageChannel only" .- app
```

| Secret | Lives in | Never in |
|---|---|---|
| `ESPRESSO_API_KEY` (F13, 48 h) | FastAPI Cloud secret, local `.env` | browser, logs, repo |
| `GEMINI_API_KEY` | FastAPI Cloud secret, local `.env` | browser, sandbox VM, logs |
| `GRADIUM_API_KEY` | FastAPI Cloud secret, local `.env` (browser gets single-use tokens) | browser, logs |
| `TAVILY_API_KEY` | FastAPI Cloud secret, local `.env` | browser, logs |
| `SUPABASE_SERVICE_ROLE_KEY` & `SUPABASE_JWT_SECRET` | FastAPI Cloud secret, local `.env` | browser (only anon key is public, protected by RLS) |
| `LOG_HASH_SECRET` | FastAPI Cloud secret, local `.env` | browser, logs (keys HMAC-SHA256 user/session log hashes) |

> **FastAPI Cloud deploy note (`uv.lock`):** FastAPI Cloud's image build currently fails (`building_image_failed`) when `apps/api/uv.lock` is uploaded. Keep `apps/api/uv.lock` in git for local and CI reproducibility and deploy to FastAPI Cloud without the lockfile (e.g. from a staging copy of `apps/api` excluding `uv.lock`).
