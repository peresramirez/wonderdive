-- pgTAP verification suite for Issue #4:
--   1. All 13 tables in docs/architecture.md §8 exist and have RLS enabled.
--   2. Storage buckets (`uploads`, `assets`) and `supabase_realtime` publication are configured.
--   3. Heart demo lesson (`seed.sql`) is present with scenes, segments, parts, sources, quizzes, leaderboard.
--   4. Anonymous user A CANNOT read user B's private lesson (or its child rows / leaderboard) or join it.
--   5. Player (anonymous user A) CAN read user B's shared lesson (`unlisted` or `public`) by slug,
--      join `lesson_players`, and write ONLY their own `attempts` (never another user's attempts,
--      never `points_ledger` or `jobs`).
--   6. `leaderboard` view sums points per lesson and breaks ties by earliest timestamp.

begin;

create extension if not exists pgtap with schema extensions;
set search_path = public, extensions;

select plan(46);

-- ── 1. Schema & RLS presence checks ─────────────────────────────────────────

select has_table('public', 'profiles', 'profiles table exists');
select has_table('public', 'lessons', 'lessons table exists');
select has_table('public', 'lesson_sources', 'lesson_sources table exists');
select has_table('public', 'lesson_players', 'lesson_players table exists');
select has_table('public', 'uploads', 'uploads table exists');
select has_table('public', 'scenes', 'scenes table exists');
select has_table('public', 'segments', 'segments table exists');
select has_table('public', 'parts', 'parts table exists');
select has_table('public', 'explainers', 'explainers table exists');
select has_table('public', 'quizzes', 'quizzes table exists');
select has_table('public', 'attempts', 'attempts table exists');
select has_table('public', 'points_ledger', 'points_ledger table exists');
select has_table('public', 'jobs', 'jobs table exists');
select has_view('public', 'leaderboard', 'leaderboard view exists');

select is(
  (
    select count(*)::int
    from pg_tables
    where schemaname = 'public'
      and tablename in (
        'profiles', 'lessons', 'lesson_sources', 'lesson_players', 'uploads',
        'scenes', 'segments', 'parts', 'explainers', 'quizzes', 'attempts',
        'points_ledger', 'jobs'
      )
      and rowsecurity = true
  ),
  13,
  'RLS is enabled on all 13 public tables'
);

-- ── 2. Storage buckets & Realtime publication checks ────────────────────────

select is(
  (
    select count(*)::int
    from storage.buckets
    where id in ('uploads', 'assets')
      and public = false
  ),
  2,
  'uploads and assets buckets exist and are private (signed URLs)'
);

select is(
  (
    select count(*)::int
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename in ('segments', 'jobs', 'lesson_players')
  ),
  3,
  'segments, jobs, and lesson_players are published to supabase_realtime'
);

-- ── 3. Heart seed verification ──────────────────────────────────────────────

select is(
  (select count(*)::int from public.scenes where lesson_id = '11111111-1111-4111-8111-111111111111'),
  6,
  'seed.sql populates 6 scenes for the heart demo lesson'
);

select is(
  (
    select array_agg(display_name order by rank)
    from public.leaderboard
    where lesson_id = '11111111-1111-4111-8111-111111111111'
  ),
  array['Maya', 'Leo', 'Sam'],
  'leaderboard orders tied 25-point players by earliest score (Maya rank 1 before Leo rank 2)'
);

-- ── 4. Fixture setup for RLS tests (User A = anonymous player, User B = owner) ─

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  confirmation_token, recovery_token, email_change_token_new, email_change,
  raw_app_meta_data, raw_user_meta_data, is_sso_user, is_anonymous
)
values
  (
    '00000000-0000-0000-0000-000000000000',
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'authenticated',
    'authenticated',
    null,
    '',
    '', '', '', '',
    '{"provider":"anonymous","providers":["anonymous"]}'::jsonb,
    '{"display_name":"AnonUserA"}'::jsonb,
    false,
    true
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'authenticated',
    'authenticated',
    'userb@wonderdive.local',
    '',
    '', '', '', '',
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{"display_name":"OwnerUserB"}'::jsonb,
    false,
    false
  );

-- User B creates a PRIVATE lesson and an UNLISTED shared lesson.
insert into public.lessons (id, owner_id, title, prompt, status, visibility, share_slug)
values
  (
    'bbbb0001-0000-4000-8000-000000000001',
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'User B Private Study Notes',
    'Private biology notes',
    'ready',
    'private',
    null
  ),
  (
    'bbbb0002-0000-4000-8000-000000000002',
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'User B Shared Heart Quiz',
    'Shared lesson via slug',
    'ready',
    'unlisted',
    'user-b-shared-slug'
  );

insert into public.scenes (id, lesson_id, idx, f13_request, narration, scale)
values
  ('bbbb0011-0000-4000-8000-000000000011', 'bbbb0001-0000-4000-8000-000000000001', 0, 'private cell', 'Private narration', '10 µm'),
  ('bbbb0012-0000-4000-8000-000000000012', 'bbbb0002-0000-4000-8000-000000000002', 0, 'shared heart', 'Shared narration', '12 cm');

