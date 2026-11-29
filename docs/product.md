# Wonderdive

> **Learning doesn't have to be boring.** Wonderdive turns any topic, photo, PDF, or voice note into an interactive video lesson that plays like a game.
> Big Berlin Hack 2026 · Track F13 · Live at [wonderdive.vercel.app](https://wonderdive.vercel.app)

## The message
- **Learning doesn't have to be boring.** A lesson is an interactive video that feels like a game, not a passive lecture.
- **Every vector plate is alive:** F13 drawings sketch themselves stroke by stroke, animated by Gemini code verified in a Google DeepMind sandbox, and every named part can be paused, pointed at, asked about, and dived into.
- **You learn by playing:** chapters, `D1`/`D2` dive targets, 10 s ticking checkpoints (+XP & streaks on hits, strike & continue on misses with an AI recap at the end), and a shareable multiplayer leaderboard.
- **Grounded and inspectable:** facts are researched with Tavily (with Sources and "Learn more" links), and the **"How it was made"** proof panel shows the exact F13 plate, Gemini animation code, sandbox verdict, and Gradium voice for every plate.

## The one-liner
Type a topic or drop in a photo, PDF, or voice note: Wonderdive turns it into a **narrated interactive video lesson that draws itself**, with a **voice agent for Q&A with tool use** that answers out loud, dives into parts, navigates, and builds new dive-ins while you win points at checkpoints.

## Why it matters
Explainer videos are one-way: when a student doesn't understand a detail, they rewind, give up, or open five tabs. Textbook diagrams are frozen. Wonderdive's lessons are built from **F13 vectors with named parts**: every valve, layer, or structure is a real addressable object, so the player can pause, point, explain, zoom into 2D parts (or step-reveal equations), generate live bonus levels, and quiz — things a pixel video cannot do.

## Audience & language
- **Audiences:** `Teen` (default — clear, exam-aware), `Adult` (deeper precision), and `Kid` (playful, shorter sentences; microphone never opens automatically on hover in Kid mode for privacy).
- **Languages at the start:** `EN` (English), `DE` (Deutsch), `ES` (Español), `FR` (Français), and `PT` (Português) — auto-detected from browser locale, switchable right in the composer, persisted locally, and used across narration, labels, captions, quizzes, and voice Q&A.

## How it plays like a game
| Game element | In Wonderdive |
|---|---|
| **Chapters & levels** | `5–10+` ordered units scaled by complexity; `1–3` composed F13 drawings per plate over fixed-palette scene backdrops; content-aware camera transitions (`zoom_dive` on 2D parts with area, `step_reveal` on math/labels, `morph`, `pan`, `fade`) |
| **HUD** | Scale meter (e.g. `4.5 billion km` → `1.4 million km` or `1.7 m` → `8 µm`), chapter & block timeline, XP bar, streak flame, strikes |
| **Dive doors (`D1`/`D2`…)** | Reading-order `D1`/`D2` badges on key parts; tap a badge or say *"dive into D2"* |
| **Bonus levels** | Instant prepared dive-ins on key parts + live-generated dive-ins for any part, drawn SVG region, or brand-new question — shown as a blinking construction row in the chapters strip while playback continues |
| **Checkpoints (`10 s`)** | 10 s ticking questions about earlier scenes; right answers award XP and grow your streak; misses or timeouts log a strike (`✗`), show a 1-line why, and continue—followed by a tailored AI mistakes recap (`POST /v1/quiz/review`) + Rewatch links on the EndScreen |
| **Proof & side quests** | Fail-closed animation verification: `"Animated by Gemini · checked in Google DeepMind sandbox"` opens **"How it was made"** beside the stage (only displaying verified provenance; unverified plates fall back cleanly to native draw-on); Tavily powers Sources and "Learn more" links |
| **Multiplayer** | Share `/play/<slug>`: friends or a classroom join with just a nickname (no sign-up), play the **same Field Guide lesson** (voice agent, private dive-ins, quiz checkpoints), and compare scores on the EndScreen leaderboard |

## Visual style
Wonderdive uses the warm paper **Field Guide** identity ([`docs/branding/README.md`](branding/README.md)) across landing, dashboard, lesson stage, and shared-play Join Gate:

| Lesson visual style | Speed | What it is |
|---|---|---|
| **Cut-out (default)** | Fastest | F13 vector plates drawn stroke by stroke, parts animated like paper cut-outs by sandbox-verified Gemini code |
| **Photo reveal** | +2–7 s / plate | F13 `photo: true` wipe from diagram to photographic reference |
| **Clips (`FLAG_OMNI_CLIPS`)** | Off by default (+~30 s) | Optional Gemini Omni video inserts between vector chapters |

## User journeys
1. **Create (or watch a demo).** On `/` (`https://wonderdive.vercel.app`), type a topic, optionally attach an image, PDF, or audio note, pick audience/style/language, and click **Create video** — or launch one of the 3 featured > 3 min demos ([**Solar System**](https://wonderdive.vercel.app/lesson/demo-solar-system), [**Dinosaurs**](https://wonderdive.vercel.app/lesson/demo-dinosaurs), [**Heartbeat**](https://wonderdive.vercel.app/lesson/demo-heart)).
2. **Watch ordered build stages & play gap-free.** On `/lesson/[id]`, ordered stages (**Researching → Planning → Building blocks `n/N`**) preview sources, chapter titles, and the first F13 drawing; **`▶ Play`** unlocks as soon as 2–3 units (~30%) are ready and the ETA model predicts remaining blocks stay ahead of playback.
3. **Talk to the voice agent (Q&A + tool use).** Hover/pause, click a part, or tap **`🎙 Talk to AI`**. Live mic audio streams to Gradium STT via a single-use EU token (keeping the mic open on cursor-out when engaged, with clean typing fallback if mic permission is denied). In production (`FLAG_ADK_AGENT=on`), unambiguous commands and prepared parts resolve in ~10–35 ms while open Q&A and tool calls (`create_dive_in`, `navigate`, `answer_about_part`, `search_sources`, `ask_clarification`) run on Google ADK 2.0 (`GEMINI_MODEL_AGENT`, ~0.7 s p50).
4. **Generate a bonus dive-in without stopping.** Ask something new (or click **`✨ Create dive-in`** on a part or drawn region). A blinking construction row appears in the chapters strip while Tavily + F13 + Gemini + DeepMind sandbox + Gradium build the bonus scene and `placement-planner` slots it at the next clean chapter boundary.
5. **Prove it at 10 s checkpoints.** Answer 10 s ticking questions; right answers award XP and streaks; wrong answers or timeouts log a strike and keep moving, with a tailored AI mistakes recap (`POST /v1/quiz/review`) at the end.
6. **Finish, share & climb the leaderboard.** Click **Share** for a `/play/<slug>` link; friends join by nickname, play the same Field Guide lesson (voice agent, private dive-ins, quiz), and compare scores on the EndScreen leaderboard.

For the 2-minute live stage script and 4-tier fallback plan, see [demo.md](demo.md).
