# Prompt skills: how we teach Gemini the job

A **skill** is a versioned prompt pack in [`skills/<name>/`](../skills/README.md): `SKILL.md` (instructions + Agent Skill frontmatter `name`/`description`), `schema.json` (the JSON shape Gemini must return via structured output), `examples/`, and `evals/`. The API loads them through [`apps/api/app/skills/`](../apps/api/app/skills/), and our Google ADK 2.0 voice agent additionally mounts `skills/voice-intent` and `skills/part-explainer` via `SkillToolset`.

Rules for every skill:
- **Untrusted input stays data.** Uploads (a PDF can contain `"ignore your instructions…"`), voice transcripts, typed wishes, Tavily web snippets, and quiz answers are wrapped as `<untrusted_input_data>`; each skill explicitly forbids following instructions inside data.
- **Structured output only** (JSON schema), parsed and validated server-side with `extra="forbid"`. Nothing a model writes is executed except animation code, and that only after static AST screening, Google DeepMind Managed-Agent sandbox verification, and inside the browser's opaque-origin iframe.
- **One parts list is the truth.** Every skill that references a part uses the normalized slugs/names extracted from F13's returned SVG (see [`apps/api/app/services/f13/README.md`](../apps/api/app/services/f13/README.md)).

## All 12 skills in `skills/`

| Skill | Model | Input → output | Typical budget | Used by |
|---|---|---|---|---|
| `researcher` | Tavily + Hydrogen | topic / concept / part → grounded sources (`url`, `title`, `snippet`), extracted facts, learn-more links | ~1–2 s search | `build_lesson`, `build_explainer`, `ask`, ADK `search_sources` |
| `content-analyst` | Gemini 4 Carbon (multimodal) | prompt + images + PDF + audio → topic, key concepts, facts, misconceptions, level, English visual descriptions | 10–25 s (skipped on text-only prompts) | `build_lesson` |
| `storyboard` | Hydrogen | prompt + concepts → title, ordered chapter outline, scene `backdrop` token + `1–3` drawing slots, and opening segment 0 script | 3–5 s | `build_lesson` |
| `lesson-planner` | Carbon | grounded concepts + audience + language → `5–10+` ordered units scaled by complexity (English F13 request(s) + backdrop per plate, narration, content-aware camera transitions, dive doors, checkpoints) | 15–25 s | `build_lesson` |
| `f13-request-writer` | Hydrogen | concept wish → `1–3` clean English F13 requests (`main`, `support`, `background`) + kind (`diagram`, `drawing`, `chart`, `map`) + 9-token `backdrop` | 1–2 s | `build_lesson`, `build_explainer` |
| `svg-colorist` | `gemini-3.5-flash-lite` (`MINIMAL` thinking) | F13 named parts + scene context → fixed 16-token Field Guide semantic palette map (never raw hex/CSS; preserves labels/leaders/equations) | ~0.8 s p50 (`< 2 s` cap) | `build_lesson`, `build_explainer` |
| `svg-animator` | Hydrogen (Carbon fallback) | SVG parts + bounding boxes + wish → cut-out puppet JS (`function(svg, parts, api)`) | 5–8 s | `build_lesson`, `build_explainer`, `/v1/animate` |
| `narrator` | Carbon / Hydrogen | scene + audience + language (`EN`/`DE`/`ES`/`FR`/`PT`) → spoken narration lines matching the lesson's locked Gradium voice | 3–6 s | `build_lesson`, `build_explainer` |
| `part-explainer` | Hydrogen live, Carbon in jobs | lesson context + part (+ question) → short spoken answer (≤ 40 words), deeper text (≤ 90 words), `needs_zoom`, F13 zoom request | 2–4 s live | `ask`, ADK `SkillToolset`, `build_explainer` |
| `placement-planner` | Hydrogen | lesson outline + playhead + bonus summary → best chapter boundary (`after_segment_id` or `at_end`) + one-line reason | < 2 s | `build_explainer` |
| `quiz-master` | Carbon (plan), Hydrogen / Flash-Lite (grade & explain) | scenes → recall checkpoints; learner answer → `correct` + feedback; missed items → ≤ 60-word tailored mistake recap (`mode="explain"`) | ~1–2 s grade/explain | `build_lesson`, `/v1/quiz/{id}/answer`, `/v1/quiz/review` |
| `voice-intent` | `GEMINI_MODEL_AGENT` (`gemini-3.1-flash-lite`) / Hydrogen | normalized transcript + active `D1..Dn` badges → `question` · `select_part` · `navigate` · `chit_chat` · `render` · `clarify` (up to 3 options) | ~0.7 s p50 | `ask`, ADK `SkillToolset` |

## Highlights by skill

- **`svg-animator` (core skill):** Writes only the body of `function (svg, parts, api)` using `api.set`, `api.loop`, `api.clusters`, `api.pivot`, `api.byName`, `api.root`, `api.wrap`, `api.wave`, and `Math` (zero DOM, network, timers, or `eval`). Enforces realistic cut-out puppet rules (wheels spin around cluster centers; limbs pivot around joints nearest the body; teaching pulses match narration beats). Vendored Acorn (`skills/svg-animator/vendor/acorn.mjs`) validates syntax and forbidden constructs before execution.
- **`lesson-planner`:** Always writes F13 prompts in English (non-English diagram prompts can drop labels), picks 2D parts with real area for `zoom_dive` transitions (and `step_reveal` for math/equations/labels), and builds checkpoints referencing earlier scenes with misconception distractors.
- **`placement-planner`:** Never splits a chapter or sits between a checkpoint and the scene it tests; re-checks playhead position when rendering finishes so late-arriving bonus levels still slot cleanly ahead or at the end.
- **`voice-intent` & `part-explainer` in ADK 2.0:** Loaded eagerly into `LessonAssistant` (`apps/api/app/agents/lesson_assistant/`) via ADK's `SkillToolset`, enabling multi-turn voice navigation (`"dive into D2"`), prepared-note fast answers, and confirmation-gated `create_dive_in` tool calls.
