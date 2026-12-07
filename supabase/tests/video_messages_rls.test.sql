begin;

select plan(17);

-- 1. Bucket privacy check
select is(
  (select public from storage.buckets where id = 'chat-video-messages'),
  false,
  'chat-video-messages bucket must remain private'
);

-- Seed test auth users and profiles
insert into auth.users (id, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
values
  ('60000000-0000-4000-8000-000000000001', 'alice-video@example.test', 'hash', now(), '{}', '{}'),
  ('60000000-0000-4000-8000-000000000002', 'bob-video@example.test', 'hash', now(), '{}', '{}'),
  ('60000000-0000-4000-8000-000000000003', 'charlie-video@example.test', 'hash', now(), '{}', '{}')
on conflict (id) do nothing;

insert into public.profiles (user_id, username, display_name)
values
  ('60000000-0000-4000-8000-000000000001', 'alice_vid', 'Alice Video'),
  ('60000000-0000-4000-8000-000000000002', 'bob_vid', 'Bob Video'),
  ('60000000-0000-4000-8000-000000000003', 'charlie_vid', 'Charlie Video')
on conflict (user_id) do nothing;

insert into public.friendships (user_low, user_high)
values ('60000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000002')
on conflict do nothing;

create temp table video_test_ids (
  conv_id uuid,
  object_path text
);

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';

insert into video_test_ids (conv_id)
select conversation_id
from public.get_or_create_conversation('60000000-0000-4000-8000-000000000002');

update video_test_ids
set object_path = conv_id::text || '/60000000-0000-4000-8000-000000000001/70000000-0000-4000-8000-000000000001.mp4';

-- 2-4. Storage upload path authorization checks
select ok(
  public.can_upload_video_media_object(
    (select object_path from video_test_ids),
    '60000000-0000-4000-8000-000000000001'
  ),
  'authorized sender Alice can upload video under her own conversation folder'
);

select is(
  public.can_upload_video_media_object(
    (select conv_id from video_test_ids)::text || '/60000000-0000-4000-8000-000000000002/70000000-0000-4000-8000-000000000002.mp4',
    '60000000-0000-4000-8000-000000000001'
  ),
  false,
  'sender Alice cannot spoof peer folder path on video upload'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000003';
select is(
  public.can_upload_video_media_object(
    (select conv_id from video_test_ids)::text || '/60000000-0000-4000-8000-000000000003/70000000-0000-4000-8000-000000000003.mp4',
    '60000000-0000-4000-8000-000000000003'
  ),
  false,
  'outsider Charlie cannot upload video into Alice-Bob conversation'
);

-- 5. send_video_message rejects missing storage object
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select throws_ok(
  $$select * from public.send_video_message(
    (select conv_id from video_test_ids),
    (select object_path from video_test_ids),
    'video/mp4',
    4500,
    524288,
    null
  )$$,
  'P0002', null,
  'send_video_message rejects call when private video storage object does not exist'
);

-- Seed uploaded storage object as postgres role and verify RPC commit + idempotency
reset role;
insert into storage.objects (bucket_id, name, owner, metadata)
select
  'chat-video-messages',
  object_path,
  '60000000-0000-4000-8000-000000000001',
  jsonb_build_object('mimetype', 'video/mp4', 'size', 524288)
from video_test_ids;

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';

-- 6-7. Validate MIME type and duration bounds
select throws_ok(
  $$select * from public.send_video_message(
    (select conv_id from video_test_ids),
    (select object_path from video_test_ids),
    'audio/mp4',
    4500,
    524288,
    null
  )$$,
  '22023', null,
  'send_video_message rejects non-video MIME types such as audio/mp4'
);

select throws_ok(
  $$select * from public.send_video_message(
    (select conv_id from video_test_ids),
    (select object_path from video_test_ids),
    'video/mp4',
    150000,
    524288,
    null
  )$$,
  '23514', null,
  'send_video_message rejects video duration over 120000ms'
);

-- 8-11. Commit and retry idempotency
select is(
  (select message_type from public.send_video_message(
    (select conv_id from video_test_ids),
    (select object_path from video_test_ids),
    'video/mp4',
    4500,
    524288,
    null
  )),
  'video',
  'send_video_message inserts video message row when storage object is verified'
);

select is(
  (select count(*)::int from public.messages where conversation_id = (select conv_id from video_test_ids)),
  1,
  'single video message row created'
);

select is(
  (select count(*)::int from (
    select id from public.send_video_message(
      (select conv_id from video_test_ids),
      (select object_path from video_test_ids),
      'video/mp4',
      4500,
      524288,
      null
    )
  ) r),
  1,
  'retrying send_video_message with same media_path is idempotent'
);

select is(
  (select count(*)::int from public.messages where conversation_id = (select conv_id from video_test_ids)),
  1,
  'retry did not duplicate video message row'
);

-- 12-15. Read authorization on storage object and list RPCs
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select ok(
  public.can_read_video_media_object((select object_path from video_test_ids)),
  'conversation participant Bob can read Alice video media object'
);

select is(
  (select media_duration_ms from public.list_messages_v2((select conv_id from video_test_ids))),
  4500,
  'list_messages_v2 returns video duration metadata'
);

select is(
  (select last_message_type from public.list_conversations_v2() where conversation_id = (select conv_id from video_test_ids)),
  'video',
  'list_conversations_v2 returns last_message_type = video'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000003';
select is(
  public.can_read_video_media_object((select object_path from video_test_ids)),
  false,
  'outsider Charlie is denied read access to Alice-Bob video media object'
);

-- 16-17. Outsider RPC block and per-user deletion revoking storage read access
select throws_ok(
  $$select * from public.send_video_message(
    (select conv_id from video_test_ids),
    (select conv_id from video_test_ids)::text || '/60000000-0000-4000-8000-000000000003/70000000-0000-4000-8000-000000000003.mp4',
    'video/mp4',
    1500,
    4096,
    null
  )$$,
  '42501', null,
  'outsider Charlie cannot call send_video_message in Alice-Bob conversation'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select ok(
  public.chat_delete_message(
    (select id from public.messages where conversation_id = (select conv_id from video_test_ids) limit 1),
    false
  ),
  'Bob can delete video message for himself'
);

select * from finish();
rollback;
