-- Wonderdive seed: "Journey Into a Heartbeat" demo lesson
-- Sourced from labs/zoom-theatre/plan.json + make-dive.mjs (6 F13 zoom levels: 1.7 m -> 1.5 nm,
-- 12 progressive segments, 46 labelled parts, 3 verified sources, 3 checkpoints, and sample leaderboard).

begin;

-- ── 1. Demo auth users (triggers public.handle_new_user -> public.profiles) ──

insert into auth.users (
  instance_id,
  id,
  aud,
  role,
  email,
  encrypted_password,
  email_confirmed_at,
  confirmation_token,
  recovery_token,
  email_change_token_new,
  email_change,
  raw_app_meta_data,
  raw_user_meta_data,
  is_sso_user,
  is_anonymous,
  created_at,
  updated_at
)
values
  (
    '00000000-0000-0000-0000-000000000000',
    '11111111-1111-4111-8111-111111111101',
    'authenticated',
    'authenticated',
    'ada@wonderdive.local',
    '',
    '2026-11-28T12:00:00Z',
    '',
    '',
    '',
    '',
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{"display_name":"Ada","audience":"teen"}'::jsonb,
    false,
    false,
    '2026-11-28T12:00:00Z',
    '2026-11-28T12:00:00Z'
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '11111111-1111-4111-8111-111111111102',
    'authenticated',
    'authenticated',
    null,
    '',
    null,
    '',
    '',
    '',
    '',
    '{"provider":"anonymous","providers":["anonymous"]}'::jsonb,
    '{"display_name":"Maya","audience":"teen"}'::jsonb,
    false,
    true,
    '2026-11-28T12:05:00Z',
    '2026-11-28T12:05:00Z'
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '11111111-1111-4111-8111-111111111103',
    'authenticated',
    'authenticated',
    null,
    '',
    null,
    '',
    '',
    '',
    '',
    '{"provider":"anonymous","providers":["anonymous"]}'::jsonb,
    '{"display_name":"Leo","audience":"teen"}'::jsonb,
    false,
    true,
    '2026-11-28T12:06:00Z',
    '2026-11-28T12:06:00Z'
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '11111111-1111-4111-8111-111111111104',
    'authenticated',
    'authenticated',
    null,
    '',
    null,
    '',
    '',
    '',
    '',
    '{"provider":"anonymous","providers":["anonymous"]}'::jsonb,
    '{"display_name":"Sam","audience":"teen"}'::jsonb,
    false,
    true,
    '2026-11-28T12:07:00Z',
    '2026-11-28T12:07:00Z'
  )
on conflict (id) do nothing;

-- ── 2. Heart demo lesson ────────────────────────────────────────────────────
-- Kept `visibility = 'public'` so the heart demo (`11111111-1111-4111-8111-111111111111`)
-- stays immediately playable under RLS without a prior join, while `/play/heart-demo`
-- also works via `public.get_lesson_by_slug('heart-demo')` + `public.join_lesson_by_slug('heart-demo', <name>)`.

insert into public.lessons (
  id,
  owner_id,
  title,
  prompt,
  audience,
  style,
  language,
  outro,
  status,
  share_slug,
  visibility,
  created_at,
  updated_at
)
values (
  '11111111-1111-4111-8111-111111111111',
  '11111111-1111-4111-8111-111111111101',
  'Journey Into a Heartbeat',
  'Explain how the human heart pumps blood, diving from the whole circulatory system down to the ATP molecules that power every beat.',
  'teen',
  'cutout',
  'en',
  'Trillions of these tiny ATP sparks fire in unison to create every single beat of your heart.',
  'ready',
  'heart-demo',
  'public',
  '2026-11-28T12:01:00Z',
  '2026-11-28T12:02:15Z'
)
on conflict (id) do update
  set visibility = excluded.visibility,
      share_slug = excluded.share_slug;

-- ── 3. Completed build_lesson job ───────────────────────────────────────────

insert into public.jobs (
  id,
  lesson_id,
  kind,
  status,
  stage,
  pct,
  message,
  input,
  output,
  timings,
  created_at,
  updated_at
)
values (
  '22222222-2222-4222-8222-222222222201',
  '11111111-1111-4111-8111-111111111111',
  'build_lesson',
  'ready',
  'done',
  100,
  'Lesson ready (6 scenes, 12 segments)',
  '{"audience":"teen","style":"cutout","language":"en"}'::jsonb,
  '{"scenes":6,"segments":12,"parts":46,"quizzes":3}'::jsonb,
  '{"research_ms":1320,"storyboard_ms":3850,"plan_ms":14200,"first_segment_ms":11400,"total_ms":68400}'::jsonb,
  '2026-11-28T12:01:00Z',
  '2026-11-28T12:02:08Z'
)
on conflict (id) do nothing;

