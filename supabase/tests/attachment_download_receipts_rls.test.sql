begin;

set local search_path = extensions, public, storage;

insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
)
values
  ('70000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'alice-att@example.test', 'hash', now(), '{}', '{}', now(), now()),
  ('70000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'bob-att@example.test', 'hash', now(), '{}', '{}', now(), now()),
  ('70000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'charlie-att@example.test', 'hash', now(), '{}', '{}', now(), now())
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
  receipt_token text,
  expired_token text
) on commit drop;

grant all privileges on table att_receipt_ids to authenticated;

-- Buffer every TAP output line so both pg_prove and multi-statement UI clients
-- (such as the Supabase SQL Editor, which only renders the final result set)
-- display the plan, every assertion 1..17, and finish()/summary together.
create temp table tap_output (
  seq integer primary key,
  tap text not null
) on commit drop;

grant select, insert on table tap_output to authenticated, anon;

insert into tap_output (seq, tap)
select 0, plan(17);

-- 1. Legacy 1-arg RPC must no longer exist
insert into tap_output (seq, tap)
select 1, is(
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'confirm_attachment_download' and p.pronargs = 1),
  0::bigint,
  'legacy one-argument confirm_attachment_download RPC is removed'
);

-- 2-3. Anonymous callers cannot invoke download-receipt RPCs
set local role anon;
insert into tap_output (seq, tap)
select 2, throws_ok(
  $$select * from public.create_attachment_download_receipt('80000000-0000-4000-8000-000000000099'::uuid)$$,
  '42501', null,
  'anon cannot call create_attachment_download_receipt'
);

insert into tap_output (seq, tap)
select 3, throws_ok(
  $$select * from public.confirm_attachment_download('80000000-0000-4000-8000-000000000099'::uuid, 'tok')$$,
  '42501', null,
  'anon cannot call confirm_attachment_download'
);

-- Create conversation & attachment fixture as sender Alice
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

-- 4. Sender Alice cannot request receiver download receipt
insert into tap_output (seq, tap)
select 4, throws_ok(
  $$select * from public.create_attachment_download_receipt((select msg_id from att_receipt_ids))$$,
  '42501', null,
  'sender cannot request receiver download receipt'
);

-- 5. Non-participant Charlie cannot request download receipt
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000003';
insert into tap_output (seq, tap)
select 5, throws_ok(
  $$select * from public.create_attachment_download_receipt((select msg_id from att_receipt_ids))$$,
  '42501', null,
  'non-participant cannot request download receipt'
);

-- 6-7. Direct table SELECT is denied and receiver Bob requests valid download receipt
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
insert into tap_output (seq, tap)
select 6, throws_ok(
  $$select * from public.attachment_download_receipts$$,
  '42501', null,
  'direct client SELECT on attachment_download_receipts is denied'
);

update att_receipt_ids
set receipt_token = (
  select receipt_token from public.create_attachment_download_receipt(msg_id)
);

insert into tap_output (seq, tap)
select 7, ok(
  length((select receipt_token from att_receipt_ids)) >= 32,
  'receiver Bob receives a valid download receipt token'
);

-- 8. Wrong user (Alice) cannot consume Bob's receipt
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';
insert into tap_output (seq, tap)
select 8, throws_ok(
  $$select * from public.confirm_attachment_download(
    (select msg_id from att_receipt_ids),
    (select receipt_token from att_receipt_ids)
  )$$,
  '42501', null,
  'wrong user cannot consume receiver receipt'
);

-- 9. Wrong message ID cannot consume Bob's receipt
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
insert into tap_output (seq, tap)
select 9, throws_ok(
  $$select * from public.confirm_attachment_download(
    '80000000-0000-4000-8000-999999999999'::uuid,
    (select receipt_token from att_receipt_ids)
  )$$,
  '22023', null,
  'wrong message ID cannot consume receipt'
);

-- 10. Receiver consumes receipt successfully -> sets downloaded_at and 24h cloud_expires_at
insert into tap_output (seq, tap)
select 10, ok(
  (select downloaded_at is not null and cloud_expires_at <= pg_catalog.clock_timestamp() + interval '24 hours 5 seconds'
   from public.confirm_attachment_download(
     (select msg_id from att_receipt_ids),
     (select receipt_token from att_receipt_ids)
   )),
  'receiver confirmation succeeds with valid receipt and schedules 24h expiry'
);

-- 11. Reused receipt is rejected
insert into tap_output (seq, tap)
select 11, throws_ok(
  $$select * from public.confirm_attachment_download(
    (select msg_id from att_receipt_ids),
    (select receipt_token from att_receipt_ids)
  )$$,
  '22023', null,
  'reused receipt is rejected'
);

-- 12. Expired receipt is rejected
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

insert into tap_output (seq, tap)
select 12, throws_ok(
  $$select * from public.confirm_attachment_download(
    (select msg_id from att_receipt_ids),
    (select expired_token from att_receipt_ids)
  )$$,
  '22023', null,
  'expired receipt is rejected'
);

-- 13-14. Second receipt does not overwrite downloaded_at or extend an earlier cloud_expires_at
reset role;
update public.messages
set downloaded_at = '2026-12-01T10:00:00Z',
    cloud_expires_at = now() + interval '2 hours'
where id = (select msg_id from att_receipt_ids);

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';

insert into tap_output (seq, tap)
select 13, is(
  (select downloaded_at from public.confirm_attachment_download(
    (select msg_id from att_receipt_ids),
    (select receipt_token from public.create_attachment_download_receipt((select msg_id from att_receipt_ids)))
  )),
  '2026-12-01T10:00:00Z'::timestamptz,
  'downloaded_at is set only once and not overwritten'
);

reset role;
update public.messages
set cloud_expires_at = now() + interval '2 hours'
where id = (select msg_id from att_receipt_ids);

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';

insert into tap_output (seq, tap)
select 14, ok(
  (select cloud_expires_at <= pg_catalog.clock_timestamp() + interval '2 hours 5 seconds'
   from public.confirm_attachment_download(
     (select msg_id from att_receipt_ids),
     (select receipt_token from public.create_attachment_download_receipt((select msg_id from att_receipt_ids)))
   )),
  'confirmation never extends an already earlier cloud_expires_at'
);

-- 15. Expired cloud retention blocks receipt creation
reset role;
update public.messages
set cloud_expires_at = pg_catalog.clock_timestamp() - interval '1 minute'
where id = (select msg_id from att_receipt_ids);

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';

insert into tap_output (seq, tap)
select 15, throws_ok(
  $$select * from public.create_attachment_download_receipt((select msg_id from att_receipt_ids))$$,
  'P0002', 'Attachment is no longer available in cloud storage.',
  'expired cloud attachment blocks receipt creation'
);

-- Restore unexpired cloud_expires_at so self-delete test specifically verifies deletion guard
reset role;
update public.messages
set cloud_expires_at = pg_catalog.clock_timestamp() + interval '2 hours'
where id = (select msg_id from att_receipt_ids);

set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';

-- 16-17. Deleted message for receiver blocks receipt creation
insert into tap_output (seq, tap)
select 16, ok(
  public.chat_delete_message((select msg_id from att_receipt_ids), false),
  'receiver deletes message for self'
);

insert into tap_output (seq, tap)
select 17, throws_ok(
  $$select * from public.create_attachment_download_receipt((select msg_id from att_receipt_ids))$$,
  'P0002', 'Attachment message is unavailable.',
  'receiver cannot request receipt for self-deleted message'
);

-- Missing-storage-object behavior is not tested inside this SQL transaction because
-- Supabase protects storage.objects from direct SQL deletion. Validate that case separately
-- through the Storage API after creating a fixture attachment.

reset role;

insert into tap_output (seq, tap)
select 17 + row_number() over (), result
from finish() as result;

insert into tap_output (seq, tap)
select 999, '# PASS: all 17 pgTAP assertions passed'
where not exists (
  select 1
  from tap_output
  where seq > 17
     or tap ~ '(^|\n)not ok '
)
  and (select count(*) from tap_output where seq between 1 and 17) = 17;

select tap as pgtap_output
from tap_output
order by seq;

rollback;
