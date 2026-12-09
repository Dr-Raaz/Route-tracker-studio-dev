begin;

select plan(15);

insert into auth.users (id, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
values
  ('70000000-0000-4000-8000-000000000001', 'alice-att@example.test', 'hash', now(), '{}', '{}'),
  ('70000000-0000-4000-8000-000000000002', 'bob-att@example.test', 'hash', now(), '{}', '{}'),
  ('70000000-0000-4000-8000-000000000003', 'charlie-att@example.test', 'hash', now(), '{}', '{}')
on conflict (id) do nothing;

insert into public.profiles (user_id, username, display_name)
values
  ('70000000-0000-4000-8000-000000000001', 'alice_att', 'Alice Att'),
  ('70000000-0000-4000-8000-000000000002', 'bob_att', 'Bob Att'),
  ('70000000-0000-4000-8000-000000000003', 'charlie_att', 'Charlie Att')
on conflict (user_id) do nothing;

insert into public.friendships (user_low, user_high)
values ('70000000-0000-4000-8000-000000000001', '70000000-0000-4000-8000-000000000002')
on conflict do nothing;

create temp table att_receipt_ids (
  conv_id uuid,
  object_path text,
  msg_id uuid,
  second_msg_id uuid,
  receipt_token text,
  expired_token text
);

grant all privileges on table att_receipt_ids to authenticated;

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';

insert into att_receipt_ids (conv_id)
select conversation_id
from public.get_or_create_conversation('70000000-0000-4000-8000-000000000002');

update att_receipt_ids
set object_path = conv_id::text || '/70000000-0000-4000-8000-000000000001/80000000-0000-4000-8000-000000000001.pdf';

reset role;
insert into storage.objects (bucket_id, name, owner, metadata)
select
  'chat-attachments',
  object_path,
  '70000000-0000-4000-8000-000000000001',
  jsonb_build_object('mimetype', 'application/pdf', 'size', 1024)
from att_receipt_ids;

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';

update att_receipt_ids
set msg_id = (
  select id from public.send_attachment_message(
    conv_id,
    'file',
    object_path,
    'application/pdf',
    'itinerary.pdf',
    1024,
    null,
    null
  )
);

-- 1. Legacy 1-arg RPC must no longer exist
select is(
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'confirm_attachment_download' and p.pronargs = 1),
  0::bigint,
  'legacy one-argument confirm_attachment_download RPC is removed'
);

-- 2. Sender Alice cannot request receiver download receipt
select throws_ok(
  $$select * from public.create_attachment_download_receipt((select msg_id from att_receipt_ids))$$,
  '42501', null,
  'sender cannot request receiver download receipt'
);

-- 3. Non-participant Charlie cannot request download receipt
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000003';
select throws_ok(
  $$select * from public.create_attachment_download_receipt((select msg_id from att_receipt_ids))$$,
  '42501', null,
  'non-participant cannot request download receipt'
);

-- 4. Receiver Bob requests receipt and direct table query is denied
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select * from public.attachment_download_receipts$$,
  '42501', null,
  'direct client SELECT on attachment_download_receipts is denied'
);

update att_receipt_ids
set receipt_token = (
  select receipt_token from public.create_attachment_download_receipt(msg_id)
);

select ok(
  length((select receipt_token from att_receipt_ids)) >= 32,
  'receiver Bob receives a valid download receipt token'
);

-- 5. Wrong user (Alice or Charlie) cannot consume Bob's receipt
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';
select throws_ok(
  $$select * from public.confirm_attachment_download(
    (select msg_id from att_receipt_ids),
    (select receipt_token from att_receipt_ids)
  )$$,
  '42501', null,
  'wrong user cannot consume receiver receipt'
);

-- 6. Wrong message ID cannot consume Bob's receipt
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select * from public.confirm_attachment_download(
    '80000000-0000-4000-8000-999999999999'::uuid,
    (select receipt_token from att_receipt_ids)
  )$$,
  '22023', null,
  'wrong message ID cannot consume receipt'
);

