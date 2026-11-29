-- Wonderdive Row-Level Security (RLS) on every table + leaderboard view
-- Rules (Issue #4, docs/architecture.md §8–§9, docs/flags.md §3–§4):
--   1. Owners read/write their own lessons and lesson content.
--   2. Anyone with the share slug can read a shared lesson (visibility in ('unlisted', 'public')
--      with a non-null share_slug) and join as a player in lesson_players.
--   3. Players write only their own attempts (and cannot modify/delete attempts).
--   4. Everything else (segments, lesson_sources, points_ledger, jobs, explainers writes)
--      via service_role only.

-- ── Recursion-free SECURITY DEFINER access helpers ──────────────────────────

create or replace function public.is_lesson_owner(p_lesson_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.lessons l
    where l.id = p_lesson_id
      and auth.uid() is not null
      and l.owner_id = auth.uid()
  );
$$;

create or replace function public.can_read_lesson(p_lesson_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.lessons l
    where l.id = p_lesson_id
      and (
        (auth.uid() is not null and l.owner_id = auth.uid())
        or (l.visibility in ('unlisted', 'public') and l.share_slug is not null)
      )
  );
$$;

create or replace function public.can_join_lesson(p_lesson_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.lessons l
    where l.id = p_lesson_id
      and auth.uid() is not null
      and (
        l.owner_id = auth.uid()
        or (l.visibility in ('unlisted', 'public') and l.share_slug is not null)
      )
  );
$$;

create or replace function public.can_read_scene(p_scene_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.scenes s
    where s.id = p_scene_id
      and public.can_read_lesson(s.lesson_id)
  );
$$;

create or replace function public.is_scene_owner(p_scene_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.scenes s
    where s.id = p_scene_id
      and public.is_lesson_owner(s.lesson_id)
  );
$$;

create or replace function public.can_read_part(p_part_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.parts p
    join public.scenes s on s.id = p.scene_id
    where p.id = p_part_id
      and public.can_read_lesson(s.lesson_id)
  );
$$;

create or replace function public.can_read_quiz(p_quiz_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.quizzes q
    where q.id = p_quiz_id
      and public.can_read_lesson(q.lesson_id)
  );
$$;

create or replace function public.is_quiz_lesson_owner(p_quiz_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.quizzes q
    where q.id = p_quiz_id
      and public.is_lesson_owner(q.lesson_id)
  );
$$;

create or replace function public.is_player_hidden(p_lesson_id uuid, p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.lesson_players lp
    where lp.lesson_id = p_lesson_id
      and lp.user_id = p_user_id
      and lp.hidden = true
  );
$$;

-- ── Enable RLS on EVERY table ───────────────────────────────────────────────

alter table public.profiles enable row level security;
alter table public.lessons enable row level security;
alter table public.jobs enable row level security;
alter table public.lesson_sources enable row level security;
alter table public.lesson_players enable row level security;
alter table public.uploads enable row level security;
alter table public.scenes enable row level security;
alter table public.parts enable row level security;
alter table public.explainers enable row level security;
alter table public.segments enable row level security;
alter table public.quizzes enable row level security;
alter table public.attempts enable row level security;
alter table public.points_ledger enable row level security;

-- ── 1. profiles policies ────────────────────────────────────────────────────

create policy "profiles_select_own"
  on public.profiles
  for select
  to authenticated
  using (id = auth.uid());

create policy "profiles_insert_own"
  on public.profiles
  for insert
  to authenticated
  with check (id = auth.uid());

create policy "profiles_update_own"
  on public.profiles
  for update
  to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

-- ── 2. lessons policies ─────────────────────────────────────────────────────

create policy "lessons_select_owner_or_shared"
  on public.lessons
  for select
  to anon, authenticated
  using (
    (auth.uid() is not null and owner_id = auth.uid())
    or (visibility in ('unlisted', 'public') and share_slug is not null)
  );

create policy "lessons_insert_owner"
  on public.lessons
  for insert
  to authenticated
  with check (owner_id = auth.uid());

create policy "lessons_update_owner"
  on public.lessons
  for update
  to authenticated
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid());

create policy "lessons_delete_owner"
  on public.lessons
  for delete
  to authenticated
  using (owner_id = auth.uid());

-- ── 3. uploads policies (private to uploader / lesson owner) ────────────────