-- ── 4. Researched sources (Tavily-grounded) ─────────────────────────────────

insert into public.lesson_sources (id, lesson_id, url, title, snippet, used_for, part_key)
values
  (
    '44444444-4444-4444-8444-444444444401',
    '11111111-1111-4111-8111-111111111111',
    'https://www.nhlbi.nih.gov/health/heart/blood-flow',
    'How Blood Flows Through the Heart — NHLBI, NIH',
    'Oxygen-poor blood enters the right atrium, moves to the right ventricle and lungs, then returns via pulmonary veins to the left atrium and thick-walled left ventricle.',
    'lesson',
    'left-ventricle'
  ),
  (
    '44444444-4444-4444-8444-444444444402',
    '11111111-1111-4111-8111-111111111111',
    'https://my.clevelandclinic.org/health/body/23074-myocardium',
    'Myocardium: Function, Anatomy & Layers — Cleveland Clinic',
    'The myocardium is the thick middle muscular layer of the heart wall between the outer epicardium and smooth inner endocardium, built of branching cardiomyocytes.',
    'part',
    'myocardium'
  ),
  (
    '44444444-4444-4444-8444-444444444403',
    '11111111-1111-4111-8111-111111111111',
    'https://www.nature.com/scitable/topicpage/mitochondria-14053590/',
    'Mitochondria and Cellular Energy (ATP) — Nature Scitable',
    'Cardiac muscle cells are densely packed with mitochondria whose folded inner membrane (cristae) synthesizes adenosine triphosphate (ATP) to fuel continuous contraction.',
    'part',
    'inner-membrane'
  )
on conflict (id) do nothing;

-- ── 5. Six zoom scenes (1.7 m -> 1.5 nm) ────────────────────────────────────

insert into public.scenes (
  id,
  lesson_id,
  idx,
  title,
  f13_request,
  svg_path,
  narration,
  audio_path,
  animation_code,
  dive_part,
  scale
)
values
  (
    '33333333-3333-4333-8333-333333333300',
    '11111111-1111-4111-8111-111111111111',
    0,
    'The Circulatory Highway',
    'the human circulatory system, labelled',
    'lessons/11111111-1111-4111-8111-111111111111/scenes/0.svg',
    'Rivers of blood race constantly through your body to keep every cell alive. Let''s dive straight into the engine driving it all: your heart.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/scene-0.wav',
    null,
    'heart',
    '1.7 m'
  ),
  (
    '33333333-3333-4333-8333-333333333301',
    '11111111-1111-4111-8111-111111111111',
    1,
    'Chambers and One-Way Valves',
    'the human heart, labelled',
    'lessons/11111111-1111-4111-8111-111111111111/scenes/1.svg',
    'Four chambers and four one-way valves beat in rhythm over a hundred thousand times a day. Zoom into the thick, muscular wall of the left ventricle.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/scene-1.wav',
    null,
    'left-ventricle',
    '12 cm'
  ),
  (
    '33333333-3333-4333-8333-333333333302',
    '11111111-1111-4111-8111-111111111111',
    2,
    'Layers of the Heart Wall',
    'cross-section of the heart wall, labelled',
    'lessons/11111111-1111-4111-8111-111111111111/scenes/2.svg',
    'Protective layers wrap the outside and smooth lining coats the inside. Between them lies the powerhouse layer doing the squeezing: the myocardium.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/scene-2.wav',
    null,
    'myocardium',
    '2 cm'
  ),
  (
    '33333333-3333-4333-8333-333333333303',
    '11111111-1111-4111-8111-111111111111',
    3,
    'Branching Cardiac Muscle Cells',
    'a cardiac muscle cell, labelled',
    'lessons/11111111-1111-4111-8111-111111111111/scenes/3.svg',
    'Webs of branching fibres lock together so the beat spreads in an instant. Let''s enter a single muscle cell to see what fuels its tireless grip.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/scene-3.wav',
    null,
    'cell',
    '100 µm'
  ),
  (
    '33333333-3333-4333-8333-333333333304',
    '11111111-1111-4111-8111-111111111111',
    4,
    'Mitochondria: Cellular Power Plants',
    'a mitochondrion, labelled',
    'lessons/11111111-1111-4111-8111-111111111111/scenes/4.svg',
    'Heart cells are packed with thousands of tiny power plants called mitochondria. Dive onto the folded inner membrane where chemical energy is forged.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/scene-4.wav',
    null,
    'inner-membrane',
    '1 µm'
  ),
  (
    '33333333-3333-4333-8333-333333333305',
    '11111111-1111-4111-8111-111111111111',
    5,
    'ATP: The Molecular Spark',
    'the structure of an ATP molecule',
    'lessons/11111111-1111-4111-8111-111111111111/scenes/5.svg',
    'Meet ATP, your body''s tiny rechargeable battery. Snapping the end off its chain of phosphate groups releases the exact spark that makes your heart contract.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/scene-5.wav',
    null,
    null,
    '1.5 nm'
  )
