# apps/web: Wonderdive web app (Next.js, Vercel)

Interactive game-like video lesson frontend for **Wonderdive** ("Learning doesn't have to be boring").

## Quick start

```bash
cd apps/web
npm install
npm run dev        # http://localhost:3000 (fixture mode when NEXT_PUBLIC_API_BASE_URL is unset)
npm run lint       # ESLint
npm test           # Vitest unit & component tests
npm run build      # Next.js production build
npm run test:e2e   # Playwright smoke tests
```

## Public environment variables (the ONLY allowed `NEXT_PUBLIC_*` vars)

- `NEXT_PUBLIC_API_BASE_URL` — FastAPI base URL (unset = offline fixture mode reading `fixtures/`)
- `NEXT_PUBLIC_SUPABASE_URL` — Supabase project URL for Realtime + signed uploads
- `NEXT_PUBLIC_SUPABASE_ANON_KEY` — Supabase public anon key (safe with RLS enabled on all tables)

Never place F13, Gemini, Gradium, Tavily, or Supabase service-role keys in `apps/web` or any `NEXT_PUBLIC_*` variable.

## Routes & Ownership

- `/` (`app/page.tsx`, `components/create/CreatePanel.tsx`) — mission launcher, chat prompt + uploads, audience & style
- `/lesson/[id]` (`app/lesson/[id]/page.tsx`) — dark theatre stage hosting `<Player/>`, `<VoiceLayer/>`, `<QuizLayer/>`, `<Hud/>`, and right-rail `<LeaderboardPanel/>` toggle
- `/play/[slug]` (`app/play/[slug]/page.tsx`, `components/leaderboard/JoinGate.tsx`) — nickname gate into shared multiplayer lesson
- `lib/player-store.ts` — Zustand state machine (`building | playing | paused | listening | answering | quiz | diving | branch | ended`) + typed event emitter
- `lib/api.ts` — typed FastAPI client with automatic fixture fallback
- `lib/realtime.ts` — `subscribe(lessonId, handler)` via Supabase Realtime or fixture event replay
- `lib/flags.ts` — public feature flags from `/v1/health` (all enabled in fixture mode)
