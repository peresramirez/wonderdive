-- Issue #29: Unlisted lessons must not be listable (read by share slug only)
--
-- Fixes the RLS leak where `visibility = 'unlisted'` granted `SELECT` on `public.lessons`
-- (and derived child tables) to every `anon` and `authenticated` caller without the slug.
--
-- Visibility model:
--   - `private`: owner only
--   - `unlisted`: owner, or an authenticated player who joined via `join_lesson_by_slug`
--                 (`lesson_players` row for `auth.uid()`); previewable by exact slug via
--                 `get_lesson_by_slug(p_slug)` (never lists)
--   - `public`: anyone (`anon` or `authenticated`)

-- ── 1. Helper: has the current authenticated user joined this lesson? ───────

create or replace function public.is_lesson_player(p_lesson_id uuid)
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
      and auth.uid() is not null
      and lp.user_id = auth.uid()
  );
$$;

revoke all on function public.is_lesson_player(uuid) from public;
grant execute on function public.is_lesson_player(uuid) to anon, authenticated, service_role;

-- ── 2. Tighten `can_read_lesson` and `can_join_lesson` ──────────────────────
-- Derived helpers (`can_read_scene`, `can_read_part`, `can_read_quiz`), child-table
-- policies (`scenes`, `segments`, `parts`, `explainers`, `lesson_sources`, `quizzes`,
-- `attempts`, `lesson_players`, `points_ledger`, `jobs`), Storage (`assets`), Realtime,
-- and `public.leaderboard` (`security_invoker = true`) all delegate to `can_read_lesson`.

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
        or l.visibility = 'public'
        or (
          l.visibility = 'unlisted'
          and public.is_lesson_player(l.id)
        )
      )
  );
$$;

-- Direct INSERT on `lesson_players` (without proving knowledge of `share_slug`) is only
-- permitted for the owner or `public` lessons; `unlisted` lessons must join via
-- `public.join_lesson_by_slug(p_slug, p_name)`.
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
        or l.visibility = 'public'
      )
  );
$$;

-- ── 3. Replace `lessons` SELECT policy ──────────────────────────────────────

drop policy if exists "lessons_select_owner_or_shared" on public.lessons;

create policy "lessons_select_owner_or_shared"
  on public.lessons
  for select
  to anon, authenticated
  using (
    (auth.uid() is not null and owner_id = auth.uid())
    or visibility = 'public'
    or (
      visibility = 'unlisted'
      and public.is_lesson_player(id)
    )
  );

-- ── 4. Slug-gated RPCs (`SECURITY DEFINER`, fixed `search_path`) ────────────

create or replace function public.get_lesson_by_slug(p_slug text)
returns setof public.lessons
language sql
stable
security definer
set search_path = public
as $$
  select l.*
  from public.lessons l
  where p_slug is not null
    and p_slug <> ''
    and l.share_slug = p_slug
    and (
      l.visibility in ('unlisted', 'public')
      or (auth.uid() is not null and l.owner_id = auth.uid())
    )
  limit 1;
$$;

revoke all on function public.get_lesson_by_slug(text) from public;
grant execute on function public.get_lesson_by_slug(text) to anon, authenticated, service_role;

create or replace function public.join_lesson_by_slug(p_slug text, p_name text)
returns public.lesson_players
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid;
  v_name text;
  v_lesson_id uuid;
  v_player public.lesson_players;
begin
  v_user_id := auth.uid();
  if v_user_id is null then
    raise exception 'Authentication required to join a lesson'
      using errcode = '42501';
  end if;

  v_name := btrim(p_name);
  if v_name is null or char_length(v_name) < 1 or char_length(v_name) > 24 then
    raise exception 'Display name must be between 1 and 24 characters'
      using errcode = '22023';
  end if;

  if v_name ~ '[[:cntrl:]]' then
    raise exception 'Display name must not contain control characters'
      using errcode = '22023';
  end if;

  select l.id
    into v_lesson_id
  from public.lessons l
  where p_slug is not null
    and p_slug <> ''
    and l.share_slug = p_slug
    and (
      l.visibility in ('unlisted', 'public')
      or l.owner_id = v_user_id
    )
  limit 1;

  if v_lesson_id is null then
    raise exception 'Shared lesson not found'
      using errcode = 'P0002';
  end if;

  insert into public.lesson_players (lesson_id, user_id, display_name, hidden)
  values (v_lesson_id, v_user_id, v_name, false)
  on conflict (lesson_id, user_id) do update
    set display_name = case
      when public.lesson_players.hidden then public.lesson_players.display_name
      else excluded.display_name
    end
  returning * into v_player;

  return v_player;
end;
$$;

revoke all on function public.join_lesson_by_slug(text, text) from public;
grant execute on function public.join_lesson_by_slug(text, text) to authenticated, service_role;
