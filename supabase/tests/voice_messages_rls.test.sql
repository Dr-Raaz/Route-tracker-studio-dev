begin;

set local role postgres;
create extension if not exists pgtap with schema extensions;
set local search_path = extensions, public, storage;

select plan(18);

insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
)
values
  ('50000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'voice-alice@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('50000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'voice-bob@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('50000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'voice-charlie@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now());

insert into public.profiles (user_id, username, display_name)
values
  ('50000000-0000-4000-8000-000000000001', 'voice_alice', 'Alice'),
  ('50000000-0000-4000-8000-000000000002', 'voice_bob', 'Bob'),
  ('50000000-0000-4000-8000-000000000003', 'voice_charlie', 'Charlie');

insert into public.friendships (user_low, user_high)
values ('50000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000002');

create temp table voice_test_ids (conv_id uuid, msg_id uuid, object_path text);
grant select, insert on table voice_test_ids to authenticated;

-- 1-2: Private storage bucket configuration
select is(
  (select public from storage.buckets where id = 'chat-voice-messages'),
  false,
  'chat-voice-messages bucket is private'
);

select is(
  (select file_size_limit from storage.buckets where id = 'chat-voice-messages'),
  10485760::bigint,
  'chat-voice-messages bucket enforces 10 MB size limit'
);

-- Create canonical conversation between Alice and Bob
set local role authenticated;
set local request.jwt.claim.sub = '50000000-0000-4000-8000-000000000001';
insert into voice_test_ids (conv_id, object_path)
select
  conversation_id,
  conversation_id::text || '/50000000-0000-4000-8000-000000000001/60000000-0000-4000-8000-000000000001.m4a'
from public.get_or_create_conversation('50000000-0000-4000-8000-000000000002');

-- 3-4: Path/ownership enforcement on upload & RPC
select throws_ok(
  $$select * from public.send_voice_message(
    (select conv_id from voice_test_ids),
    '00000000-0000-4000-8000-000000000000/50000000-0000-4000-8000-000000000001/60000000-0000-4000-8000-000000000001.m4a',
    'audio/mp4',
    3200,
    24576,
    '[0.2, 0.6, 0.4]'::jsonb,
    null
  )$$,
  '22023', null,
  'send_voice_message rejects mismatched conversation path'
);

select throws_ok(
  $$select * from public.send_voice_message(
    (select conv_id from voice_test_ids),
    (select object_path from voice_test_ids),
    'audio/mp4',
    3200,
    24576,
    '[0.2, 0.6, 0.4]'::jsonb,
    null
  )$$,
  'P0002', null,
  'send_voice_message rejects committing when storage object has not been uploaded'
);

-- 5-6: Upload policy check for authorized participant vs outsider Charlie
select ok(
  public.can_upload_voice_media_object(
    (select object_path from voice_test_ids),
    '50000000-0000-4000-8000-000000000001'::uuid
  ),
  'authorized sender passes upload policy helper for own conversation path'
);

set local request.jwt.claim.sub = '50000000-0000-4000-8000-000000000003';
select is(
  public.can_upload_voice_media_object(
    (select conv_id from voice_test_ids)::text || '/50000000-0000-4000-8000-000000000003/60000000-0000-4000-8000-000000000002.m4a',
    '50000000-0000-4000-8000-000000000003'::uuid
  ),
  false,
  'non-participant Charlie cannot upload into Alice-Bob conversation'
);

-- Seed uploaded storage object owned by Alice
set local role postgres;
insert into storage.objects (bucket_id, name, owner, metadata)
values (
  'chat-voice-messages',
  (select object_path from voice_test_ids),
  '50000000-0000-4000-8000-000000000001'::uuid,
  jsonb_build_object('size', 24576, 'mimetype', 'audio/mp4')
);

-- 7-10: send_voice_message succeeds, enforces idempotency, and validates limits
set local role authenticated;
set local request.jwt.claim.sub = '50000000-0000-4000-8000-000000000001';

select throws_ok(
  $$select * from public.send_voice_message(
    (select conv_id from voice_test_ids),
    (select object_path from voice_test_ids),
    'video/mp4',
    3200,
    24576,
    null,
    null
  )$$,
  '22023', null,
  'send_voice_message rejects non-audio MIME types such as video/mp4'
);

select is(
  (select message_type from public.send_voice_message(
    (select conv_id from voice_test_ids),
    (select object_path from voice_test_ids),
    'audio/mp4',
    3200,
    24576,
    '[0.2, 0.6, 0.4]'::jsonb,
    null
  )),
  'voice',
  'send_voice_message inserts voice message row when storage object is verified'
);

select is(
  (select count(*)::int from public.messages where conversation_id = (select conv_id from voice_test_ids)),
  1,
  'single voice message row created'
);

select is(
  (select count(*)::int from (
    select id from public.send_voice_message(
      (select conv_id from voice_test_ids),
      (select object_path from voice_test_ids),
      'audio/mp4',
      3200,
      24576,
      '[0.2, 0.6, 0.4]'::jsonb,
      null
    )
  ) r),
  1,
  'retrying send_voice_message with same media_path is idempotent'
);

select is(
  (select count(*)::int from public.messages where conversation_id = (select conv_id from voice_test_ids)),
  1,
  'retry did not duplicate voice message row'
);

-- 12-15: Read authorization on storage object and list RPCs
set local request.jwt.claim.sub = '50000000-0000-4000-8000-000000000002';
select ok(
  public.can_read_voice_media_object((select object_path from voice_test_ids)),
  'conversation participant Bob can read Alice voice media object'
);

select is(
  (select media_duration_ms from public.list_messages_v2((select conv_id from voice_test_ids))),
  3200,
  'list_messages_v2 returns voice duration metadata'
);

select is(
  (select last_message_type from public.list_conversations_v2() where conversation_id = (select conv_id from voice_test_ids)),
  'voice',
  'list_conversations_v2 returns last_message_type = voice'
);

set local request.jwt.claim.sub = '50000000-0000-4000-8000-000000000003';
select is(
  public.can_read_voice_media_object((select object_path from voice_test_ids)),
  false,
  'outsider Charlie is denied read access to Alice-Bob voice media object'
);

-- 16-18: Per-user deletion hides voice object read access for that user while keeping it for peer, and outsider cannot call send_voice_message
select throws_ok(
  $$select * from public.send_voice_message(
    (select conv_id from voice_test_ids),
    (select conv_id from voice_test_ids)::text || '/50000000-0000-4000-8000-000000000003/60000000-0000-4000-8000-000000000003.m4a',
    'audio/mp4',
    1500,
    4096,
    null,
    null
  )$$,
  '42501', null,
  'outsider Charlie cannot call send_voice_message in Alice-Bob conversation'
);

set local request.jwt.claim.sub = '50000000-0000-4000-8000-000000000002';
select ok(
  public.chat_delete_message(
    (select id from public.messages where conversation_id = (select conv_id from voice_test_ids) limit 1),
    false
  ),
  'Bob can delete voice message for himself'
);

select is(
  public.can_read_voice_media_object((select object_path from voice_test_ids)),
  false,
  'Bob loses storage read access to voice object after deleting message for himself'
);

select * from finish();
rollback;
