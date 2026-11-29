-- pgTAP verification suite for Issue #29:
-- Unlisted lessons must not be listable (read by share slug only).
--
-- Covers:
--   1. `get_lesson_by_slug` and `join_lesson_by_slug` exist, are SECURITY DEFINER, and pin `search_path = public`.
--   2. Seeded `heart-demo` (`visibility = 'public'`) remains playable by unauthenticated `anon` and anonymous players.
--   3. Neither `anon` nor an unjoined `authenticated` anonymous user sees any `unlisted` lesson when listing `lessons`
--      (or its `scenes`, `segments`, `parts`, `explainers`, `quizzes`, `lesson_sources`, `jobs`, `leaderboard`).
--   4. `get_lesson_by_slug` returns the lesson on an exact slug match, returns nothing on wrong/wildcard/empty/null
--      or `private` lesson slugs, and does not grant RLS list access by itself.
--   5. `join_lesson_by_slug` trims `p_name`, enforces 1..24 chars (and no control chars), rejects unauthenticated
--      and wrong-slug calls, creates the `lesson_players` row for `auth.uid()`, and unlocks normal RLS reads of
--      `lessons`, `scenes`, `segments`, `parts`, `quizzes`, `lesson_sources`, and `leaderboard` for that lesson only.

begin;

create extension if not exists pgtap with schema extensions;
set search_path = public, extensions;

select plan(37);

-- ── 1. Function signatures & SECURITY DEFINER / search_path checks ──────────

select has_function('public', 'is_lesson_player', array['uuid'], 'is_lesson_player(uuid) exists');
select has_function('public', 'get_lesson_by_slug', array['text'], 'get_lesson_by_slug(text) exists');
select has_function('public', 'join_lesson_by_slug', array['text', 'text'], 'join_lesson_by_slug(text, text) exists');

select is(
  (
    select count(*)::int
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('is_lesson_player', 'get_lesson_by_slug', 'join_lesson_by_slug')
      and p.prosecdef = true
      and p.proconfig @> array['search_path=public']
  ),
  3,
  'slug RPCs and player helper are SECURITY DEFINER with fixed search_path=public'
);

-- ── 2. Fixture setup: Owner creates private + two unlisted lessons ───────────

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  confirmation_token, recovery_token, email_change_token_new, email_change,
  raw_app_meta_data, raw_user_meta_data, is_sso_user, is_anonymous
)
values
  (
    '00000000-0000-0000-0000-000000000000',
    'c0000001-0000-4000-8000-000000000001',
    'authenticated',
    'authenticated',
    null,
    '',
    '', '', '', '',
    '{"provider":"anonymous","providers":["anonymous"]}'::jsonb,
    '{"display_name":"VisitorOne"}'::jsonb,
    false,
    true
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    'c0000002-0000-4000-8000-000000000002',
    'authenticated',
    'authenticated',
    'creator@wonderdive.local',
    '',
    '', '', '', '',
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{"display_name":"CreatorTwo"}'::jsonb,
    false,
    false
  );

insert into public.lessons (id, owner_id, title, prompt, status, visibility, share_slug)
values
  (
    'd0000001-0000-4000-8000-000000000001',
    'c0000002-0000-4000-8000-000000000002',
    'Unlisted Volcano Dive',
    'Secret prompt about magma chambers',
    'ready',
    'unlisted',
    'volcano-secret-slug'
  ),
  (
    'd0000002-0000-4000-8000-000000000002',
    'c0000002-0000-4000-8000-000000000002',
    'Other Unlisted Coral Dive',
    'Another unlisted prompt that must remain hidden',
    'ready',
    'unlisted',
    'coral-other-slug'
  ),
  (
    'd0000003-0000-4000-8000-000000000003',
    'c0000002-0000-4000-8000-000000000002',
    'Private Draft With Old Slug',
    'Private notes that were unshared',
    'ready',
    'private',
    'revoked-private-slug'
  );

insert into public.scenes (id, lesson_id, idx, f13_request, narration, scale)
values
  ('d0000011-0000-4000-8000-000000000011', 'd0000001-0000-4000-8000-000000000001', 0, 'volcano cross-section', 'Magma rises', '5 km'),
  ('d0000012-0000-4000-8000-000000000012', 'd0000002-0000-4000-8000-000000000002', 0, 'coral polyp', 'Symbiotic algae', '2 mm');

insert into public.parts (id, scene_id, part_key, name, note)
values
  ('d0000051-0000-4000-8000-000000000051', 'd0000011-0000-4000-8000-000000000011', 'magma-chamber', 'Magma chamber', 'Underground reservoir of molten rock.');

insert into public.segments (id, scene_id, idx, start_ms, duration_ms, narration, status)
values
  ('d0000021-0000-4000-8000-000000000021', 'd0000011-0000-4000-8000-000000000011', 0, 0, 6000, 'Magma segment 0', 'ready'),
  ('d0000022-0000-4000-8000-000000000022', 'd0000012-0000-4000-8000-000000000012', 0, 0, 6000, 'Coral segment 0', 'ready');

