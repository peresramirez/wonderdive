<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/branding/assets/wordmark-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/branding/assets/wordmark-light.svg">
  <img alt="Wonderdive" src="docs/branding/assets/wordmark-light.svg" height="56">
</picture>

**Learning doesn't have to be boring.** Turn any topic, PDF, photo, or voice note into an interactive video lesson that draws itself and plays like a game—with a **voice agent** you can ask anything, which answers your questions out loud and uses tools to navigate, dive in, and create new dive-ins when asked.

[**▶ Live App**](https://wonderdive.vercel.app) · [**📑 Pitch Deck (`/pitch`)**](https://wonderdive.vercel.app/pitch) · [**🎬 2-Min Demo Video**](https://vimeo.com/1250995306) · [**🧩 Partner Tech Map**](docs/partner-tech.md) · [**📚 Docs**](docs/README.md)
<br/>
**Featured 3-min demos:** [**🪐 Solar System**](https://wonderdive.vercel.app/lesson/demo-solar-system) · [**🦖 Dinosaurs**](https://wonderdive.vercel.app/lesson/demo-dinosaurs) · [**🫀 Heartbeat**](https://wonderdive.vercel.app/lesson/demo-heart)

[![▶ Watch 2-Min Demo](https://img.shields.io/badge/%E2%96%B6%20Watch%202--Min%20Demo-Vimeo-1ab7ea?style=flat-square&logo=vimeo&logoColor=white)](https://vimeo.com/1250995306)
![Track F13](https://img.shields.io/badge/Track-F13%20Espresso-111827?style=flat-square)
[![Google DeepMind](https://img.shields.io/badge/Google%20DeepMind-Gemini%204%20%C2%B7%20Sandbox%20%C2%B7%20ADK-4285F4?style=flat-square&logo=googlegemini&logoColor=white)](https://deepmind.google)
[![Gradium](https://img.shields.io/badge/Gradium-Voice%20Agent%20%C2%B7%20TTS%20%2B%20STT-ff7a59?style=flat-square)](https://gradium.ai)
[![Tavily](https://img.shields.io/badge/Tavily-Research-00b3a4?style=flat-square)](https://tavily.com)
[![Aikido](https://img.shields.io/badge/Aikido-Security-6f42c1?style=flat-square)](https://www.aikido.dev)
<br/>
[![Big Berlin Hack 2026](https://img.shields.io/badge/Big%20Berlin%20Hack-2026-ff3d7f?style=flat-square)](https://hackathons.techeurope.io)
![Next.js](https://img.shields.io/badge/Next.js-Vercel-000000?style=flat-square&logo=nextdotjs&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-FastAPI%20Cloud-009688?style=flat-square&logo=fastapi&logoColor=white)
![Supabase](https://img.shields.io/badge/Supabase-Auth%20%C2%B7%20RLS%20%C2%B7%20Realtime-3FCF8E?style=flat-square&logo=supabase&logoColor=white)

<br/>

<a href="https://vimeo.com/1250995306">
  <img src="apps/web/public/brand/screenshots/lesson-field-guide-hero.gif" alt="Wonderdive Field Guide lesson stage playing Age of Dinosaurs in colored F13 vector plates — click to watch the 2-minute demo video on Vimeo" width="880">
</a>
<br/>
<sub><a href="https://vimeo.com/1250995306">▶ Watch the official 2-minute Wonderdive demo on Vimeo (2:00)</a></sub><br/>
<sub>The 2-minute demo video's narration audio was also generated with <strong>Gradium</strong>, using the <strong>Harper</strong> voice.</sub>

</div>

## What it does

- 📝 **Create from anything:** Type a question or attach a PDF, photo, or voice note in `EN` / `DE` / `ES` / `FR` / `PT`—uploads drive the lesson plan (`5–10+` ordered units scaled by complexity).
- ✏️ **Watch colored F13 plates draw themselves:** 1–3 F13 vector drawings per plate over fixed-palette scene backdrops (`compose.py`), semantically colored with a 16-token Field Guide palette (`svg-colorist` + `colorize.py`) and animated by sandbox-verified Gemini code in one locked Gradium voice.
- 🎙️ **Voice agent:** Hover or tap for live **Q&A with tool use**—it answers your questions out loud (about any part or the lesson) and uses tools (`navigate`, `answer_about_part`, `search_sources` for *"Learn more"* links, `ask_clarification`, and `create_dive_in` when asked for a new dive-in video).
- 🔍 **Dive into parts or branch deeper:** Open instant `D1`/`D2` part dives or generate a bonus scene (shown as a blinking construction row in the chapters strip) that slots at the next chapter break.
- 🎯 **10 s checkpoints, XP & shared leaderboard:** Answer 10 s ticking checkpoints (+XP/streaks on hits, strike & continue on misses with an AI recap at the end), and share `/play/<slug>` so friends play the same Field Guide lesson by nickname and compete on the end-screen leaderboard.

## How a video is built

Lessons show ordered build stages (**Researching → Planning → Blocks `n/N`**) and unlock **`▶ Play`** via a build-ahead ETA gate for gap-free playback:

```mermaid
flowchart LR
  in["📄 Input<br/>topic · PDF · photo · voice"] --> res["🔎 Research + Grounding<br/>Tavily + PDF/media extract"]
  res --> plan["🧠 Plan (Gemini)<br/>5–10+ ordered units<br/>by complexity"]
  subgraph block["Per-block priority lanes"]
    direction LR
    f13["✏️ 1–3 F13 drawings<br/>+ 9-token backdrop"] --> col["🎨 svg-colorist<br/>16-token palette (<2 s)"]
    col --> anim["🛡️ Gemini motion<br/>verified in DeepMind sandbox"]
    tts["🔊 Gradium TTS<br/>locked voice + timings"]
    anim & tts --> evt["⚡ segment.ready<br/>+ ready_at"]
  end
  plan --> block
```

```mermaid
sequenceDiagram
  autonumber
  participant W as Priority Worker Lanes
  participant E as Realtime & Build-Ahead ETA
  participant P as Lesson Stage Player
  Note over E,P: ▶ Play starts disabled while Researching -> Planning -> Building blocks
  W->>E: segment.ready (Blocks 0..2, ready_at)
  E->>P: Measure s/block vs playback -> ETA safe (>=2-3 / 30% ready) -> Unlock ▶ Play
  W->>E: segment.ready (Blocks 3..N stream ahead of playhead)
  alt Playhead ever catches up to build edge
    P->>P: Hold calmly ("Building the next chapter… ~Ns") -> auto-resume when ready
  end
  opt Learner asks voice agent for a new dive-in
    P->>W: create_dive_in tool -> blinking construction row after chapter
    W->>E: explainer.ready + placement-planner boundary
    E->>P: Slots ✦ dive-in cleanly after chapter break, then resumes main story
  end
```

## Architecture

```mermaid
flowchart LR
  subgraph Vercel["Vercel"]
    web["🌐 Next.js Web App<br/>Field Guide UI · Nonce CSP · /pitch"]
    ifr["🔒 /sandbox.html<br/>Opaque-origin animation iframe"]
  end
  subgraph FastAPI_Cloud["FastAPI Cloud"]
    api["⚡ FastAPI Backend<br/>Auth · Rate Limits · Lanes"]
    adk["🤖 Google ADK 2.0<br/>Voice Agent · Q&A + Tools"]
  end
  supa[("🗄️ Supabase<br/>Auth · Postgres + RLS<br/>Storage · Realtime")]
  gem["🧠 Google DeepMind<br/>Gemini 4 + Pre-warmed VM Sandbox"]
  f13["✏️ F13 Espresso<br/>1–3 SVG Drawings + Backdrops"]
  grad["🔊 Gradium Voice<br/>Live STT + Locked TTS"]
  tav["🔎 Tavily<br/>Search + Extract"]
  aik["🛡️ Aikido + CodeQL<br/>Repo & Live App Security"]

  web <--> api
  web --> ifr
  web -. "Signed uploads + Realtime" .-> supa
  web -. "24 kHz PCM + single-use token" .-> grad
  api <--> adk
  api <--> supa
  api --> gem & f13 & grad & tav
  adk --> gem & tav
  aik -. "Scans" .- api & web
```

**Voice agent for Q&A with tool use (`Gradium STT → Google ADK 2.0 → Gradium TTS`):**

```mermaid
sequenceDiagram
  autonumber
  actor L as Learner
  participant P as Stage + AudioWorklet
  participant S as Gradium STT (EU)
  participant A as Voice Agent (FastAPI + ADK 2.0)
  participant T as Gradium TTS
  L->>P: Hover stage or tap Talk to AI (6 s hover-out grace, engaged stays open)
  P->>A: POST /v1/voice/token -> single-use EU ws_url
  L->>S: Speak (24 kHz 16-bit mono PCM)
  S-->>P: Live transcript + end-of-turn
  P->>A: POST /v1/lessons/{id}/agent
  alt Deterministic fast path (~10-35 ms)
    A-->>P: Instant navigate / D-badge / prepared part answer
  else Google ADK 2.0 Q&A + tool use (~0.7 s p50, gemini-3.1-flash-lite)
    A->>A: Spoken Q&A + tools (create_dive_in · navigate · answer_about_part · search_sources · ask_clarification)
    A->>T: Synthesize spoken reply (locked lesson voice)
    T-->>A: Audio clip
    A-->>P: Spoken answer + tool action (dive-in job / nav / Learn-more links / clarify options)
  end
```

Docs: [**Architecture**](docs/architecture.md) · [**API**](docs/api.md) · [**Partner Tech Map**](docs/partner-tech.md) · [**Skills**](docs/skills.md) · [**Flags & Limits**](docs/flags.md) · [**Stage Demo**](docs/demo.md).

## How we use each technology

Verification matrix (file paths, symbols, endpoints, test commands): [**`docs/partner-tech.md`**](docs/partner-tech.md).

- **F13 Espresso *(Track)*:** Every scene composes 1–3 F13 vector drawings with named `data-part` shapes, labels, fixed-palette scene backdrops (`apps/api/app/services/f13/`, `apps/api/app/services/compose.py`, `skills/f13-request-writer/`), and multi-scale zoom stages (`apps/web/components/player/`). **Load-bearing:** flat pixels cannot support part-level motion, `D1`/`D2` dive badges, or part-aware Q&A for the voice agent.
- **Google DeepMind *(Gemini 4 · Managed-Agent Sandboxes)*:** Gemini models ground PDFs/photos/audio (`apps/api/app/services/pdf.py`, `skills/content-analyst/`), plan 5–10+ ordered units by complexity (`skills/lesson-planner/`), semantically color SVG parts via a fixed 16-token Field Guide palette (`apps/api/app/services/colorize.py`, `skills/svg-colorist/`), write puppet animation JS (`skills/svg-animator/`), power sub-second voice routing (`GEMINI_MODEL_AGENT`), and write mistake recaps (`POST /v1/quiz/review`). Pre-warmed **Managed-Agent sandboxes** verify every animation fail-closed in `node:vm` + DOM/bounds checks before it plays (`apps/api/app/services/gemini/sandbox.py`, `apps/api/app/jobs/verify_animation.py`). **Load-bearing:** powers every plan, semantic palette map, and verified motion script.
- **Google ADK 2.0 *(Google DeepMind)*:** The brain of our **voice agent for Q&A and tool use**: answers the learner's questions out loud (about any part or the lesson) and uses tools (`POST /v1/lessons/{id}/agent`, `SkillToolset`, per-`(user, lesson)` sessions, confirmation) to act—`answer_about_part`, `navigate` (`pause`/`continue`/`next`/`back`/`replay`/`dive`), `search_sources` (Tavily *"Learn more"* links), `ask_clarification` (asks when unsure), `get_lesson_context`, and `create_dive_in` (builds a new dive-in video when asked) (`apps/api/app/agents/lesson_assistant/`, `apps/api/app/routers/agent.py`). **Load-bearing:** routes every live voice Q&A turn and tool call.
- **Gradium:** Powers our real-time **voice agent for Q&A and tool use**: live speech-to-text (EU region-bound single-use tokens at `eu.api.gradium.ai`) and the agent's spoken Q&A replies and tool confirmations, plus narration TTS in **one locked voice per lesson** with word timings (`apps/api/app/services/gradium/`, `apps/api/app/routers/voice.py`, `apps/web/lib/gradium-mic.ts`). The 2-minute demo video's narration audio was also generated with Gradium, using the **Harper** voice. **Load-bearing:** drives all real-time voice-agent speech and lesson narration.
- **Tavily:** Runs web `search` + `extract` to ground lesson scripts and dive-ins, and powers the voice agent's `search_sources` tool during Q&A to attach clickable *"Learn more"* links (`apps/api/app/services/tavily/`, `skills/researcher/`, `apps/api/app/agents/lesson_assistant/tools.py`). **Load-bearing:** grounds facts and live out-of-lesson voice Q&A.
- **Aikido:** Scans the repo (SAST, SCA, IaC, secrets, GitHub Actions) and live web app; surfaced findings we fixed across per-request cryptographic nonce CSP (`no 'unsafe-inline'` scripts), HSTS preload, fail-closed sandbox publishing, and lesson-scoped voice-token & private dive-in access hardening (`SECURITY.md`, `apps/web/middleware.ts`, `apps/api/app/routers/_access.py`, `.github/workflows/security.yml`). **Load-bearing:** enforces continuous security posture.

## Run it locally

**Prerequisites:** Node `22+`, Python `3.11–3.13`, [`uv`](https://docs.astral.sh/uv/), and [`gitleaks`](https://github.com/gitleaks/gitleaks) (`brew install gitleaks`). Copy [`.env.example`](.env.example) to `.env` and fill in the keys (every variable is explained in [`.env.example`](.env.example)).

```bash
npm install && cp -n .env.example .env                                                   # 1. Hooks + env template
cd apps/api && uv venv && uv pip install -e ".[dev]" && uv run fastapi dev app/main.py   # 2. API on :8000 (/docs)
cd apps/web && npm install && NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:8000 npm run dev # 3. Web on :3000
```

- **Fixture mode (no keys):** `cd apps/web && npm run dev` (with `NEXT_PUBLIC_API_BASE_URL` unset) plays bundled demo lessons offline.
- **Tests & secret scan:** `npm run security:scan` · `cd apps/api && uv run pytest -q` · `cd apps/web && npm test` · Deploy: [`apps/api/README.md`](apps/api/README.md) · [`apps/web/README.md`](apps/web/README.md).

## Security

- **Server-only keys & nonce CSP:** Vendor keys stay in `apps/api`; browser mic sessions use single-use EU Gradium tokens; `apps/web/middleware.ts` enforces per-request cryptographic nonces on scripts/styles (and SHA-256 hashes on `/pitch`).
- **3-layer fail-closed animation sandbox:** Candidate JS passes Acorn AST screening + pre-warmed Google DeepMind Linux VM (`node:vm` + nonce DOM verdict) before running in `<iframe sandbox="allow-scripts">` (`default-src 'none'`).
- **Untrusted input as data & RLS everywhere:** Uploads, transcripts, wishes, Tavily snippets, SVGs, and quiz answers are sanitized/schema-validated; all 13 Supabase tables enforce RLS (`points_ledger` is `service_role`-only) and write routes enforce JWT auth + rate limits — see [**`SECURITY.md`**](SECURITY.md).
- **Aikido live-app findings fixed in production:** The Aikido live-app findings (*CSP not set*, *HSTS missing*, *inline JS/CSS*) are fixed in production (`nonce` CSP, `style-src-attr` only, and HSTS preload in `apps/web/middleware.ts`), while the Aikido dashboard had not re-scanned yet.

<p align="center"><img src="docs/assets/aikido-scan-2026-11-29.png" alt="Aikido, 29 Nov 2026: findings before the re-scan picked up the fix" width="760"><br/><sub><em>Aikido, 29 Nov 2026: findings before the re-scan picked up the fix</em></sub></p>

## Built at Big Berlin Hack 2026

Wonderdive was built by [**Javier Peres**](https://github.com/peresramirez) at **Big Berlin Hack 2026** (F13 track, 28–29 Nov 2026), with **Google DeepMind Antigravity** as the coding agent. Third-party licenses noted in [`docs/pitch/README.md`](docs/pitch/README.md).

**Gemini API usage during the hackathon:** `32,501,011` input tokens · `3,560,428` output tokens · `16,181` requests *(building with Antigravity, the lesson pipeline and the voice agent)*.

<p align="center"><img src="docs/assets/gemini-usage-2026-11-29.png" alt="Google AI Studio, project Big Berlin Hack, last 28 days" width="760"><br/><sub><em>Google AI Studio, project Big Berlin Hack, last 28 days</em></sub></p>
