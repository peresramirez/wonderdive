# supabase/

Supabase configuration, Postgres schema, Row-Level Security (RLS), `leaderboard` view, Storage buckets, Realtime setup,
heart demo seed, and pgTAP tests for **Wonderdive** (`docs/architecture.md` §8–§10).

## Layout

| File | Purpose |
|---|---|
| `config.toml` | Local + remote Supabase config (`project_id = "wonderdive"`, `[auth] enable_anonymous_sign_ins = true`, Postgres 17, seed enabled) |
| `migrations/20261128000100_schema.sql` | All 13 tables in §8 (`profiles`, `lessons`, `jobs`, `lesson_sources`, `lesson_players`, `uploads`, `scenes`, `parts`, `explainers`, `segments`, `quizzes`, `attempts`, `points_ledger`), indexes, and auto-sync triggers |
| `migrations/20261128000200_rls_and_views.sql` | Recursion-free `SECURITY DEFINER` helpers, RLS on all 13 tables, and `public.leaderboard` (`security_invoker = true`) |
| `migrations/20261128000300_storage_and_realtime.sql` | Storage buckets (`uploads`, `assets`), Storage RLS, and `supabase_realtime` publication + Broadcast authorization |
| `seed.sql` | Pre-built **"Journey Into a Heartbeat"** demo lesson (`11111111-1111-4111-8111-111111111111`, slug `heart-demo`, 6 scenes, 12 segments, 46 parts, 3 sources, 3 checkpoints, sample leaderboard) |
| `tests/rls_and_schema_test.sql` | pgTAP test suite proving RLS isolation, shared-slug access, server-only writes (`segments`, `lesson_sources`, `points_ledger`, `jobs`, `explainers`), and leaderboard tie-breaking |

## Storage buckets (public vs signed decision)

| Bucket | Public? | Max size | Allowed types | Why |
|---|---|---|---|---|
| `uploads` | **Private (`public = false`)** | 25 MiB | PNG, JPEG, WebP, PDF, MP3, WAV, WebM, OGG | Learner study notes, photos, PDFs, and voice notes are sensitive (`docs/flags.md` §4). Browsers upload directly via short-lived signed upload URLs issued by `POST /v1/uploads/sign`; only the API reads them. |
| `assets` | **Private (`public = false`)** | 50 MiB | SVG, PNG/JPEG/WebP, WAV/MP3/OGG/WebM, JS/JSON, MP4 | Served via **signed read URLs** from `GET /v1/lessons/{id}` (`docs/api.md`, Issue #8), plus Storage RLS read for `lessons/<lesson_id>/...` when `can_read_lesson(lesson_id)` is true. Keeping `assets` private ensures private lessons derived from personal uploads cannot be fetched by guessing object paths, and revoking sharing (`visibility = 'private'`) immediately blocks unsigned access. |

## Realtime contract (for API `#8`/`#16`/`#18`/`#19` and Web `#12`/`#15`)

- **Canonical Broadcast channel per lesson**: `lesson:{lesson_id}` (matching `docs/api.md`).
  - Broadcast event names: `job.progress`, `story.ready`, `segment.building`, `segment.ready`, `scene.ready`, `lesson.ready`, `explainer.ready`, `leaderboard.updated` / `leaderboard.changed`, `job.failed`.
- **Postgres Changes (`supabase_realtime` publication)**:
  - Published tables (`REPLICA IDENTITY FULL`): `public.segments`, `public.jobs`, `public.lesson_players`, `public.points_ledger`, `public.scenes`, `public.explainers`, `public.lessons`.
  - Every published child table (including `segments`, via `trg_segments_sync_lesson_id`) carries `lesson_id`, so clients can subscribe with `filter: "lesson_id=eq.<lesson_id>"`.

## Local development & tests

```bash
supabase start
supabase db reset        # applies migrations + seed.sql cleanly
supabase test db         # runs pgTAP suite in supabase/tests/
```