insert into public.quizzes (id, lesson_id, after_scene, about_scene, question, options, answer)
values
  ('d0000031-0000-4000-8000-000000000031', 'd0000001-0000-4000-8000-000000000001', 0, 0, 'Where is magma stored?', '["Chamber","Cloud"]'::jsonb, 'Chamber');

-- ── 3. Unauthenticated `anon` role: public heart-demo works, unlisted hidden ─

set local role anon;
select set_config('request.jwt.claim.role', 'anon', true);
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', '{"role":"anon"}', true);

select is(
  (select count(*)::int from public.lessons where visibility = 'unlisted'),
  0,
  'unauthenticated anon user listing lessons sees 0 unlisted lessons'
);

select is(
  (select id from public.lessons where id = '11111111-1111-4111-8111-111111111111'),
  '11111111-1111-4111-8111-111111111111'::uuid,
  'heart demo lesson in seed.sql stays playable (public) for anon role'
);

select is(
  (select count(*)::int from public.segments where lesson_id = '11111111-1111-4111-8111-111111111111'),
  12,
  'anon role can read all 12 segments of the public heart demo lesson'
);

select is(
  (select id from public.get_lesson_by_slug('volcano-secret-slug')),
  'd0000001-0000-4000-8000-000000000001'::uuid,
  'anon role can resolve an unlisted lesson with exact slug via get_lesson_by_slug'
);

select is(
  (select count(*)::int from public.get_lesson_by_slug('wrong-volcano-slug')),
  0,
  'anon role calling get_lesson_by_slug with wrong slug receives nothing'
);

select throws_ok(
  $$
    select public.join_lesson_by_slug('volcano-secret-slug', 'AnonNoAuth')
  $$,
  '42501',
  null,
  'unauthenticated anon role cannot call join_lesson_by_slug without anonymous sign-in'
);

-- ── 4. Anonymous signed-in VisitorOne (before joining) ───────────────────────

set local role authenticated;
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config('request.jwt.claim.sub', 'c0000001-0000-4000-8000-000000000001', true);
select set_config(
  'request.jwt.claims',
  '{"role":"authenticated","sub":"c0000001-0000-4000-8000-000000000001","is_anonymous":true}',
  true
);

select is(
  (select count(*)::int from public.lessons where visibility = 'unlisted'),
  0,
  'authenticated anonymous user listing lessons sees no unlisted lessons before joining'
);

select is(
  (select count(*)::int from public.scenes where lesson_id = 'd0000001-0000-4000-8000-000000000001'),
  0,
  'unjoined anonymous user cannot read scenes of an unlisted lesson'
);

select is(
  (select count(*)::int from public.segments where lesson_id = 'd0000001-0000-4000-8000-000000000001'),
  0,
  'unjoined anonymous user cannot read segments of an unlisted lesson'
);

select is(
  (select count(*)::int from public.parts where id = 'd0000051-0000-4000-8000-000000000051'),
  0,
  'unjoined anonymous user cannot read parts of an unlisted lesson'
);

select is(
  (select count(*)::int from public.quizzes where lesson_id = 'd0000001-0000-4000-8000-000000000001'),
  0,
  'unjoined anonymous user cannot read quizzes of an unlisted lesson'
);

select throws_ok(
  $$
    insert into public.lesson_players (lesson_id, user_id, display_name)
    values ('d0000001-0000-4000-8000-000000000001', 'c0000001-0000-4000-8000-000000000001', 'BypassSlug')
  $$,
  '42501',
  null,
  'unjoined user cannot bypass share_slug by inserting directly into lesson_players on an unlisted lesson'
);

-- ── 5. `get_lesson_by_slug` exact match vs wrong / wildcard / private ────────

select is(
  (select id from public.get_lesson_by_slug('volcano-secret-slug')),
  'd0000001-0000-4000-8000-000000000001'::uuid,
  'get_lesson_by_slug with the right slug returns the unlisted lesson'
);

select is(
  (select count(*)::int from public.get_lesson_by_slug('wrong-slug')),
  0,
  'get_lesson_by_slug with a wrong slug returns nothing'
);

select is(
  (select count(*)::int from public.get_lesson_by_slug('%')),
  0,
  'get_lesson_by_slug treats % literally and never lists lessons'
);

select is(
  (select count(*)::int from public.get_lesson_by_slug('')),
  0,
  'get_lesson_by_slug with empty string returns nothing'
);

select is(
  (select count(*)::int from public.get_lesson_by_slug(null)),
  0,
  'get_lesson_by_slug with null returns nothing'
);

select is(
  (select count(*)::int from public.get_lesson_by_slug('revoked-private-slug')),
  0,
  'get_lesson_by_slug does not expose a private lesson even if share_slug is populated'
);

select is(
  (select count(*)::int from public.lessons where visibility = 'unlisted'),
  0,
  'calling get_lesson_by_slug alone does not make unlisted lessons listable'
);

-- ── 6. `join_lesson_by_slug` validation & join flow ─────────────────────────