insert into public.segments (id, scene_id, idx, start_ms, duration_ms, narration, status)
values
  ('bbbb0021-0000-4000-8000-000000000021', 'bbbb0011-0000-4000-8000-000000000011', 0, 0, 5000, 'Private seg', 'ready'),
  ('bbbb0022-0000-4000-8000-000000000022', 'bbbb0012-0000-4000-8000-000000000012', 0, 0, 5000, 'Shared seg', 'ready');

insert into public.lesson_sources (id, lesson_id, url, title, snippet, used_for)
values
  ('bbbb0041-0000-4000-8000-000000000041', 'bbbb0001-0000-4000-8000-000000000001', 'https://nih.gov/cell', 'Cell Reference', 'Original snippet', 'lesson');

insert into public.quizzes (id, lesson_id, after_scene, about_scene, question, options, answer)
values
  ('bbbb0031-0000-4000-8000-000000000031', 'bbbb0001-0000-4000-8000-000000000001', 0, 0, 'Private Q?', '["A","B"]'::jsonb, 'A'),
  ('bbbb0032-0000-4000-8000-000000000032', 'bbbb0002-0000-4000-8000-000000000002', 0, 0, 'Shared Q?', '["A","B"]'::jsonb, 'A');

-- ── 5. Switch to unauthenticated `anon` role ────────────────────────────────

set local role anon;
select set_config('request.jwt.claim.role', 'anon', true);
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', '{"role":"anon"}', true);

select is(
  (select count(*)::int from public.lessons where id = 'bbbb0001-0000-4000-8000-000000000001'),
  0,
  'unauthenticated anon role cannot read User B private lesson'
);

-- ── 6. Switch to Anonymous User A (Supabase anonymous sign-in) ──────────────

set local role authenticated;
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', true);
select set_config(
  'request.jwt.claims',
  '{"role":"authenticated","sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","is_anonymous":true}',
  true
);

select is(
  (select count(*)::int from public.lessons where id = 'bbbb0001-0000-4000-8000-000000000001'),
  0,
  'anonymous user A cannot read User B private lesson'
);

select is(
  (select count(*)::int from public.segments where lesson_id = 'bbbb0001-0000-4000-8000-000000000001'),
  0,
  'anonymous user A cannot read segments of User B private lesson'
);