on conflict (lesson_id, idx) do nothing;

-- ── 6. Twelve progressive 5–8 s segments (2 per scene) ──────────────────────

insert into public.segments (
  id,
  scene_id,
  idx,
  start_ms,
  duration_ms,
  narration,
  audio_path,
  animation_path,
  camera,
  highlights,
  captions,
  status,
  timings
)
values
  (
    '55555555-5555-4555-8555-555555555500',
    '33333333-3333-4333-8333-333333333300',
    0,
    0,
    5400,
    'Rivers of blood race constantly through your body to keep every cell alive.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/seg-0.wav',
    'lessons/11111111-1111-4111-8111-111111111111/anim/seg-0.js',
    '{"hold":"full","push_to":"part:lung","dive_at_end":false}'::jsonb,
    '[{"part":"aorta","at":1400},{"part":"lung","at":3200}]'::jsonb,
    '[{"w":"Rivers","t":0},{"w":"of","t":380},{"w":"blood","t":560}]'::jsonb,
    'ready',
    '{"tts_ms":2100,"anim_ms":4300}'::jsonb
  ),
  (
    '55555555-5555-4555-8555-555555555501',
    '33333333-3333-4333-8333-333333333300',
    1,
    5400,
    5200,
    'Let''s dive straight into the engine driving it all: your heart.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/seg-1.wav',
    'lessons/11111111-1111-4111-8111-111111111111/anim/seg-1.js',
    '{"hold":"part:heart","push_to":"part:heart","dive_at_end":true}'::jsonb,
    '[{"part":"heart","at":1800}]'::jsonb,
    '[{"w":"Let''s","t":0},{"w":"dive","t":340},{"w":"straight","t":710}]'::jsonb,
    'ready',
    '{"tts_ms":1950,"anim_ms":4100}'::jsonb
  ),
  (
    '55555555-5555-4555-8555-555555555502',
    '33333333-3333-4333-8333-333333333301',
    2,
    10600,
    6200,
    'Four chambers and four one-way valves beat in rhythm over a hundred thousand times a day.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/seg-2.wav',
    'lessons/11111111-1111-4111-8111-111111111111/anim/seg-2.js',
    '{"hold":"full","push_to":"part:left-atrium","dive_at_end":false}'::jsonb,
    '[{"part":"right-atrium","at":1100},{"part":"left-atrium","at":2900},{"part":"bicuspid-valve","at":4400}]'::jsonb,
    '[{"w":"Four","t":0},{"w":"chambers","t":310}]'::jsonb,
    'ready',
    '{"tts_ms":2400,"anim_ms":4900}'::jsonb
  ),
  (
    '55555555-5555-4555-8555-555555555503',
    '33333333-3333-4333-8333-333333333301',
    3,
    16800,
    5600,
    'Zoom into the thick, muscular wall of the left ventricle.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/seg-3.wav',
    'lessons/11111111-1111-4111-8111-111111111111/anim/seg-3.js',
    '{"hold":"full","push_to":"part:left-ventricle","dive_at_end":true}'::jsonb,
    '[{"part":"left-ventricle","at":2100}]'::jsonb,
    '[{"w":"Zoom","t":0},{"w":"into","t":330}]'::jsonb,
    'ready',
    '{"tts_ms":1850,"anim_ms":4200}'::jsonb
  ),
  (
    '55555555-5555-4555-8555-555555555504',
    '33333333-3333-4333-8333-333333333302',
    4,
    22400,
    5800,
    'Protective layers wrap the outside and smooth lining coats the inside.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/seg-4.wav',
    'lessons/11111111-1111-4111-8111-111111111111/anim/seg-4.js',
    '{"hold":"full","push_to":"part:endocardium","dive_at_end":false}'::jsonb,
    '[{"part":"epicardium","at":1500},{"part":"endocardium","at":3600}]'::jsonb,
    '[{"w":"Protective","t":0},{"w":"layers","t":520}]'::jsonb,
    'ready',
    '{"tts_ms":2050,"anim_ms":4500}'::jsonb
  ),
  (
    '55555555-5555-4555-8555-555555555505',
    '33333333-3333-4333-8333-333333333302',
    5,
    28200,
    5700,
    'Between them lies the powerhouse layer doing the squeezing: the myocardium.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/seg-5.wav',
    'lessons/11111111-1111-4111-8111-111111111111/anim/seg-5.js',
    '{"hold":"part:myocardium","push_to":"part:myocardium","dive_at_end":true}'::jsonb,
    '[{"part":"myocardium","at":2400}]'::jsonb,
    '[{"w":"Between","t":0},{"w":"them","t":410}]'::jsonb,
    'ready',
    '{"tts_ms":2000,"anim_ms":4400}'::jsonb
  ),
  (
    '55555555-5555-4555-8555-555555555506',
    '33333333-3333-4333-8333-333333333303',
    6,
    33900,
    5900,
    'Webs of branching fibres lock together so the beat spreads in an instant.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/seg-6.wav',
    'lessons/11111111-1111-4111-8111-111111111111/anim/seg-6.js',
    '{"hold":"full","push_to":"part:intercalated-disc","dive_at_end":false}'::jsonb,
    '[{"part":"branch","at":1200},{"part":"intercalated-disc","at":3500}]'::jsonb,
    '[{"w":"Webs","t":0},{"w":"of","t":290},{"w":"branching","t":460}]'::jsonb,
    'ready',
    '{"tts_ms":2150,"anim_ms":4600}'::jsonb
  ),
  (
    '55555555-5555-4555-8555-555555555507',
    '33333333-3333-4333-8333-333333333303',
    7,
    39800,
    5600,
    'Let''s enter a single muscle cell to see what fuels its tireless grip.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/seg-7.wav',
    'lessons/11111111-1111-4111-8111-111111111111/anim/seg-7.js',
    '{"hold":"part:cell","push_to":"part:cell","dive_at_end":true}'::jsonb,
    '[{"part":"striations","at":1400},{"part":"cell","at":2800}]'::jsonb,
    '[{"w":"Let''s","t":0},{"w":"enter","t":350}]'::jsonb,
    'ready',
    '{"tts_ms":1900,"anim_ms":4300}'::jsonb
  ),
  (
    '55555555-5555-4555-8555-555555555508',
    '33333333-3333-4333-8333-333333333304',
    8,
    45400,
    6000,
    'Heart cells are packed with thousands of tiny power plants called mitochondria.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/seg-8.wav',
    'lessons/11111111-1111-4111-8111-111111111111/anim/seg-8.js',
    '{"hold":"full","push_to":"part:cristae","dive_at_end":false}'::jsonb,
    '[{"part":"outer-membrane","at":1300},{"part":"cristae","at":3900}]'::jsonb,
    '[{"w":"Heart","t":0},{"w":"cells","t":360}]'::jsonb,
    'ready',
    '{"tts_ms":2200,"anim_ms":4700}'::jsonb
  ),
  (
    '55555555-5555-4555-8555-555555555509',
    '33333333-3333-4333-8333-333333333304',
    9,
    51400,
    5800,
    'Dive onto the folded inner membrane where chemical energy is forged.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/seg-9.wav',
    'lessons/11111111-1111-4111-8111-111111111111/anim/seg-9.js',
    '{"hold":"part:inner-membrane","push_to":"part:inner-membrane","dive_at_end":true}'::jsonb,
    '[{"part":"inner-membrane","at":2000}]'::jsonb,
    '[{"w":"Dive","t":0},{"w":"onto","t":340}]'::jsonb,
    'ready',
    '{"tts_ms":1980,"anim_ms":4350}'::jsonb
  ),
  (
    '55555555-5555-4555-8555-555555555510',
    '33333333-3333-4333-8333-333333333305',
    10,
    57200,
    5500,
    'Meet ATP, your body''s tiny rechargeable battery.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/seg-10.wav',
    'lessons/11111111-1111-4111-8111-111111111111/anim/seg-10.js',
    '{"hold":"full","push_to":"part:adenosine","dive_at_end":false}'::jsonb,
    '[{"part":"adenine","at":1400},{"part":"sugar","at":2700},{"part":"adenosine","at":3900}]'::jsonb,
    '[{"w":"Meet","t":0},{"w":"ATP","t":390}]'::jsonb,
    'ready',
    '{"tts_ms":1800,"anim_ms":4000}'::jsonb
  ),
  (
    '55555555-5555-4555-8555-555555555511',
    '33333333-3333-4333-8333-333333333305',
    11,
    62700,
    6800,
    'Snapping the end off its chain of phosphate groups releases the exact spark that makes your heart contract.',
    'lessons/11111111-1111-4111-8111-111111111111/audio/seg-11.wav',
    'lessons/11111111-1111-4111-8111-111111111111/anim/seg-11.js',
    '{"hold":"part:phosphate","push_to":"part:phosphate","dive_at_end":false}'::jsonb,
    '[{"part":"phosphate","at":2200}]'::jsonb,
    '[{"w":"Snapping","t":0},{"w":"the","t":420},{"w":"end","t":610}]'::jsonb,
    'ready',
    '{"tts_ms":2550,"anim_ms":4900}'::jsonb
  )
