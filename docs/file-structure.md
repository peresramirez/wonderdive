# File structure

✅ implemented & active · 📚 reference prototype (excluded from prod deploys and CodeQL)

```text
wonderdive/                            Big Berlin Hack 2026 monorepo (Track F13)
├── README.md · SECURITY.md            ✅ judge-ready overview, 5-min setup, security & audit summary
├── package.json                       ✅ root scripts: security:scan, security:audit, labs helpers
├── .env.example                       ✅ server-only env template (.env is git-ignored)
├── .githooks/ · .gitleaks.toml · scripts/   ✅ secret scanner, demo bundle builder, git hooks
├── .github/workflows/                 ✅ security.yml (secrets, hygiene, bundle/CSP, audits, CodeQL, Bandit), tests.yml
│
├── docs/                              ✅ README · product · architecture · api · flags · demo · skills · logging · file-structure · roadmap · names
│   ├── branding/                      ✅ Field Guide visual kit, CSS tokens, screen patterns
│   └── pitch/                         ✅ interactive pitch deck source & build script (served at /pitch)
│
├── apps/
│   ├── api/                           ✅ FastAPI backend → FastAPI Cloud
│   │   ├── pyproject.toml · uv.lock   ✅ Python 3.11–3.13, uv, fastapi[standard], google-genai, google-adk, gradium, supabase (uv.lock for local/CI; exclude when deploying to FastAPI Cloud)
│   │   ├── app/
│   │   │   ├── main.py                ✅ FastAPI app, CORS, InteractionLogMiddleware, sandbox pre-warm, router autodiscovery, /v1/health
│   │   │   ├── core/                  ✅ config (settings, flags, SecretRedactingFilter), security (JWT, rate_limit), logging, interaction_log (HMAC user hash), errors, jobs
│   │   │   ├── routers/               ✅ uploads, lessons, ask, agent (ADK), voice, animate, explainer, quiz (+review), points, share, play, demo, _access
│   │   │   ├── agents/lesson_assistant/ ✅ Google ADK 2.0 voice agent (fast_path.py, normalize.py, SkillToolset, 6 tools, max_llm_calls=3, session trimming, confirmation)
│   │   │   ├── models/                ✅ Pydantic v2 API contract models (extra="forbid")
│   │   │   ├── skills/                ✅ loader & runner for /skills packs
│   │   │   ├── jobs/                  ✅ build_lesson, build_explainer, verify_animation, lanes, audit_audio
│   │   │   └── services/
│   │   │       ├── f13/               ✅ Espresso API client + README.md
│   │   │       ├── compose.py         ✅ 1–3 F13 drawing plate composer + 9-token Field Guide scene backdrops
│   │   │       ├── colorize.py        ✅ 16-token semantic Field Guide SVG colorist (< 2 s, preserves labels/leaders)
│   │   │       ├── pdf.py             ✅ PDF text/image grounding extractor for uploaded documents
│   │   │       ├── gemini/            ✅ LLM roles, image, video, pre-warmed Managed-Agent sandbox
│   │   │       ├── gradium/           ✅ 2-lane TTS pool, locked voices, region-pinned single-use STT tokens
│   │   │       ├── supabase/          ✅ Postgres, signed Storage URLs, Realtime
│   │   │       └── tavily/            ✅ search, extract, crawl: grounded research & learn-more links
│   │   └── tests/                     ✅ pytest unit, contract, security, ADK, sandbox, compose, shared-access, and multi-demo suites
│   │
│   └── web/                           ✅ Next.js App Router frontend → Vercel
│       ├── app/                       ✅ page.tsx (Field Guide landing) · dashboard/ · lesson/[id]/ · play/[slug]/ (Field Guide LessonShell)
│       ├── components/                ✅ create/ · landing/ · dashboard/ · player/ (HowItWasMade, camera-transitions, badges) · voice/ · quiz/ · hud/ · leaderboard/ · shell/ (BuildProgress)
│       ├── fixtures/                  ✅ offline heart fixture + demo/{solar-system,dinosaurs,heart,volcano,photosynthesis}/ cached bundles
│       ├── lib/                       ✅ api, build-eta, env, flags (/v1/health), gradium-mic, audio-unlock, player-store, realtime, sandbox, svg-sanitize, types
│       ├── middleware.ts              ✅ per-request cryptographic nonce CSP, SHA-256 /pitch CSP, HSTS, Permissions-Policy
│       └── public/                    ✅ sandbox.html (opaque-origin runtime + Acorn), worklets/pcm-processor.js, pitch-deck.html, brand/ & landing/ assets
│
├── skills/                            ✅ 12 versioned Gemini prompt packs (SKILL.md, schema.json, examples/, evals/)
│                                         content-analyst · f13-request-writer · lesson-planner · narrator · part-explainer ·
│                                         placement-planner · quiz-master · researcher · storyboard · svg-animator · svg-colorist · voice-intent
├── supabase/                          ✅ migrations/ (schema, RLS + leaderboard views, Storage & Realtime, unlisted-by-slug) · seed/
│
└── labs/                              📚 reference prototypes (not deployed)
    ├── zoom-theatre/                  📚 early theatre prototype
    ├── f13-playground/                📚 F13 timing & animation sandbox (npm run playground)
    ├── field-guide-landing/           📚 Field Guide landing & voice prototype
    ├── examples/                      📚 game-mode examples
    └── gemini-node/                   📚 Node Gemini reference clients (npm run gemini:check)
```