create policy "uploads_select_owner"
  on public.uploads
  for select
  to authenticated
  using (
    owner_id = auth.uid()
    or (lesson_id is not null and public.is_lesson_owner(lesson_id))
  );

create policy "uploads_insert_owner"
  on public.uploads
  for insert
  to authenticated
  with check (
    (owner_id is null or owner_id = auth.uid())
    and (lesson_id is null or public.is_lesson_owner(lesson_id))
  );

create policy "uploads_update_owner"
  on public.uploads
  for update
  to authenticated
  using (
    owner_id = auth.uid()
    or (lesson_id is not null and public.is_lesson_owner(lesson_id))
  )
  with check (
    owner_id = auth.uid()
    or (lesson_id is not null and public.is_lesson_owner(lesson_id))
  );

create policy "uploads_delete_owner"
  on public.uploads
  for delete
  to authenticated
  using (
    owner_id = auth.uid()
    or (lesson_id is not null and public.is_lesson_owner(lesson_id))
  );

-- ── 4. scenes policies ──────────────────────────────────────────────────────

create policy "scenes_select_readable_lesson"
  on public.scenes
  for select
  to anon, authenticated
  using (public.can_read_lesson(lesson_id));

create policy "scenes_insert_owner"
  on public.scenes
  for insert
  to authenticated
  with check (public.is_lesson_owner(lesson_id));

create policy "scenes_update_owner"
  on public.scenes
  for update
  to authenticated
  using (public.is_lesson_owner(lesson_id))
  with check (public.is_lesson_owner(lesson_id));

create policy "scenes_delete_owner"
  on public.scenes
  for delete
  to authenticated
  using (public.is_lesson_owner(lesson_id));

-- ── 5. segments policies (written by service_role only after sandbox verification) ─

create policy "segments_select_readable_lesson"
  on public.segments
  for select
  to anon, authenticated
  using (public.can_read_lesson(lesson_id));

-- ── 6. parts policies ───────────────────────────────────────────────────────

create policy "parts_select_readable_lesson"
  on public.parts
  for select
  to anon, authenticated
  using (public.can_read_scene(scene_id));

create policy "parts_insert_owner"
  on public.parts
  for insert
  to authenticated
  with check (public.is_scene_owner(scene_id));

create policy "parts_update_owner"
  on public.parts
  for update
  to authenticated
  using (public.is_scene_owner(scene_id))
  with check (public.is_scene_owner(scene_id));

create policy "parts_delete_owner"
  on public.parts
  for delete
  to authenticated
  using (public.is_scene_owner(scene_id));

-- ── 7. explainers policies (written by service_role only) ───────────────────

create policy "explainers_select_readable_lesson"
  on public.explainers
  for select
  to anon, authenticated
  using (public.can_read_part(part_id));

-- ── 8. lesson_sources policies (written by service_role only) ───────────────

create policy "lesson_sources_select_readable_lesson"
  on public.lesson_sources
  for select
  to anon, authenticated
  using (public.can_read_lesson(lesson_id));

-- ── 9. quizzes policies ─────────────────────────────────────────────────────

create policy "quizzes_select_readable_lesson"
  on public.quizzes
  for select
  to anon, authenticated
  using (public.can_read_lesson(lesson_id));

create policy "quizzes_insert_owner"
  on public.quizzes
  for insert
  to authenticated
  with check (public.is_lesson_owner(lesson_id));

create policy "quizzes_update_owner"
  on public.quizzes
  for update
  to authenticated
  using (public.is_lesson_owner(lesson_id))
  with check (public.is_lesson_owner(lesson_id));

create policy "quizzes_delete_owner"
  on public.quizzes
  for delete
  to authenticated
  using (public.is_lesson_owner(lesson_id));

-- ── 10. attempts policies (players write ONLY their own attempts) ───────────

create policy "attempts_select_own_or_lesson_owner"
  on public.attempts
  for select
  to authenticated
  using (
    user_id = auth.uid()
    or public.is_quiz_lesson_owner(quiz_id)
  );

create policy "attempts_insert_own"
  on public.attempts
  for insert
  to authenticated
  with check (
    user_id = auth.uid()
    and public.can_read_quiz(quiz_id)
  );

-- ── 11. lesson_players policies (join shared lesson; owner moderates) ───────

create policy "lesson_players_select_readable_lesson"
  on public.lesson_players
  for select
  to anon, authenticated
  using (
    public.can_read_lesson(lesson_id)
    and (
      not hidden
      or (auth.uid() is not null and user_id = auth.uid())
      or public.is_lesson_owner(lesson_id)
    )
  );

