-- Wonderdive core schema (docs/architecture.md §8)
-- Tables: profiles, lessons, jobs, lesson_sources, lesson_players, uploads,
--         scenes, parts, explainers, segments, quizzes, attempts, points_ledger.

create extension if not exists pgcrypto;

-- ── Shared trigger helpers ──────────────────────────────────────────────────

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ── 1. profiles ─────────────────────────────────────────────────────────────

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text,
  audience text not null default 'teen' check (audience in ('kid', 'teen', 'adult')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger trg_profiles_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

-- Automatically provision a profile row whenever an auth user (email or anonymous) is created.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, display_name, audience)
  values (
    new.id,
    nullif(btrim(coalesce(new.raw_user_meta_data ->> 'display_name', new.raw_user_meta_data ->> 'name', '')), ''),
    case
      when (new.raw_user_meta_data ->> 'audience') in ('kid', 'teen', 'adult')
        then new.raw_user_meta_data ->> 'audience'
      else 'teen'
    end
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ── 2. lessons ──────────────────────────────────────────────────────────────

create table public.lessons (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles(id) on delete cascade,
  title text not null default '',
  prompt text not null default '',
  audience text not null default 'teen' check (audience in ('kid', 'teen', 'adult')),
  style text not null default 'cutout' check (style in ('cutout', 'clips', 'photo')),
  language text not null default 'en',
  outro text,
  status text not null default 'queued' check (status in ('queued', 'building', 'ready', 'failed')),
  share_slug text unique check (share_slug is null or share_slug ~ '^[a-zA-Z0-9_-]{3,64}$'),
  visibility text not null default 'private' check (visibility in ('private', 'unlisted', 'public')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index idx_lessons_owner_id on public.lessons(owner_id);
create index idx_lessons_visibility on public.lessons(visibility) where visibility in ('public', 'unlisted');

create trigger trg_lessons_updated_at
  before update on public.lessons
  for each row execute function public.set_updated_at();

-- ── 3. jobs ─────────────────────────────────────────────────────────────────

create table public.jobs (
  id uuid primary key default gen_random_uuid(),
  lesson_id uuid not null references public.lessons(id) on delete cascade,
  kind text not null check (kind in ('build_lesson', 'build_explainer', 'verify_animation', 'make_clip')),
  status text not null default 'queued' check (status in ('queued', 'running', 'ready', 'succeeded', 'failed')),
  stage text,
  pct integer not null default 0 check (pct between 0 and 100),
  message text,
  input jsonb not null default '{}'::jsonb,
  output jsonb not null default '{}'::jsonb,
  timings jsonb not null default '{}'::jsonb,
  error jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index idx_jobs_lesson_id on public.jobs(lesson_id);
create index idx_jobs_status on public.jobs(status);

create trigger trg_jobs_updated_at
  before update on public.jobs
  for each row execute function public.set_updated_at();

-- ── 4. lesson_sources ───────────────────────────────────────────────────────

create table public.lesson_sources (
  id uuid primary key default gen_random_uuid(),
  lesson_id uuid not null references public.lessons(id) on delete cascade,
  url text not null,
  title text not null default '',
  snippet text not null default '',
  used_for text,
  part_key text,
  created_at timestamptz not null default now()
);

create index idx_lesson_sources_lesson_id on public.lesson_sources(lesson_id);

-- ── 5. lesson_players ───────────────────────────────────────────────────────

create table public.lesson_players (
  lesson_id uuid not null references public.lessons(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  display_name text not null check (char_length(btrim(display_name)) >= 1 and char_length(display_name) <= 24),
  hidden boolean not null default false,
  joined_at timestamptz not null default now(),
  primary key (lesson_id, user_id)
);

create index idx_lesson_players_user_id on public.lesson_players(user_id);

-- ── 6. uploads ──────────────────────────────────────────────────────────────
-- Note: POST /v1/uploads/sign creates an upload row before POST /v1/lessons attaches lesson_id,
-- so lesson_id is nullable and owner_id tracks the uploader from creation time.

create table public.uploads (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid references public.profiles(id) on delete cascade,
  lesson_id uuid references public.lessons(id) on delete cascade,
  kind text not null check (kind in ('image', 'pdf', 'audio')),
  filename text,
  mime_type text,
  bytes integer check (bytes is null or (bytes > 0 and bytes <= 26214400)),
  storage_path text not null,
  analysis jsonb,
  created_at timestamptz not null default now()
);

create index idx_uploads_owner_id on public.uploads(owner_id);
create index idx_uploads_lesson_id on public.uploads(lesson_id);

create or replace function public.sync_upload_owner_id()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.owner_id is null then
    if new.lesson_id is not null then
      select l.owner_id into new.owner_id
      from public.lessons l
      where l.id = new.lesson_id;
    end if;
    if new.owner_id is null then
      new.owner_id := auth.uid();
    end if;
  end if;
  return new;
end;
$$;

create trigger trg_uploads_sync_owner
  before insert or update on public.uploads
  for each row execute function public.sync_upload_owner_id();

-- ── 7. scenes ───────────────────────────────────────────────────────────────

create table public.scenes (
  id uuid primary key default gen_random_uuid(),
  lesson_id uuid not null references public.lessons(id) on delete cascade,
  idx integer not null check (idx >= 0),
  title text,
  f13_request text not null default '',
  svg_path text,
  narration text not null default '',
  audio_path text,
  animation_code text,
  dive_part text,
  scale text,
  created_at timestamptz not null default now(),
  unique (lesson_id, idx)
);

create index idx_scenes_lesson_id on public.scenes(lesson_id);

-- ── 8. parts ────────────────────────────────────────────────────────────────

create table public.parts (
  id uuid primary key default gen_random_uuid(),
  scene_id uuid not null references public.scenes(id) on delete cascade,
  part_key text not null,
  name text not null,
  note text not null default '',
  note_audio_path text,
  created_at timestamptz not null default now(),
  unique (scene_id, part_key)
);

create index idx_parts_scene_id on public.parts(scene_id);

-- ── 9. explainers ───────────────────────────────────────────────────────────

create table public.explainers (
  id uuid primary key default gen_random_uuid(),
  part_id uuid not null unique references public.parts(id) on delete cascade,
  job_id uuid references public.jobs(id) on delete set null,
  status text not null default 'queued' check (status in ('queued', 'building', 'ready', 'failed')),
  scenes jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index idx_explainers_job_id on public.explainers(job_id);

create trigger trg_explainers_updated_at
  before update on public.explainers
  for each row execute function public.set_updated_at();

-- ── 10. segments ────────────────────────────────────────────────────────────
-- lesson_id is denormalized onto segments (auto-populated from scenes.lesson_id by trigger)
-- so Realtime Postgres Changes can filter directly on `lesson_id=eq.<uuid>` without joins.

create table public.segments (
  id uuid primary key default gen_random_uuid(),
  scene_id uuid not null references public.scenes(id) on delete cascade,
  lesson_id uuid not null references public.lessons(id) on delete cascade,
  explainer_id uuid references public.explainers(id) on delete cascade,
  idx integer not null check (idx >= 0),
  start_ms integer not null default 0 check (start_ms >= 0),
  duration_ms integer not null default 0 check (duration_ms >= 0),
  narration text not null default '',
  audio_path text,
  animation_path text,
  camera jsonb not null default '{}'::jsonb,
  highlights jsonb not null default '[]'::jsonb,
  captions jsonb not null default '[]'::jsonb,
  status text not null default 'queued' check (status in ('queued', 'building', 'ready', 'failed')),
  timings jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (scene_id, idx)
);

create index idx_segments_lesson_id_idx on public.segments(lesson_id, idx);
create index idx_segments_scene_id on public.segments(scene_id);

create or replace function public.sync_segment_lesson_id()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_scene_lesson_id uuid;
begin
  select s.lesson_id into v_scene_lesson_id
  from public.scenes s
  where s.id = new.scene_id;

  if v_scene_lesson_id is null then
    raise exception 'Scene % does not exist', new.scene_id;
  end if;

  new.lesson_id := v_scene_lesson_id;
  return new;
end;
$$;

create trigger trg_segments_sync_lesson_id
  before insert or update of scene_id, lesson_id on public.segments
  for each row execute function public.sync_segment_lesson_id();

create trigger trg_segments_updated_at
  before update on public.segments
  for each row execute function public.set_updated_at();

-- ── 11. quizzes ─────────────────────────────────────────────────────────────

create table public.quizzes (
  id uuid primary key default gen_random_uuid(),
  lesson_id uuid not null references public.lessons(id) on delete cascade,
  after_scene integer not null check (after_scene >= 0),
  about_scene integer not null check (about_scene >= 0),
  replay_ms integer not null default 0 check (replay_ms >= 0),
  question text not null,
  options jsonb not null default '[]'::jsonb,
  answer text not null,
  explanation text,
  created_at timestamptz not null default now()
);

create index idx_quizzes_lesson_id on public.quizzes(lesson_id);

-- ── 12. attempts ────────────────────────────────────────────────────────────

create table public.attempts (
  id uuid primary key default gen_random_uuid(),
  quiz_id uuid not null references public.quizzes(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  answer text not null check (char_length(answer) <= 80),
  correct boolean not null default false,
  response_ms integer check (response_ms is null or response_ms >= 0),
  feedback text,
  created_at timestamptz not null default now()
);

create index idx_attempts_quiz_id on public.attempts(quiz_id);
create index idx_attempts_user_id_created_at on public.attempts(user_id, created_at desc);

-- ── 13. points_ledger ───────────────────────────────────────────────────────
-- Append-only ledger written solely by the API service role.

create table public.points_ledger (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  lesson_id uuid not null references public.lessons(id) on delete cascade,
  quiz_id uuid references public.quizzes(id) on delete set null,
  delta integer not null,
  reason text not null default '',
  created_at timestamptz not null default now()
);

create index idx_points_ledger_lesson_user on public.points_ledger(lesson_id, user_id, created_at);
create index idx_points_ledger_user_created on public.points_ledger(user_id, created_at desc);