on conflict (scene_id, idx) do nothing;

-- ── 7. All 46 labelled F13 parts across the 6 scenes ────────────────────────

insert into public.parts (scene_id, part_key, name, note, note_audio_path)
values
  -- Scene 0: b1-body.svg (7 parts)
  ('33333333-3333-4333-8333-333333333300', 'superior-vena-cava', 'Superior vena cava', 'Brings oxygen-poor blood from the upper body back to the heart.', 'lessons/11111111-1111-4111-8111-111111111111/parts/0-superior-vena-cava.wav'),
  ('33333333-3333-4333-8333-333333333300', 'lung', 'Lung', 'Adds fresh oxygen to the blood and removes carbon dioxide.', 'lessons/11111111-1111-4111-8111-111111111111/parts/0-lung.wav'),
  ('33333333-3333-4333-8333-333333333300', 'pulmonary-artery', 'Pulmonary artery', 'Carries oxygen-poor blood from the heart to the lungs.', 'lessons/11111111-1111-4111-8111-111111111111/parts/0-pulmonary-artery.wav'),
  ('33333333-3333-4333-8333-333333333300', 'pulmonary-vein', 'Pulmonary vein', 'Delivers oxygen-rich blood from the lungs to the heart.', 'lessons/11111111-1111-4111-8111-111111111111/parts/0-pulmonary-vein.wav'),
  ('33333333-3333-4333-8333-333333333300', 'heart', 'Heart', 'Muscular pump that pushes blood throughout the entire body.', 'lessons/11111111-1111-4111-8111-111111111111/parts/0-heart.wav'),
  ('33333333-3333-4333-8333-333333333300', 'aorta', 'Aorta', 'Main artery carrying oxygen-rich blood from the heart to the body.', 'lessons/11111111-1111-4111-8111-111111111111/parts/0-aorta.wav'),
  ('33333333-3333-4333-8333-333333333300', 'inferior-vena-cava', 'Inferior vena cava', 'Returns oxygen-poor blood from the lower body to the heart.', 'lessons/11111111-1111-4111-8111-111111111111/parts/0-inferior-vena-cava.wav'),

  -- Scene 1: b2-heart.svg (14 parts)
  ('33333333-3333-4333-8333-333333333301', 'superior-vena-cava', 'Superior vena cava', 'Drains deoxygenated blood from the head and arms into the right atrium.', 'lessons/11111111-1111-4111-8111-111111111111/parts/1-superior-vena-cava.wav'),
  ('33333333-3333-4333-8333-333333333301', 'pulmonary-valve', 'Pulmonary valve', 'Stops blood from flowing backward into the right ventricle.', 'lessons/11111111-1111-4111-8111-111111111111/parts/1-pulmonary-valve.wav'),
  ('33333333-3333-4333-8333-333333333301', 'right-atrium', 'Right atrium', 'Receives oxygen-poor blood returning from the body.', 'lessons/11111111-1111-4111-8111-111111111111/parts/1-right-atrium.wav'),
  ('33333333-3333-4333-8333-333333333301', 'tricuspid-valve', 'Tricuspid valve', 'Controls blood flow from the right atrium into the right ventricle.', 'lessons/11111111-1111-4111-8111-111111111111/parts/1-tricuspid-valve.wav'),
  ('33333333-3333-4333-8333-333333333301', 'inferior-vena-cava', 'Inferior vena cava', 'Drains deoxygenated blood from the lower body into the right atrium.', 'lessons/11111111-1111-4111-8111-111111111111/parts/1-inferior-vena-cava.wav'),
  ('33333333-3333-4333-8333-333333333301', 'right-ventricle', 'Right ventricle', 'Pumps oxygen-poor blood out toward the lungs.', 'lessons/11111111-1111-4111-8111-111111111111/parts/1-right-ventricle.wav'),
  ('33333333-3333-4333-8333-333333333301', 'aorta', 'Aorta', 'Distributes freshly oxygenated blood to the rest of the body.', 'lessons/11111111-1111-4111-8111-111111111111/parts/1-aorta.wav'),
  ('33333333-3333-4333-8333-333333333301', 'pulmonary-artery', 'Pulmonary artery', 'Channels blood from the right ventricle to both lungs.', 'lessons/11111111-1111-4111-8111-111111111111/parts/1-pulmonary-artery.wav'),
  ('33333333-3333-4333-8333-333333333301', 'aortic-valve', 'Aortic valve', 'Prevents blood in the aorta from leaking back into the left ventricle.', 'lessons/11111111-1111-4111-8111-111111111111/parts/1-aortic-valve.wav'),
  ('33333333-3333-4333-8333-333333333301', 'pulmonary-vein', 'Pulmonary vein', 'Brings newly oxygenated blood from the lungs into the left atrium.', 'lessons/11111111-1111-4111-8111-111111111111/parts/1-pulmonary-vein.wav'),
  ('33333333-3333-4333-8333-333333333301', 'left-atrium', 'Left atrium', 'Receives oxygen-rich blood from the lungs and pushes it downward.', 'lessons/11111111-1111-4111-8111-111111111111/parts/1-left-atrium.wav'),
  ('33333333-3333-4333-8333-333333333301', 'bicuspid-valve', 'Bicuspid valve', 'Lets blood enter the left ventricle and blocks backflow.', 'lessons/11111111-1111-4111-8111-111111111111/parts/1-bicuspid-valve.wav'),
  ('33333333-3333-4333-8333-333333333301', 'left-ventricle', 'Left ventricle', 'Thickest chamber that pumps oxygen-rich blood out to the whole body.', 'lessons/11111111-1111-4111-8111-111111111111/parts/1-left-ventricle.wav'),
  ('33333333-3333-4333-8333-333333333301', 'septum', 'Septum', 'Muscular wall separating the left and right sides of the heart.', 'lessons/11111111-1111-4111-8111-111111111111/parts/1-septum.wav'),

  -- Scene 2: b3-wall.svg (9 parts)
  ('33333333-3333-4333-8333-333333333302', 'fibrous-pericardium', 'Fibrous pericardium', 'Tough outer sac that protects the heart and anchors it in place.', 'lessons/11111111-1111-4111-8111-111111111111/parts/2-fibrous-pericardium.wav'),
  ('33333333-3333-4333-8333-333333333302', 'parietal-pericardium', 'Parietal pericardium', 'Outer slick layer that lines the inside of the fibrous sac.', 'lessons/11111111-1111-4111-8111-111111111111/parts/2-parietal-pericardium.wav'),
  ('33333333-3333-4333-8333-333333333302', 'pericardial-cavity', 'Pericardial cavity', 'Fluid-filled gap that reduces friction every time the heart beats.', 'lessons/11111111-1111-4111-8111-111111111111/parts/2-pericardial-cavity.wav'),
  ('33333333-3333-4333-8333-333333333302', 'epicardium', 'Epicardium', 'Protective outer surface clinging directly to the heart muscle.', 'lessons/11111111-1111-4111-8111-111111111111/parts/2-epicardium.wav'),
  ('33333333-3333-4333-8333-333333333302', 'myocardium', 'Myocardium', 'Thick middle layer of cardiac muscle tissue that contracts to pump blood.', 'lessons/11111111-1111-4111-8111-111111111111/parts/2-myocardium.wav'),
  ('33333333-3333-4333-8333-333333333302', 'endocardium', 'Endocardium', 'Smooth inner lining keeping blood flowing cleanly through the chambers.', 'lessons/11111111-1111-4111-8111-111111111111/parts/2-endocardium.wav'),
  ('33333333-3333-4333-8333-333333333302', 'chamber', 'Chamber', 'Open space inside the heart holding blood between beats.', 'lessons/11111111-1111-4111-8111-111111111111/parts/2-chamber.wav'),
  ('33333333-3333-4333-8333-333333333302', 'coronary-artery', 'Coronary artery', 'Supplies fresh oxygen and fuel directly to the working heart muscle.', 'lessons/11111111-1111-4111-8111-111111111111/parts/2-coronary-artery.wav'),
  ('33333333-3333-4333-8333-333333333302', 'coronary-vein', 'Coronary vein', 'Carries waste and deoxygenated blood away from the heart muscle.', 'lessons/11111111-1111-4111-8111-111111111111/parts/2-coronary-vein.wav'),

  -- Scene 3: b4-cell.svg (5 parts)
  ('33333333-3333-4333-8333-333333333303', 'branch', 'Branch', 'Connects with neighboring cells to form a tight, three-dimensional web.', 'lessons/11111111-1111-4111-8111-111111111111/parts/3-branch.wav'),
  ('33333333-3333-4333-8333-333333333303', 'cell', 'Cardiac muscle cell', 'Specialized heart muscle cell that contracts tirelessly without resting.', 'lessons/11111111-1111-4111-8111-111111111111/parts/3-cell.wav'),
  ('33333333-3333-4333-8333-333333333303', 'nucleus', 'Nucleus', 'Holds the DNA instructions needed to maintain and repair the cell.', 'lessons/11111111-1111-4111-8111-111111111111/parts/3-nucleus.wav'),
  ('33333333-3333-4333-8333-333333333303', 'intercalated-disc', 'Intercalated disc', 'Junction linking cells mechanically and passing electrical signals rapidly.', 'lessons/11111111-1111-4111-8111-111111111111/parts/3-intercalated-disc.wav'),
  ('33333333-3333-4333-8333-333333333303', 'striations', 'Striations', 'Striped bands of protein filaments that slide past each other to contract.', 'lessons/11111111-1111-4111-8111-111111111111/parts/3-striations.wav'),

  -- Scene 4: b5-mito.svg (7 parts)
  ('33333333-3333-4333-8333-333333333304', 'outer-membrane', 'Outer membrane', 'Smooth boundary letting small nutrient molecules enter the mitochondrion.', 'lessons/11111111-1111-4111-8111-111111111111/parts/4-outer-membrane.wav'),
  ('33333333-3333-4333-8333-333333333304', 'intermembrane-space', 'Intermembrane space', 'Narrow chamber that traps protons to drive energy production.', 'lessons/11111111-1111-4111-8111-111111111111/parts/4-intermembrane-space.wav'),
  ('33333333-3333-4333-8333-333333333304', 'inner-membrane', 'Inner membrane', 'Barrier studded with molecular machines that manufacture ATP.', 'lessons/11111111-1111-4111-8111-111111111111/parts/4-inner-membrane.wav'),
  ('33333333-3333-4333-8333-333333333304', 'cristae', 'Cristae', 'Deep folds that vastly increase the surface area for making energy.', 'lessons/11111111-1111-4111-8111-111111111111/parts/4-cristae.wav'),
  ('33333333-3333-4333-8333-333333333304', 'matrix', 'Matrix', 'Inner fluid packed with enzymes that break down fuel molecules.', 'lessons/11111111-1111-4111-8111-111111111111/parts/4-matrix.wav'),
  ('33333333-3333-4333-8333-333333333304', 'dna', 'Mitochondrial DNA', 'Mitochondrion''s own genetic loop coding for essential energy proteins.', 'lessons/11111111-1111-4111-8111-111111111111/parts/4-dna.wav'),
  ('33333333-3333-4333-8333-333333333304', 'ribosomes', 'Ribosomes', 'Tiny builders inside the matrix that assemble mitochondrial proteins.', 'lessons/11111111-1111-4111-8111-111111111111/parts/4-ribosomes.wav'),

  -- Scene 5: b6-atp.svg (4 parts)
  ('33333333-3333-4333-8333-333333333305', 'phosphate', 'Phosphate chain', 'Chain of three groups whose chemical bonds release energy when broken.', 'lessons/11111111-1111-4111-8111-111111111111/parts/5-phosphate.wav'),
  ('33333333-3333-4333-8333-333333333305', 'sugar', 'Ribose sugar', 'Five-carbon ribose ring forming the central structural bridge of ATP.', 'lessons/11111111-1111-4111-8111-111111111111/parts/5-sugar.wav'),
  ('33333333-3333-4333-8333-333333333305', 'adenine', 'Adenine', 'Nitrogen-rich base that helps enzymes recognize and grab the molecule.', 'lessons/11111111-1111-4111-8111-111111111111/parts/5-adenine.wav'),
  ('33333333-3333-4333-8333-333333333305', 'adenosine', 'Adenosine', 'Combined adenine and ribose unit serving as the molecule''s core handle.', 'lessons/11111111-1111-4111-8111-111111111111/parts/5-adenosine.wav')