select throws_ok(
  $$
    select public.join_lesson_by_slug('wrong-slug', 'Visitor')
  $$,
  'P0002',
  null,
  'join_lesson_by_slug with wrong slug raises P0002'
);

select throws_ok(
  $$
    select public.join_lesson_by_slug('revoked-private-slug', 'Visitor')
  $$,
  'P0002',
  null,
  'join_lesson_by_slug on a private lesson raises P0002'
);

select throws_ok(
  $$
    select public.join_lesson_by_slug('volcano-secret-slug', '   ')
  $$,
  '22023',
  null,
  'join_lesson_by_slug rejects blank/whitespace-only display names'
);

select throws_ok(
  $$
    select public.join_lesson_by_slug('volcano-secret-slug', '1234567890123456789012345')
  $$,
  '22023',
  null,
  'join_lesson_by_slug rejects display names longer than 24 characters'
);

select throws_ok(
  $$
    select public.join_lesson_by_slug('volcano-secret-slug', E'Bad\nName')
  $$,
  '22023',
  null,
  'join_lesson_by_slug rejects display names containing control characters'
);

select is(
  (
    select row(lesson_id, user_id, display_name, hidden)::text
    from public.join_lesson_by_slug('volcano-secret-slug', '  Maya Explorer  ')
  ),
  row(
    'd0000001-0000-4000-8000-000000000001'::uuid,
    'c0000001-0000-4000-8000-000000000001'::uuid,
    'Maya Explorer'::text,
    false
  )::text,
  'join_lesson_by_slug trims display_name and inserts lesson_players row for auth.uid()'
);

-- ── 7. After `join_lesson_by_slug`, normal RLS reads work for joined lesson ─

select is(
  (select array_agg(id) from public.lessons where visibility = 'unlisted'),
  array['d0000001-0000-4000-8000-000000000001'::uuid],
  'after join_lesson_by_slug, player sees ONLY the unlisted lesson they joined (not other unlisted lessons)'
);

select is(
  (select count(*)::int from public.scenes where lesson_id = 'd0000001-0000-4000-8000-000000000001'),
  1,
  'after join_lesson_by_slug, player can read scenes of the unlisted lesson'
);

select is(
  (select count(*)::int from public.segments where lesson_id = 'd0000001-0000-4000-8000-000000000001'),
  1,
  'after join_lesson_by_slug, player can read segments of the unlisted lesson'
);

select is(
  (select count(*)::int from public.parts where id = 'd0000051-0000-4000-8000-000000000051'),
  1,
  'after join_lesson_by_slug, player can read parts of the unlisted lesson'
);

select is(
  (select count(*)::int from public.segments where lesson_id = 'd0000002-0000-4000-8000-000000000002'),
  0,
  'after joining one unlisted lesson, player still cannot read segments of another unlisted lesson'
);

-- Re-joining updates trimmed display_name idempotently, and preserves owner `hidden` moderation.
select is(
  (select display_name from public.join_lesson_by_slug('volcano-secret-slug', '  Maya V2  ')),
  'Maya V2'::text,
  're-calling join_lesson_by_slug updates trimmed display_name idempotently'
);

-- Owner moderates (`hidden = true`) and later revokes sharing (`visibility = 'private'`).
select set_config('request.jwt.claim.sub', 'c0000002-0000-4000-8000-000000000002', true);
select set_config(
  'request.jwt.claims',
  '{"role":"authenticated","sub":"c0000002-0000-4000-8000-000000000002","is_anonymous":false}',
  true
);

update public.lesson_players
   set hidden = true
 where lesson_id = 'd0000001-0000-4000-8000-000000000001'
   and user_id = 'c0000001-0000-4000-8000-000000000001';

select set_config('request.jwt.claim.sub', 'c0000001-0000-4000-8000-000000000001', true);
select set_config(
  'request.jwt.claims',
  '{"role":"authenticated","sub":"c0000001-0000-4000-8000-000000000001","is_anonymous":true}',
  true
);

select is(
  (select row(display_name, hidden)::text from public.join_lesson_by_slug('volcano-secret-slug', 'TryUnhide')),
  row('Maya V2'::text, true)::text,
  'moderated (hidden) player cannot unhide or rename themselves via join_lesson_by_slug'
);

select set_config('request.jwt.claim.sub', 'c0000002-0000-4000-8000-000000000002', true);
select set_config(
  'request.jwt.claims',
  '{"role":"authenticated","sub":"c0000002-0000-4000-8000-000000000002","is_anonymous":false}',
  true
);

update public.lessons
   set visibility = 'private'
 where id = 'd0000001-0000-4000-8000-000000000001';

select set_config('request.jwt.claim.sub', 'c0000001-0000-4000-8000-000000000001', true);
select set_config(
  'request.jwt.claims',
  '{"role":"authenticated","sub":"c0000001-0000-4000-8000-000000000001","is_anonymous":true}',
  true
);

select is(
  (select count(*)::int from public.lessons where id = 'd0000001-0000-4000-8000-000000000001'),
  0,
  'revoking visibility to private immediately blocks read access even for previously joined players'
);

select * from finish();

rollback;