select throws_ok(
  $$
    insert into public.lesson_players (lesson_id, user_id, display_name)
    values ('bbbb0001-0000-4000-8000-000000000001', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Intruder')
  $$,
  '42501',
  null,
  'anonymous user A cannot join User B private lesson'
);

select is(
  (select count(*)::int from public.lessons where share_slug = 'user-b-shared-slug'),
  0,
  'anonymous user A cannot list or select User B unlisted lesson directly before joining'
);

select is(
  (select id from public.get_lesson_by_slug('user-b-shared-slug')),
  'bbbb0002-0000-4000-8000-000000000002'::uuid,
  'player (anonymous user A) can look up User B unlisted lesson via get_lesson_by_slug'
);

select lives_ok(
  $$
    select public.join_lesson_by_slug('user-b-shared-slug', 'PlayerA')
  $$,
  'player can join User B unlisted lesson via join_lesson_by_slug'
);

select is(
  (select id from public.lessons where id = 'bbbb0002-0000-4000-8000-000000000002'),
  'bbbb0002-0000-4000-8000-000000000002'::uuid,
  'player can read User B unlisted lesson via normal RLS after joining'
);

select is(
  (select count(*)::int from public.segments where lesson_id = 'bbbb0002-0000-4000-8000-000000000002'),
  1,
  'player can read segments of User B shared lesson after joining (with auto-synced lesson_id)'
);

select throws_ok(
  $$
    insert into public.lesson_players (lesson_id, user_id, display_name)
    values ('bbbb0002-0000-4000-8000-000000000002', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'SpoofOwner')
  $$,
  '42501',
  null,
  'player cannot join a shared lesson impersonating another user_id'
);

select lives_ok(
  $$
    insert into public.attempts (quiz_id, user_id, answer, correct, response_ms)
    values ('bbbb0032-0000-4000-8000-000000000032', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'A', true, 1800)
  $$,
  'player can insert their own quiz attempt on a shared lesson'
);

select throws_ok(
  $$
    insert into public.attempts (quiz_id, user_id, answer, correct)
    values ('bbbb0032-0000-4000-8000-000000000032', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'B', false)
  $$,
  '42501',
  null,
  'player cannot insert an attempt for another user_id'
);

select throws_ok(
  $$
    insert into public.attempts (quiz_id, user_id, answer, correct)
    values ('bbbb0031-0000-4000-8000-000000000031', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'A', true)
  $$,
  '42501',
  null,
  'player cannot insert an attempt on a private lesson quiz'
);

select throws_ok(
  $$
    insert into public.points_ledger (user_id, lesson_id, delta, reason)
    values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbb0002-0000-4000-8000-000000000002', 9999, 'cheat')
  $$,
  '42501',
  null,
  'player cannot self-write points to points_ledger (service_role only)'
);

-- ── 7. Switch to Owner User B and verify owner read/write ───────────────────

set local role authenticated;
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config('request.jwt.claim.sub', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', true);
select set_config(
  'request.jwt.claims',
  '{"role":"authenticated","sub":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","is_anonymous":false}',
  true
);

select is(
  (select count(*)::int from public.lessons where id = 'bbbb0001-0000-4000-8000-000000000001'),
  1,
  'User B can read their own private lesson'
);

select lives_ok(
  $$
    update public.lessons
       set title = 'User B Updated Private Notes'
     where id = 'bbbb0001-0000-4000-8000-000000000001'
  $$,
  'User B can update their own private lesson'
);

select throws_ok(
  $$
    insert into public.segments (scene_id, idx, start_ms, duration_ms, narration, animation_path, status)
    values ('bbbb0011-0000-4000-8000-000000000011', 1, 5000, 5000, 'Injected seg', 'evil.js', 'ready')
  $$,
  '42501',
  null,
  'owner cannot insert a segment directly (service_role only)'
);

with updated_seg as (
  update public.segments
     set narration = 'Tampered seg',
         animation_path = 'unverified.js'
   where id = 'bbbb0021-0000-4000-8000-000000000021'
  returning id
)
select is(
  (select count(*)::int from updated_seg),
  0,
  'owner cannot update an existing segment (0 rows affected under RLS)'
);

select is(
  (select narration from public.segments where id = 'bbbb0021-0000-4000-8000-000000000021'),
  'Private seg',
  'segment narration remains unchanged after owner update attempt'
);

select throws_ok(
  $$
    insert into public.lesson_sources (lesson_id, url, title, snippet, used_for)
    values ('bbbb0001-0000-4000-8000-000000000001', 'https://evil.example/fake', 'Fake Source', 'Spoof', 'lesson')
  $$,
  '42501',
  null,
  'owner cannot insert a lesson_source directly (service_role only)'
);

with updated_src as (
  update public.lesson_sources
     set url = 'https://evil.example/phish'
   where id = 'bbbb0041-0000-4000-8000-000000000041'
  returning id
)
select is(
  (select count(*)::int from updated_src),
  0,
  'owner cannot update an existing lesson_source (0 rows affected under RLS)'
);

select is(
  (select url from public.lesson_sources where id = 'bbbb0041-0000-4000-8000-000000000041'),
  'https://nih.gov/cell',
  'lesson_source url remains unchanged after owner update attempt'
);

-- ── 8. Switch to service_role and verify ledger write + leaderboard ─────────

set local role service_role;
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

select lives_ok(
  $$
    insert into public.points_ledger (user_id, lesson_id, quiz_id, delta, reason)
    values (
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbb0002-0000-4000-8000-000000000002',
      'bbbb0032-0000-4000-8000-000000000032',
      10,
      'quiz_correct'
    )
  $$,
  'service_role can write points to points_ledger'
);

select is(
  (
    select row(display_name, total_points, streak, rank)::text
    from public.leaderboard
    where lesson_id = 'bbbb0002-0000-4000-8000-000000000002'
      and user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  ),
  row('PlayerA'::text, 10, 1, 1)::text,
  'leaderboard reflects newly awarded points, streak, and rank 1'
);

-- Award points on User B's private lesson via service_role, then verify User A cannot see it in leaderboard.
insert into public.points_ledger (user_id, lesson_id, quiz_id, delta, reason)
values (
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  'bbbb0001-0000-4000-8000-000000000001',
  'bbbb0031-0000-4000-8000-000000000031',
  20,
  'quiz_correct'
);

set local role authenticated;
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', true);
select set_config(
  'request.jwt.claims',
  '{"role":"authenticated","sub":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","is_anonymous":true}',
  true
);

select is(
  (select count(*)::int from public.leaderboard where lesson_id = 'bbbb0001-0000-4000-8000-000000000001'),
  0,
  'anonymous user A cannot read leaderboard rows of User B private lesson'
);

select is(
  (select count(*)::int from public.leaderboard where lesson_id = 'bbbb0002-0000-4000-8000-000000000002'),
  1,
  'anonymous user A can read leaderboard rows of User B shared lesson'
);

-- Owner User B hides PlayerA; verify hidden player disappears from leaderboard.
select set_config('request.jwt.claim.sub', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', true);
select set_config(
  'request.jwt.claims',
  '{"role":"authenticated","sub":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","is_anonymous":false}',
  true
);

update public.lesson_players
   set hidden = true
 where lesson_id = 'bbbb0002-0000-4000-8000-000000000002'
   and user_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

select is(
  (select count(*)::int from public.leaderboard where lesson_id = 'bbbb0002-0000-4000-8000-000000000002'),
  0,
  'hidden player is excluded from leaderboard view'
);

select * from finish();

rollback;