on conflict (scene_id, part_key) do nothing;

-- ── 8. Three checkpoint quizzes ─────────────────────────────────────────────

insert into public.quizzes (
  id,
  lesson_id,
  after_scene,
  about_scene,
  replay_ms,
  question,
  options,
  answer,
  explanation
)
values
  (
    '66666666-6666-4666-8666-666666666601',
    '11111111-1111-4111-8111-111111111111',
    1,
    1,
    10600,
    'Earlier we saw oxygen-rich blood return from the lungs via the pulmonary veins. Which chamber receives it first?',
    '["Right atrium","Left atrium","Right ventricle","Aorta"]'::jsonb,
    'Left atrium',
    'Pulmonary veins bring freshly oxygenated blood from the lungs straight into the left atrium before it passes into the left ventricle.'
  ),
  (
    '66666666-6666-4666-8666-666666666602',
    '11111111-1111-4111-8111-111111111111',
    3,
    2,
    28200,
    'Which thick middle muscular layer of the heart wall does the actual squeezing to pump blood?',
    '["Epicardium","Myocardium","Endocardium","Pericardial cavity"]'::jsonb,
    'Myocardium',
    'Sandwiched between the outer epicardium and smooth inner endocardium, the myocardium is the cardiac muscle layer that contracts.'
  ),
  (
    '66666666-6666-4666-8666-666666666603',
    '11111111-1111-4111-8111-111111111111',
    5,
    5,
    57200,
    'Breaking a bond in which part of the ATP molecule releases the spark of energy for a heartbeat?',
    '["Phosphate chain","Adenine base","Ribose ring","Outer membrane"]'::jsonb,
    'Phosphate chain',
    'Snapping the terminal phosphate off ATP''s three-phosphate chain releases chemical energy that powers muscle contraction.'
  )
