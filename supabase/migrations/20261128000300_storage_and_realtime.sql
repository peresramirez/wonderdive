-- Wonderdive Storage buckets + Realtime configuration
--
-- Storage design:
--   1. `uploads` (public = false):
--      Learner-uploaded images, PDFs, and audio notes (up to 25 MiB).
--      Strictly private: browsers upload straight to Storage via short-lived signed upload URLs
--      issued by POST /v1/uploads/sign (service_role), and only the API reads them for analysis.
--   2. `assets` (public = false):
--      Generated lesson SVGs, Gradium WAV/MP3/OGG narration, verified animation JS, and optional
--      Omni video clips (up to 50 MiB).
--      Kept private and served via signed read URLs (matching docs/api.md GET /v1/lessons/{id}
--      and Issue #8) + scoped RLS read for readable lessons so private lessons derived from
--      personal study notes/homework cannot be fetched by guessing object paths, and revoking a
--      share link immediately blocks unsigned access.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'uploads',
  'uploads',
  false,
  26214400, -- 25 MiB (covers <=10 MB images, <=20 MB PDFs, <=25 MB audio)
  array[
    'image/png',
    'image/jpeg',
    'image/webp',
    'application/pdf',
    'audio/mpeg',
    'audio/mp3',
    'audio/wav',
    'audio/x-wav',
    'audio/wave',
    'audio/webm',
    'audio/ogg'
  ]
)
on conflict (id) do update set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'assets',
  'assets',
  false,
  52428800, -- 50 MiB (lesson SVGs, WAV/MP3/OGG audio, animation JS, optional MP4 clips)
  array[
    'image/svg+xml',
    'image/png',
    'image/jpeg',
    'image/webp',
    'audio/wav',
    'audio/x-wav',
    'audio/wave',
    'audio/mpeg',
    'audio/mp3',
    'audio/ogg',
    'audio/webm',
    'application/javascript',
    'text/javascript',
    'application/json',
    'video/mp4',
    'video/webm'
  ]
)
on conflict (id) do update set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- Safe UUID parser for storage object path segments (e.g. `lessons/<lesson_id>/scenes/0.svg`).
create or replace function public.try_parse_uuid(p_text text)
returns uuid
language plpgsql
immutable
as $$
begin
  if p_text is null then
    return null;
  end if;
  return p_text::uuid;
exception
  when invalid_text_representation then
    return null;
end;
$$;

-- Storage RLS policies:
-- `uploads`: signed URLs issued by service_role only (no direct client browse).
-- `assets`: primary delivery is signed read URLs from GET /v1/lessons/{id}; also allow direct
--           Storage read for `lessons/<lesson_id>/...` when `can_read_lesson(<lesson_id>)` holds.
drop policy if exists "assets_select_readable_lesson" on storage.objects;
create policy "assets_select_readable_lesson"
  on storage.objects
  for select
  to anon, authenticated
  using (
    bucket_id = 'assets'
    and (storage.foldername(name))[1] = 'lessons'
    and public.try_parse_uuid((storage.foldername(name))[2]) is not null
    and public.can_read_lesson(public.try_parse_uuid((storage.foldername(name))[2]))
  );

-- ── Realtime publication + replica identity ─────────────────────────────────
-- Canonical broadcast channel per lesson: `lesson:{lesson_id}` (docs/api.md).
-- Postgres Changes are ALSO published for `segments`, `jobs`, `lesson_players`,
-- `scenes`, `explainers`, `points_ledger`, and `lessons` so either Broadcast or
-- `postgres_changes` (`filter: lesson_id=eq.{lesson_id}`) works out of the box.

alter table public.jobs replica identity full;
alter table public.segments replica identity full;
alter table public.lesson_players replica identity full;
alter table public.points_ledger replica identity full;
alter table public.scenes replica identity full;
alter table public.explainers replica identity full;

do $$
declare
  v_table text;
begin
  foreach v_table in array array[
    'lessons',
    'jobs',
    'scenes',
    'segments',
    'explainers',
    'lesson_players',
    'points_ledger'
  ]
  loop
    if not exists (
      select 1
      from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = v_table
    ) then
      execute format('alter publication supabase_realtime add table public.%I', v_table);
    end if;
  end loop;
end;
$$;

-- Authorize private Realtime Broadcast channels named `lesson:<lesson_id>` if Realtime RLS is used.
do $$
begin
  if exists (
    select 1
    from pg_tables
    where schemaname = 'realtime'
      and tablename = 'messages'
  ) then
    execute 'drop policy if exists "realtime_messages_select_readable_lesson" on realtime.messages';
    execute $pol$
      create policy "realtime_messages_select_readable_lesson"
        on realtime.messages
        for select
        to anon, authenticated
        using (
          realtime.topic() like 'lesson:%'
          and public.try_parse_uuid(split_part(realtime.topic(), ':', 2)) is not null
          and public.can_read_lesson(public.try_parse_uuid(split_part(realtime.topic(), ':', 2)))
        )
    $pol$;
  end if;
end;
$$;