create policy "lesson_players_insert_self_on_shared"
  on public.lesson_players
  for insert
  to authenticated
  with check (
    user_id = auth.uid()
    and hidden = false
    and public.can_join_lesson(lesson_id)
  );

create policy "lesson_players_update_lesson_owner"
  on public.lesson_players
  for update
  to authenticated
  using (public.is_lesson_owner(lesson_id))
  with check (public.is_lesson_owner(lesson_id));

create policy "lesson_players_delete_lesson_owner"
  on public.lesson_players
  for delete
  to authenticated
  using (public.is_lesson_owner(lesson_id));

-- ── 12. points_ledger policies (append-only via service_role ONLY) ──────────

create policy "points_ledger_select_own_or_readable_lesson"
  on public.points_ledger
  for select
  to anon, authenticated
  using (
    (auth.uid() is not null and user_id = auth.uid())
    or public.can_read_lesson(lesson_id)
  );

-- No INSERT/UPDATE/DELETE policies for anon or authenticated on points_ledger:
-- only service_role can write points.

-- ── 13. jobs policies (written by service_role ONLY) ────────────────────────

create policy "jobs_select_readable_lesson"
  on public.jobs
  for select
  to anon, authenticated
  using (public.can_read_lesson(lesson_id));

-- ── Leaderboard view (per lesson: total points, ties broken by earliest) ────

create or replace function public.player_lesson_streak(p_lesson_id uuid, p_user_id uuid)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  with ordered_attempts as (
    select
      a.correct,
      row_number() over (order by a.created_at desc, a.id desc) as rn
    from public.attempts a
    join public.quizzes q on q.id = a.quiz_id
    where q.lesson_id = p_lesson_id
      and a.user_id = p_user_id
      and public.can_read_lesson(p_lesson_id)
  ),
  first_wrong as (
    select min(rn) as wrong_rn
    from ordered_attempts
    where not correct
  )
  select coalesce(
    (
      select count(*)::integer
      from ordered_attempts oa
      cross join first_wrong fw
      where oa.correct
        and (fw.wrong_rn is null or oa.rn < fw.wrong_rn)
    ),
    0
  );
$$;

create or replace view public.leaderboard
with (security_invoker = true)
as
with ledger_totals as (
  select
    pl.lesson_id,
    pl.user_id,
    coalesce(sum(pl.delta), 0)::integer as total_points,
    min(pl.created_at) as first_scored_at,
    max(pl.created_at) as last_scored_at
  from public.points_ledger pl
  group by pl.lesson_id, pl.user_id
),
participants as (
  select
    lp.lesson_id,
    lp.user_id,
    lp.display_name,
    lp.joined_at
  from public.lesson_players lp
  where not lp.hidden
  union all
  select
    lt.lesson_id,
    lt.user_id,
    'Player'::text as display_name,
    lt.first_scored_at as joined_at
  from ledger_totals lt
  where not exists (
    select 1
    from public.lesson_players lp2
    where lp2.lesson_id = lt.lesson_id
      and lp2.user_id = lt.user_id
  )
  and not public.is_player_hidden(lt.lesson_id, lt.user_id)
),
scored as (
  select
    p.lesson_id,
    p.user_id,
    p.display_name,
    coalesce(lt.total_points, 0)::integer as total_points,
    p.joined_at,
    lt.last_scored_at,
    case
      when coalesce(lt.total_points, 0) > 0 then coalesce(lt.last_scored_at, p.joined_at)
      else p.joined_at
    end as tie_breaker_at
  from participants p
  join public.lessons l on l.id = p.lesson_id
  left join ledger_totals lt
    on lt.lesson_id = p.lesson_id
   and lt.user_id = p.user_id
)
select
  s.lesson_id,
  s.user_id,
  s.display_name,
  s.total_points,
  s.total_points as points,
  public.player_lesson_streak(s.lesson_id, s.user_id) as streak,
  row_number() over (
    partition by s.lesson_id
    order by s.total_points desc, s.tie_breaker_at asc, s.joined_at asc, s.user_id asc
  )::integer as rank,
  s.joined_at,
  s.last_scored_at,
  s.tie_breaker_at as earliest_at
from scored s;

grant select on public.leaderboard to anon, authenticated, service_role;