on conflict (id) do nothing;

-- ── 9. Demo players, attempts, and points ledger (with earliest tie-break) ──

insert into public.lesson_players (lesson_id, user_id, display_name, hidden, joined_at)
values
  ('11111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111102', 'Maya', false, '2026-11-28T12:10:00Z'),
  ('11111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111103', 'Leo', false, '2026-11-28T12:11:00Z'),
  ('11111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111104', 'Sam', false, '2026-11-28T12:12:00Z')
on conflict (lesson_id, user_id) do nothing;

insert into public.attempts (id, quiz_id, user_id, answer, correct, response_ms, created_at)
values
  ('77777777-7777-4777-8777-777777777701', '66666666-6666-4666-8666-666666666601', '11111111-1111-4111-8111-111111111102', 'Left atrium', true, 3200, '2026-11-28T12:12:00Z'),
  ('77777777-7777-4777-8777-777777777702', '66666666-6666-4666-8666-666666666602', '11111111-1111-4111-8111-111111111102', 'Myocardium', true, 2800, '2026-11-28T12:13:00Z'),
  ('77777777-7777-4777-8777-777777777703', '66666666-6666-4666-8666-666666666601', '11111111-1111-4111-8111-111111111103', 'Left atrium', true, 4100, '2026-11-28T12:14:00Z'),
  ('77777777-7777-4777-8777-777777777704', '66666666-6666-4666-8666-666666666602', '11111111-1111-4111-8111-111111111103', 'Myocardium', true, 3500, '2026-11-28T12:15:00Z'),
  ('77777777-7777-4777-8777-777777777705', '66666666-6666-4666-8666-666666666601', '11111111-1111-4111-8111-111111111104', 'Left atrium', true, 5000, '2026-11-28T12:16:00Z')
