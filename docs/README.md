# Docs

**Wonderdive: learning doesn't have to be boring.** Type a topic or drop in a photo, PDF, or voice note, and get an
interactive video lesson that draws itself and plays like a game—with a **voice agent for Q&A with tool use** you can
ask anything: it answers out loud about any part or the lesson and uses tools (`create_dive_in`, `navigate`,
`answer_about_part`, `search_sources`, `ask_clarification`) to dive in, navigate, fetch *"Learn more"* links, and build
new dive-ins for you. Answer checkpoints for points and share the lesson with a live leaderboard.

## Read in this order
1. [product.md](product.md): what we build, for whom, the game loop, user journeys, and features.
2. [architecture.md](architecture.md): Mermaid diagrams for system context, components, progressive block building,
   voice agent for Q&A with tool use (Gradium + Google ADK 2.0), bonus levels, quizzes, player states, data model, share + leaderboard, and deployment.
3. [api.md](api.md): full HTTP & Supabase Realtime contract between `apps/web` and `apps/api` (including `/v1/demo/*`
   and `/v1/lessons/{id}/agent`).
4. [partner-tech.md](partner-tech.md): exact partner-technology verification table (F13, Google DeepMind Gemini/Sandboxes/ADK, Gradium, Tavily, Aikido → file paths, symbols, endpoints, and verification commands).
5. [flags.md](flags.md): service limits, hackathon partner scope, security/privacy rules, and every feature flag
   (`FLAG_DEMO_CACHE`, `FLAG_ADK_AGENT`, and all `/v1/health` flags).
6. [demo.md](demo.md): 2-minute stage script, the 3 featured > 3 min demos ([`solar-system`](https://wonderdive.vercel.app/lesson/demo-solar-system), [`dinosaurs`](https://wonderdive.vercel.app/lesson/demo-dinosaurs), [`heart`](https://wonderdive.vercel.app/lesson/demo-heart)),
   per-user live dive-in overlays, and 4-tier fallback ladder.
7. [skills.md](skills.md): the 12 versioned Gemini prompt packs in `skills/` (including `svg-colorist` and ADK `SkillToolset` integration).
8. [logging.md](logging.md): structured JSON request and stage logs for `fastapi cloud logs`.
9. [file-structure.md](file-structure.md): repository map of implemented modules, fixtures, migrations, and prototypes.
10. [roadmap.md](roadmap.md): hackathon build timeline and cut-line reference.
11. [names.md](names.md): naming notes (chosen: **Wonderdive**).
12. [Field Guide brand kit](branding/README.md): approved illustrations, warm paper palette, typography, and screen patterns.
13. [Pitch deck](pitch/README.md): interactive deck served at [`/pitch`](https://wonderdive.vercel.app/pitch).

## Stack at a glance
Next.js on **Vercel** · FastAPI on **FastAPI Cloud** · **Supabase** (auth, Postgres + RLS, storage, realtime) ·
**F13** Espresso (track: vector plates with named parts) · **Google DeepMind** (Gemini 4, Managed-Agent sandboxes,
ADK 2.0 voice agent for Q&A and tool use) · **Gradium** (voice agent EU STT + spoken Q&A replies, locked-voice TTS) · **Tavily**
(quick research: grounded facts, extracts, "Learn more" links) · **Aikido** (security scan).

## Related in the repo
- Root overview & 5-minute setup: [`README.md`](../README.md)
- F13 client and every argument explained: [`apps/api/app/services/f13/README.md`](../apps/api/app/services/f13/README.md)
- API & Web guides: [`apps/api/README.md`](../apps/api/README.md) · [`apps/web/README.md`](../apps/web/README.md)
- Reference prototypes: [`labs/README.md`](../labs/README.md)
- Security architecture & audit: [`SECURITY.md`](../SECURITY.md)
