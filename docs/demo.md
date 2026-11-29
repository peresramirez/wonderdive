# Wonderdive Stage Demo Runbook

> **Goal:** Official [**🎬 2-Minute Demo Video on Vimeo**](https://vimeo.com/1250995306) (`120 s`), plus three full-length (≥ 3 min each) featured interactive stage demos that **cannot fail** — [**Solar System**](https://wonderdive.vercel.app/lesson/demo-solar-system), [**Dinosaurs**](https://wonderdive.vercel.app/lesson/demo-dinosaurs), and [**Heartbeat v2**](https://wonderdive.vercel.app/lesson/demo-heart) — with instant prepared dive-ins on key parts, real live *"type or speak a new dive-in"* generation inside every demo, and the interactive [`/pitch`](https://wonderdive.vercel.app/pitch) deck.

---

## 1. Two-Minute Stage Script (`0:00 → 2:00`)

**Visual identity:** Warm paper **Field Guide** across the entire experience — `/` (composer + language picker + 3 featured demo cards), `/dashboard`, `/lesson/demo-<name>` (ordered build view + ETA gate, crisp 16:9 vector stage plate, proof badge, voice agent Controls panel, and end-screen Leaderboard), and `/play/<slug>` (Field Guide Join Gate → full Field Guide `LessonShell`).

| Time | Beat | On-screen action | Presenter line (spoken) |
|---|---|---|---|
| `0:00–0:15` | **Hook & Watch Demo (Field Guide)** | Start on `/` (`https://wonderdive.vercel.app`). Point to the composer (topic/uploads + `EN`/`DE`/`ES`/`FR`/`PT` language picker) and the 3 featured **Watch a demo** cards (**Voyage Across the Solar System**, **Age of Dinosaurs: Anatomy to Extinction**, **Journey Into a Heartbeat** — each > 3 min with 5 prepared dive-ins). Click **`Age of Dinosaurs`** (`/lesson/demo-dinosaurs`) or **`Solar System`** (`/lesson/demo-solar-system`). | *"Learning doesn't have to be boring. Type any topic or drop in a photo, PDF, or voice note—or jump straight into Solar System, Dinosaurs, or Heartbeat—and Wonderdive plays like an interactive visual game."* |
| `0:15–0:35` | **Play Gate, Draw-On & Provenance** | Click **`▶ Play`** (unlocks shared `AudioContext` + mic in one tap across Safari, Firefox, and Chrome; if mic permission is denied/unanswered, playback still works and `🎙 Talk to AI` falls back cleanly to typing). Let the F13 vector plate and cut-out animation play while locked-voice Gradium narration and synced word captions run. Click **`Animated by Gemini · checked in Google DeepMind sandbox`** to flash **"How it was made"** beside the stage. | *"One tap unlocks voice and sound. Every plate is an F13 vector drawing with Gemini cut-out animation code verified fail-closed in a Google DeepMind sandbox, narrated in one locked Gradium voice."* |
| `0:35–0:55` | **Voice Agent Q&A + Prepared Dive-In (`D1`/`D2`)** | Hover or tap **`🎙 Talk to AI`** to ask our **voice agent for Q&A with tool use** about a part—or say *"dive into D1"* / click a `D1`/`D2` badge: the prepared 2-segment bonus scene slots cleanly at the chapter boundary in **< 10 ms** with zero network wait. | *"Hover or tap to talk to our voice agent: it answers Q&A out loud and uses tools to navigate, fetch sources, or open a dive-in right inside the timeline."* |
| `0:55–1:18` | **✨ Live "Create a New Dive-In"** | Ask the voice agent for a brand-new dive-in the bundle never pre-generated (e.g. *"Create a dive-in on how T. rex bite force crushed bone"* or *"Show me Jupiter's magnetosphere"*). While the lesson **keeps playing**, a blinking construction row appears in the chapters strip as `build_explainer` runs live Tavily → F13 → DeepMind sandbox → locked Gradium voice → `placement-planner` **for this viewer only**. | *"Ask for something brand new and our voice agent calls `create_dive_in`: Wonderdive researches, draws, animates, verifies in the DeepMind sandbox, and voices a bonus scene in the background without cutting a chapter in half."* |
| `1:18–1:38` | **10 s Checkpoint (Strike & Continue / +XP) + Recap** | Hit a **10 s ticking Checkpoint**: right answers award **`+10 XP`** and grow your **`🔥` streak**; misses or timeouts log a strike (`✗`), show a 1-line explanation for ~2 s, and keep the lesson moving—with a tailored AI mistakes recap (`POST /v1/quiz/review`) and **Rewatch** links on the EndScreen. | *"Ten-second checkpoints turn watching into playing—earn XP and streaks, and review any misses with an AI recap at the end."* |
| `1:38–1:52` | **Share Link → Same Field Guide Lesson → Leaderboard** | Open **Share** for `/play/dinosaurs-demo` (`/play/solar-system-demo`, `/play/heart-demo`). Switch to Tab 2, enter nickname **`Pepe`** on the Join Gate: **Pepe** plays the **exact same Field Guide lesson** (voice agent, private dive-ins, quiz checkpoints) and lands on the live **EndScreen Leaderboard**. | *"Share one link—no sign-up needed—and friends join the same interactive Field Guide lesson by nickname and compete on the live leaderboard at the end."* |
| `1:52–2:00` | **Close (Stack Punchline)** | Hold on the EndScreen Leaderboard or open [`/pitch`](https://wonderdive.vercel.app/pitch). | *"F13 draws named vector plates; Google DeepMind Gemini plans, verifies motion in a Managed-Agent sandbox, and runs our ADK voice agent; Gradium speaks and listens; Tavily grounds every fact; Aikido secures the build."* |

---

## 2. Four-Tier Fallback Ladder (Zero-Failure Plan)

| Tier | Mode | When to use | How to activate (≤ 5 s) |
|---|---|---|---|
| **Tier 1 · Cached + Live Dive-Ins** | `demo-solar-system`, `demo-dinosaurs`, `demo-heart` served from [`apps/api/app/routers/demo.py`](../apps/api/app/routers/demo.py) + live `build_explainer` on novel questions | Default stage run: instant (< 35 ms) 3+ min playback and prepared dive-ins, plus live per-user dive-in generation. | Open `/lesson/demo-solar-system`, `/lesson/demo-dinosaurs`, or `/lesson/demo-heart` from `/` or `/dashboard`, or call `POST /v1/demo/start {"demo": "solar-system"}`. |
| **Tier 2 · `FLAG_DEMO_CACHE=on`** | Enables bare `/lesson/heart` alias + anonymous stage auth fallback if Supabase is unreachable | Upstream auth/DB hiccup or stage rehearsal without Supabase. | Set `FLAG_DEMO_CACHE=on` (`cd apps/api && uv run fastapi cloud env set FLAG_DEMO_CACHE on`, or in local `.env`). |
| **Tier 3 · Offline Web** | Next.js local fixture mode (`NEXT_PUBLIC_API_BASE_URL=""`) | Complete venue Wi-Fi outage — runs 100% locally in the browser with zero network calls. | Switch to pre-opened **Tab 3** (`http://127.0.0.1:3000` with `NEXT_PUBLIC_API_BASE_URL=""`). |
| **Tier 4 · Recorded Backup** | Official [**2-Min Demo Video on Vimeo**](https://vimeo.com/1250995306) (`https://player.vimeo.com/video/1250995306?dnt=1`) + offline H.264 cut [`apps/web/fixtures/demo/recording.mp4`](../apps/web/fixtures/demo/recording.mp4) | Laptop browser crash or audio/PA glitch on stage. | Open [`https://vimeo.com/1250995306`](https://vimeo.com/1250995306) (or click **▶ Watch the 2-min demo** on `/` or `/pitch`), or switch to local `apps/web/fixtures/demo/recording.mp4`. |

---

## 3. Featured Demo Bundles (`apps/web/fixtures/demo/<demo>/`)

All bundles are generated from real upstream runs via [`scripts/build-demo-bundles.py`](../scripts/build-demo-bundles.py) (`Tavily research → F13 Espresso plates → Gemini script → Google DeepMind sandbox + Acorn AST animation verification → locked Gradium voice → 24 kbps MP3`). Legacy bundles `demo-volcano` (`volcano-demo`) and `demo-photosynthesis` (`photosynthesis-demo`) remain available alongside the three featured demos.

| Demo key | Live URL & Lesson ID | Share slug | Scale span (8 chapters) | Blocks & Length | Prepared dive-ins (`explainers.json`) |
|---|---|---|---|---|---|
| `solar-system` | [`/lesson/demo-solar-system`](https://wonderdive.vercel.app/lesson/demo-solar-system) (`demo-solar-system`) | [`/play/solar-system-demo`](https://wonderdive.vercel.app/play/solar-system-demo) | `4.5 billion km` Sun & 8 Planets → `150M km` Orbits → `1.4M km` Solar Core → `230M km` Rocky Worlds → `384,400 km` Moon & Tides → `400M km` Asteroid Belt → `1.4B km` Gas Giants → `4.5B km` Ice Giants | 8 scenes · 16 blocks · **`3m 16s` (`196.2 s`)** · 3 checkpoints · `1.65 MB` | 5 prepared dive-ins (`Saturn's Rings`, `Solar Flares & Auroras`, `Earth's Tilt & Seasons`, `Ocean Tides`, `Jupiter's Great Red Spot`) |
| `dinosaurs` | [`/lesson/demo-dinosaurs`](https://wonderdive.vercel.app/lesson/demo-dinosaurs) (`demo-dinosaurs`) | [`/play/dinosaurs-demo`](https://wonderdive.vercel.app/play/dinosaurs-demo) | `230M yrs` Upright Posture → `180M yrs` Mesozoic Timeline → `12 m` T. rex Anatomy → `1.5 m` Skull & Teeth → `25 m` Sauropod Giants → `2 m` Hips & Tails → `66M yrs` Fossils → `10 km` Asteroid & Birds | 8 scenes · 16 blocks · **`3m 36s` (`216.2 s`)** · 3 checkpoints · `2.31 MB` | 5 prepared dive-ins (`Tail Counterbalance`, `Serrated Teeth & Bite Force`, `Hollow Bones & Air Sacs`, `Iridium K-Pg Layer`, `Feathered Living Dinosaurs`) |
| `heart` | [`/lesson/demo-heart`](https://wonderdive.vercel.app/lesson/demo-heart) (`demo-heart`, alias `heart`) | [`/play/heart-demo`](https://wonderdive.vercel.app/play/heart-demo) | `1.7 m` Double-Loop Circulation → `12 cm` Four Chambers → `3 cm` Valves & Lub-Dub → `10 cm` Electrical Path → `1 mm` Blood Vessels → `8 µm` Red Blood Cells → `80 µm` Cardiac Muscle → `1.7 m` Exercise Adaptation | 8 scenes · 16 blocks · **`3m 09s` (`188.8 s`)** · 3 checkpoints · `2.02 MB` | 5 prepared dive-ins (`Red Blood Cells & Hemoglobin`, `Coronary Arteries`, `ECG Waves`, `Venous Valves`, `Cardiac Mitochondria & ATP`) |

---

## 4. Verification Checklist

```bash
# 1. Offline contract, duration (>= 120s), Acorn AST, and 2D spatial-area verification (< 2 s)
cd apps/api && uv run python ../../scripts/build-demo-bundles.py --verify-only
cd apps/api && uv run python -m app.routers.demo --verify

# 2. Live API health & demo status
curl -s http://127.0.0.1:8000/v1/health | jq '{ok, configured, flags}'
curl -s http://127.0.0.1:8000/v1/demo/status | jq '{enabled, ready, available_demos, total_bundle_bytes}'

# 3. Clean secrets scan
npm run security:scan
```