on conflict (id) do nothing;

-- Maya and Leo both have 25 points (10 + 10 + 5 streak), with Maya reaching 25 earliest (rank 1).
insert into public.points_ledger (id, user_id, lesson_id, quiz_id, delta, reason, created_at)
values
  ('88888888-8888-4888-8888-888888888801', '11111111-1111-4111-8111-111111111102', '11111111-1111-4111-8111-111111111111', '66666666-6666-4666-8666-666666666601', 10, 'quiz_correct', '2026-11-28T12:12:00Z'),
  ('88888888-8888-4888-8888-888888888802', '11111111-1111-4111-8111-111111111102', '11111111-1111-4111-8111-111111111111', '66666666-6666-4666-8666-666666666602', 15, 'quiz_correct_streak', '2026-11-28T12:13:00Z'),
  ('88888888-8888-4888-8888-888888888803', '11111111-1111-4111-8111-111111111103', '11111111-1111-4111-8111-111111111111', '66666666-6666-4666-8666-666666666601', 10, 'quiz_correct', '2026-11-28T12:14:00Z'),
  ('88888888-8888-4888-8888-888888888804', '11111111-1111-4111-8111-111111111103', '11111111-1111-4111-8111-111111111111', '66666666-6666-4666-8666-666666666602', 15, 'quiz_correct_streak', '2026-11-28T12:15:00Z'),
  ('88888888-8888-4888-8888-888888888805', '11111111-1111-4111-8111-111111111104', '11111111-1111-4111-8111-111111111111', '66666666-6666-4666-8666-666666666601', 10, 'quiz_correct', '2026-11-28T12:16:00Z')
on conflict (id) do nothing;

commit;