-- 7. Receiver consumes receipt successfully -> sets downloaded_at and 24h cloud_expires_at
select ok(
  (select downloaded_at is not null and cloud_expires_at <= now() + interval '24 hours 5 seconds'
   from public.confirm_attachment_download(
     (select msg_id from att_receipt_ids),
     (select receipt_token from att_receipt_ids)
   )),
  'receiver confirmation succeeds with valid receipt and schedules 24h expiry'
);

-- 8. Reused receipt is rejected
select throws_ok(
  $$select * from public.confirm_attachment_download(
    (select msg_id from att_receipt_ids),
    (select receipt_token from att_receipt_ids)
  )$$,
  '22023', null,
  'reused receipt is rejected'
);

-- 9. Expired receipt is rejected
update att_receipt_ids
set expired_token = (
  select receipt_token from public.create_attachment_download_receipt(msg_id)
);
reset role;
update public.attachment_download_receipts
set expires_at = now() - interval '1 minute',
    created_at = now() - interval '16 minutes'
where receipt_token = (select expired_token from att_receipt_ids);

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';

select throws_ok(
  $$select * from public.confirm_attachment_download(
    (select msg_id from att_receipt_ids),
    (select expired_token from att_receipt_ids)
  )$$,
  '22023', null,
  'expired receipt is rejected'
);

-- 10-11. Second receipt does not overwrite downloaded_at or extend an earlier cloud_expires_at
reset role;
update public.messages
set downloaded_at = '2026-12-01T10:00:00Z',
    cloud_expires_at = now() + interval '2 hours'
where id = (select msg_id from att_receipt_ids);

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';

select is(
  (select downloaded_at from public.confirm_attachment_download(
    (select msg_id from att_receipt_ids),
    (select receipt_token from public.create_attachment_download_receipt((select msg_id from att_receipt_ids)))
  )),
  '2026-12-01T10:00:00Z'::timestamptz,
  'downloaded_at is set only once and not overwritten'
);

-- Note: if cloud_expires_at was already expired before creating a new receipt, test an earlier future expiry:
reset role;
update public.messages
set cloud_expires_at = now() + interval '2 hours'
where id = (select msg_id from att_receipt_ids);

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';

select ok(
  (select cloud_expires_at <= now() + interval '2 hours 5 seconds'
   from public.confirm_attachment_download(
     (select msg_id from att_receipt_ids),
     (select receipt_token from public.create_attachment_download_receipt((select msg_id from att_receipt_ids)))
   )),
  'confirmation never extends an already earlier cloud_expires_at'
);

-- 12-13. Deleted message for receiver blocks receipt creation
select ok(
  public.chat_delete_message((select msg_id from att_receipt_ids), false),
  'receiver deletes message for self'
);

select throws_ok(
  $$select * from public.create_attachment_download_receipt((select msg_id from att_receipt_ids))$$,
  'P0002', null,
  'receiver cannot request receipt for self-deleted message'
);

-- 15. Missing storage.objects entry blocks receipt creation even when message row appears unexpired
reset role;
insert into storage.objects (bucket_id, name, owner, metadata)
select
  'chat-attachments',
  conv_id::text || '/70000000-0000-4000-8000-000000000001/80000000-0000-4000-8000-000000000002.pdf',
  '70000000-0000-4000-8000-000000000001',
  jsonb_build_object('mimetype', 'application/pdf', 'size', 512)
from att_receipt_ids;

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';

update att_receipt_ids
set second_msg_id = (
  select id from public.send_attachment_message(
    conv_id,
    'file',
    conv_id::text || '/70000000-0000-4000-8000-000000000001/80000000-0000-4000-8000-000000000002.pdf',
    'application/pdf',
    'missing-in-bucket.pdf',
    512,
    null,
    null
  )
);

reset role;
delete from storage.objects
where bucket_id = 'chat-attachments'
  and name = (
    select conv_id::text || '/70000000-0000-4000-8000-000000000001/80000000-0000-4000-8000-000000000002.pdf'
    from att_receipt_ids
  );

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';

select throws_ok(
  $$select * from public.create_attachment_download_receipt((select second_msg_id from att_receipt_ids))$$,
  'P0002', null,
  'missing storage object blocks receipt creation'
);

select * from finish();
rollback;
