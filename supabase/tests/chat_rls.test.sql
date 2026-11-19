begin;

set local role postgres;
create extension if not exists pgtap with schema extensions;
set local search_path = extensions, public;

select plan(58);

-- Seed verified users with profiles, one verified user without a profile, and one unverified user.
insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
)
values
  ('30000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'chat-alice@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('30000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'chat-bob@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('30000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'chat-charlie@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('30000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'chat-noprofile@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('30000000-0000-4000-8000-000000000005', 'authenticated', 'authenticated', 'chat-unverified@example.test', '', null, '{}'::jsonb, '{}'::jsonb, now(), now());

insert into public.profiles (user_id, username, display_name)
values
  ('30000000-0000-4000-8000-000000000001', 'chat_alice', 'Alice'),
  ('30000000-0000-4000-8000-000000000002', 'chat_bob', 'Bob'),
  ('30000000-0000-4000-8000-000000000003', 'chat_charlie', 'Charlie'),
  ('30000000-0000-4000-8000-000000000005', 'chat_unverified', 'Unverified');

-- 1-3: RLS enabled on all Phase 2C tables
select ok((select relrowsecurity from pg_class where oid = 'public.conversations'::regclass), 'RLS enabled on conversations');
select ok((select relrowsecurity from pg_class where oid = 'public.messages'::regclass), 'RLS enabled on messages');
select ok((select relrowsecurity from pg_class where oid = 'public.conversation_participants'::regclass), 'RLS enabled on conversation_participants');

-- 4: Private realtime broadcast policy is configured on realtime.messages
select ok(
  exists (
    select 1
    from pg_policies
    where schemaname = 'realtime'
      and tablename = 'messages'
      and policyname = 'realtime_messages_select_own_user_broadcast'
  ),
  'realtime.messages select policy exists for user topic broadcast'
);

-- 5-10: Unauthenticated (anon) rejection on tables and RPCs
set local role anon;

select throws_ok($$select * from public.conversations$$, '42501', null, 'anon cannot read conversations');
select throws_ok($$select * from public.messages$$, '42501', null, 'anon cannot read messages');
select throws_ok($$select * from public.conversation_participants$$, '42501', null, 'anon cannot read conversation_participants');
select throws_ok($$select * from public.get_or_create_conversation('30000000-0000-4000-8000-000000000002')$$, '42501', null, 'anon cannot call get_or_create_conversation');
select throws_ok($$select * from public.list_conversations()$$, '42501', null, 'anon cannot call list_conversations');
select throws_ok($$select * from public.send_message('99999999-9999-4999-8999-999999999999'::uuid, 'hi')$$, '42501', null, 'anon cannot call send_message');

-- 11-15: Unverified user rejection
set local role authenticated;
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000005';

select throws_ok($$select * from public.get_or_create_conversation('30000000-0000-4000-8000-000000000001')$$, '42501', null, 'unverified user cannot open conversation');
select throws_ok($$select * from public.list_conversations()$$, '42501', null, 'unverified user cannot list conversations');
select throws_ok($$select * from public.list_messages('99999999-9999-4999-8999-999999999999'::uuid)$$, '42501', null, 'unverified user cannot list messages');
select throws_ok($$select * from public.send_message('99999999-9999-4999-8999-999999999999'::uuid, 'hi')$$, '42501', null, 'unverified user cannot send messages');
select throws_ok($$select public.mark_conversation_read('99999999-9999-4999-8999-999999999999'::uuid)$$, '42501', null, 'unverified user cannot mark conversation read');

-- 16: Verified user without profile rejected
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000004';
select throws_ok($$select * from public.list_conversations()$$, '42501', null, 'user without a profile cannot list conversations');

-- 17-20: Direct client DML and direct realtime broadcast writes are blocked
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000001';
select throws_ok(
  $$insert into public.conversations (user_low, user_high) values ('30000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000002')$$,
  '42501', null,
  'authenticated user cannot directly insert into conversations'
);
select throws_ok(
  $$insert into public.messages (conversation_id, sender_id, body) values ('99999999-9999-4999-8999-999999999999'::uuid, '30000000-0000-4000-8000-000000000001', 'hi')$$,
  '42501', null,
  'authenticated user cannot directly insert into messages'
);
select throws_ok(
  $$insert into public.conversation_participants (conversation_id, user_id) values ('99999999-9999-4999-8999-999999999999'::uuid, '30000000-0000-4000-8000-000000000001')$$,
  '42501', null,
  'authenticated user cannot directly insert into conversation_participants'
);
select throws_ok(
  $$insert into realtime.messages (topic, extension, payload, private) values ('user:30000000-0000-4000-8000-000000000002', 'broadcast', '{"kind":"forged"}'::jsonb, true)$$,
  '42501', null,
  'authenticated user cannot directly insert into realtime.messages'
);

-- 21: Non-friend cannot create a new conversation
select throws_ok(
  $$select * from public.get_or_create_conversation('30000000-0000-4000-8000-000000000002')$$,
  '42501', null,
  'non-friend cannot start a new conversation'
);

-- Establish friendship between Alice and Bob
set local role postgres;
insert into public.friendships (user_low, user_high)
values ('30000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000002');

create temp table chat_test_ids (conv_id uuid);
grant select, insert on table chat_test_ids to authenticated;

create temp table chat_clock_samples (seq int, msg_id uuid, msg_at timestamptz);
grant select, insert on table chat_clock_samples to authenticated;

-- 22-24: Canonical conversation creation and idempotency from both sides
set local role authenticated;
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000001';

insert into chat_test_ids (conv_id)
select conversation_id from public.get_or_create_conversation('30000000-0000-4000-8000-000000000002');

select is(
  (select count(*)::int from public.conversations),
  1,
  'get_or_create_conversation creates exactly one conversation'
);

set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000002';
select is(
  (select conversation_id from public.get_or_create_conversation('30000000-0000-4000-8000-000000000001')),
  (select conv_id from chat_test_ids),
  'peer get_or_create_conversation returns the same canonical conversation_id'
);
select is(
  (select is_friend from public.get_or_create_conversation('30000000-0000-4000-8000-000000000001')),
  true,
  'conversation reports is_friend = true for active friends'
);

-- 25-27: Message body and cursor validation
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000001';
select throws_ok(
  $$select * from public.send_message((select conv_id from chat_test_ids), '   ')$$,
  '23514', null,
  'whitespace-only message body is rejected'
);
select throws_ok(
  $$select * from public.send_message((select conv_id from chat_test_ids), repeat('a', 2001))$$,
  '23514', null,
  'message body exceeding 2000 chars is rejected'
);
select throws_ok(
  $$select * from public.list_messages((select conv_id from chat_test_ids), now(), null, 10)$$,
  '22023', null,
  'unpaired keyset pagination cursor is rejected'
);

-- 28-32: Alice sends a message; third party Charlie is completely isolated
select is(
  (select body from public.send_message((select conv_id from chat_test_ids), '  Meet at trailhead  ')),
  'Meet at trailhead',
  'send_message trims outer whitespace and returns inserted row'
);

set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000003';
select is_empty($$select * from public.conversations$$, 'third party Charlie sees zero conversations via RLS');
select is_empty($$select * from public.messages$$, 'third party Charlie sees zero messages via RLS');
select is_empty($$select * from public.list_conversations()$$, 'third party Charlie sees zero conversations via RPC');
select throws_ok(
  $$select * from public.list_messages((select conv_id from chat_test_ids))$$,
  '42501', null,
  'third party Charlie cannot list messages in Alice-Bob conversation'
);
select throws_ok(
  $$select * from public.send_message((select conv_id from chat_test_ids), 'intrusion')$$,
  '42501', null,
  'third party Charlie cannot send messages in Alice-Bob conversation'
);

-- 33: Third party cannot mark Alice-Bob conversation read
select throws_ok(
  $$select public.mark_conversation_read((select conv_id from chat_test_ids))$$,
  '42501', null,
  'third party Charlie cannot mark Alice-Bob conversation read'
);

-- 34-37: Unread counts and mark_conversation_read
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000001';
select is(
  (select unread_count::int from public.list_conversations() where conversation_id = (select conv_id from chat_test_ids)),
  0,
  'sender Alice has unread_count = 0 after sending'
);

set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000002';
select is(
  (select unread_count::int from public.list_conversations() where conversation_id = (select conv_id from chat_test_ids)),
  1,
  'recipient Bob sees unread_count = 1 before reading'
);
select ok(
  public.mark_conversation_read((select conv_id from chat_test_ids)) is not null,
  'Bob marks conversation read'
);
select is(
  (select unread_count::int from public.list_conversations() where conversation_id = (select conv_id from chat_test_ids)),
  0,
  'Bob sees unread_count = 0 after mark_conversation_read'
);

-- 38-40: Deterministic (created_at, id) keyset pagination even with identical timestamps
set local role postgres;
insert into public.messages (id, conversation_id, sender_id, body, created_at)
values
  ('40000000-0000-4000-8000-000000000001', (select conv_id from chat_test_ids), '30000000-0000-4000-8000-000000000001', 'tie-1', '2026-11-19T00:05:00Z'),
  ('40000000-0000-4000-8000-000000000002', (select conv_id from chat_test_ids), '30000000-0000-4000-8000-000000000002', 'tie-2', '2026-11-19T00:05:00Z'),
  ('40000000-0000-4000-8000-000000000003', (select conv_id from chat_test_ids), '30000000-0000-4000-8000-000000000001', 'newer', '2026-11-19T00:06:00Z');

set local role authenticated;
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000001';
select is(
  (select array_agg(body order by created_at desc, id desc) from public.list_messages((select conv_id from chat_test_ids), null, null, 2)),
  array['newer', 'tie-2']::text[],
  'first page of size 2 returns newest and higher-id tie row'
);
select is(
  (
    select array_agg(body order by created_at desc, id desc)
    from public.list_messages(
      (select conv_id from chat_test_ids),
      '2026-11-19T00:05:00Z'::timestamptz,
      '40000000-0000-4000-8000-000000000002'::uuid,
      2
    )
  ),
  array['tie-1', 'Meet at trailhead']::text[],
  'second page using (created_at, id) returns remaining older messages without skipping tie-1'
);

-- 41: Realtime invalidation payload never contains message body
set local role postgres;
select ok(
  not exists (
    select 1
    from realtime.messages as rm
    where rm.topic in (
      'user:30000000-0000-4000-8000-000000000001',
      'user:30000000-0000-4000-8000-000000000002'
    )
      and rm.payload::text ilike '%Meet at trailhead%'
  ),
  'realtime.messages contains invalidation metadata only without message body'
);

-- 42-45: Unread-count (created_at, id) tie handling, NULL last_read_message_id, and send_message clock_timestamp ordering
set local role postgres;
insert into public.messages (id, conversation_id, sender_id, body, created_at)
values
  ('40000000-0000-4000-8000-000000000004', (select conv_id from chat_test_ids), '30000000-0000-4000-8000-000000000002', 'bob-tie-higher', '2026-11-19T00:05:00Z');

update public.conversation_participants
set last_read_at = '2026-11-19T00:05:00Z',
    last_read_message_id = '40000000-0000-4000-8000-000000000002'
where conversation_id = (select conv_id from chat_test_ids)
  and user_id = '30000000-0000-4000-8000-000000000001';

set local role authenticated;
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000001';
select is(
  (select unread_count::int from public.list_conversations() where conversation_id = (select conv_id from chat_test_ids)),
  1,
  'unread_count uses (created_at, id) tie-breaker when created_at equals last_read_at'
);

set local role postgres;
update public.conversation_participants
set last_read_at = '2026-11-19T00:04:59Z',
    last_read_message_id = null
where conversation_id = (select conv_id from chat_test_ids)
  and user_id = '30000000-0000-4000-8000-000000000001';

set local role authenticated;
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000001';
select is(
  (select unread_count::int from public.list_conversations() where conversation_id = (select conv_id from chat_test_ids)),
  2,
  'unread_count falls back to created_at > last_read_at when last_read_message_id is NULL'
);

insert into chat_clock_samples (seq, msg_id, msg_at)
select 1, id, created_at from public.send_message((select conv_id from chat_test_ids), 'clock-1');

select pg_sleep(0.01);

insert into chat_clock_samples (seq, msg_id, msg_at)
select 2, id, created_at from public.send_message((select conv_id from chat_test_ids), 'clock-2');

select ok(
  (select s2.msg_at > s1.msg_at from chat_clock_samples s1, chat_clock_samples s2 where s1.seq = 1 and s2.seq = 2),
  'send_message assigns strictly advancing clock_timestamp() values within one transaction'
);
select ok(
  exists (
    select 1
    from public.conversations as c
    join chat_clock_samples as s2 on s2.seq = 2
    where c.id = (select conv_id from chat_test_ids)
      and c.last_message_id = s2.msg_id
      and c.last_message_at = s2.msg_at
  ),
  'conversations.last_message_at and last_message_id stay consistent with the inserted message'
);

-- 46-50: Atomic (last_read_at, last_read_message_id) read-cursor progression in mark_conversation_read()
set local role postgres;
update public.conversation_participants
set last_read_at = '2026-11-19T00:05:00Z',
    last_read_message_id = '40000000-0000-4000-8000-000000000001'
where conversation_id = (select conv_id from chat_test_ids)
  and user_id = '30000000-0000-4000-8000-000000000001';

update public.conversations
set last_message_at = '2026-11-19T00:05:00Z',
    last_message_id = '40000000-0000-4000-8000-000000000002'
where id = (select conv_id from chat_test_ids);

set local role authenticated;
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000001';
select public.mark_conversation_read((select conv_id from chat_test_ids));

set local role postgres;
select ok(
  exists (
    select 1
    from public.conversation_participants as cp
    where cp.conversation_id = (select conv_id from chat_test_ids)
      and cp.user_id = '30000000-0000-4000-8000-000000000001'
      and cp.last_read_at = '2026-11-19T00:05:00Z'::timestamptz
      and cp.last_read_message_id = '40000000-0000-4000-8000-000000000002'::uuid
  ),
  'with equal timestamps, mark_conversation_read advances cursor to higher message ID'
);

update public.conversation_participants
set last_read_at = '2026-11-19T00:05:00Z',
    last_read_message_id = '40000000-0000-4000-8000-000000000004'
where conversation_id = (select conv_id from chat_test_ids)
  and user_id = '30000000-0000-4000-8000-000000000001';

update public.conversations
set last_message_at = '2026-11-19T00:05:00Z',
    last_message_id = '40000000-0000-4000-8000-000000000002'
where id = (select conv_id from chat_test_ids);

set local role authenticated;
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000001';
select public.mark_conversation_read((select conv_id from chat_test_ids));

set local role postgres;
select ok(
  exists (
    select 1
    from public.conversation_participants as cp
    where cp.conversation_id = (select conv_id from chat_test_ids)
      and cp.user_id = '30000000-0000-4000-8000-000000000001'
      and cp.last_read_at = '2026-11-19T00:05:00Z'::timestamptz
      and cp.last_read_message_id = '40000000-0000-4000-8000-000000000004'::uuid
  ),
  'with equal timestamps, lower incoming message ID does not move read cursor backwards'
);

update public.conversations
set last_message_at = '2026-11-19T00:06:00Z',
    last_message_id = '40000000-0000-4000-8000-000000000003'
where id = (select conv_id from chat_test_ids);

set local role authenticated;
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000001';
select public.mark_conversation_read((select conv_id from chat_test_ids));

set local role postgres;
select ok(
  exists (
    select 1
    from public.conversation_participants as cp
    where cp.conversation_id = (select conv_id from chat_test_ids)
      and cp.user_id = '30000000-0000-4000-8000-000000000001'
      and cp.last_read_at = '2026-11-19T00:06:00Z'::timestamptz
      and cp.last_read_message_id = '40000000-0000-4000-8000-000000000003'::uuid
  ),
  'newer timestamp with lower message ID wins and updates both cursor fields together'
);

update public.conversations
set last_message_at = '2026-11-19T00:05:00Z',
    last_message_id = '40000000-0000-4000-8000-000000000004'
where id = (select conv_id from chat_test_ids);

set local role authenticated;
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000001';
select is(
  public.mark_conversation_read((select conv_id from chat_test_ids)),
  '2026-11-19T00:06:00Z'::timestamptz,
  'older incoming cursor with higher message ID preserves newer cursor timestamp and message ID'
);

set local role postgres;
select ok(
  exists (
    select 1
    from public.conversation_participants as cp
    where cp.conversation_id = (select conv_id from chat_test_ids)
      and cp.user_id = '30000000-0000-4000-8000-000000000001'
      and cp.last_read_at = '2026-11-19T00:06:00Z'::timestamptz
      and cp.last_read_message_id = '40000000-0000-4000-8000-000000000003'::uuid
  ),
  'stale cursor leaves stored last_read_at and last_read_message_id aligned to winning newer cursor'
);

update public.conversations as c
set last_message_at = s2.msg_at,
    last_message_id = s2.msg_id
from chat_clock_samples as s2
where c.id = (select conv_id from chat_test_ids)
  and s2.seq = 2;

set local role authenticated;
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000001';

-- 51-53: Atomic (last_read_at, last_read_message_id) read-cursor progression in send_message()
set local role postgres;
insert into public.messages (id, conversation_id, sender_id, body, created_at)
values
  ('00000000-0000-0000-0000-000000000001', (select conv_id from chat_test_ids), '30000000-0000-4000-8000-000000000002', 'low-uuid-future-anchor', '2026-11-19T00:05:00Z'),
  ('ffffffff-ffff-ffff-ffff-ffffffffffff', (select conv_id from chat_test_ids), '30000000-0000-4000-8000-000000000002', 'high-uuid-past-anchor', '2026-11-19T00:05:00Z');

update public.conversation_participants
set last_read_at = pg_catalog.clock_timestamp() + interval '10 minutes',
    last_read_message_id = '00000000-0000-0000-0000-000000000001',
    updated_at = '2026-11-19T00:07:00Z'
where conversation_id = (select conv_id from chat_test_ids)
  and user_id = '30000000-0000-4000-8000-000000000001';

set local role authenticated;
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000001';
insert into chat_clock_samples (seq, msg_id, msg_at)
select 3, id, created_at from public.send_message((select conv_id from chat_test_ids), 'send-stale-cursor');

set local role postgres;
select ok(
  exists (
    select 1
    from public.conversation_participants as cp
    join chat_clock_samples as s3 on s3.seq = 3
    where cp.conversation_id = (select conv_id from chat_test_ids)
      and cp.user_id = '30000000-0000-4000-8000-000000000001'
      and cp.last_read_at > s3.msg_at
      and cp.last_read_message_id = '00000000-0000-0000-0000-000000000001'::uuid
      and cp.updated_at = '2026-11-19T00:07:00Z'::timestamptz
  ),
  'send_message preserves existing newer timestamp, message ID, and updated_at against stale cursor'
);

update public.conversation_participants
set last_read_at = pg_catalog.clock_timestamp() - interval '10 minutes',
    last_read_message_id = 'ffffffff-ffff-ffff-ffff-ffffffffffff',
    updated_at = '2026-11-19T00:04:00Z'
where conversation_id = (select conv_id from chat_test_ids)
  and user_id = '30000000-0000-4000-8000-000000000001';

set local role authenticated;
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000001';
insert into chat_clock_samples (seq, msg_id, msg_at)
select 4, id, created_at from public.send_message((select conv_id from chat_test_ids), 'send-newer-lower-id');

set local role postgres;
select ok(
  exists (
    select 1
    from public.conversation_participants as cp
    join chat_clock_samples as s4 on s4.seq = 4
    where cp.conversation_id = (select conv_id from chat_test_ids)
      and cp.user_id = '30000000-0000-4000-8000-000000000001'
      and cp.last_read_at = s4.msg_at
      and cp.last_read_message_id = s4.msg_id
      and cp.updated_at = s4.msg_at
  ),
  'send_message with newer timestamp advances last_read_at, last_read_message_id, and updated_at together even with lower message ID'
);

select ok(
  pg_catalog.pg_get_functiondef('public.send_message(uuid, text)'::regprocedure)
    like '%excluded.last_read_at = public.conversation_participants.last_read_at%'
  and pg_catalog.pg_get_functiondef('public.send_message(uuid, text)'::regprocedure)
    like '%excluded.last_read_message_id > public.conversation_participants.last_read_message_id%',
  'send_message uses equal-timestamp message ID tie-breaker in conversation_participants UPSERT'
);

set local role authenticated;
set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000001';

-- 54-58: Unfriending preserves read access while blocking new sends
select is(
  public.remove_friend('30000000-0000-4000-8000-000000000002'),
  true,
  'Alice removes friendship with Bob'
);
select is(
  (select is_friend from public.list_conversations() where conversation_id = (select conv_id from chat_test_ids)),
  false,
  'list_conversations preserves conversation and marks is_friend = false'
);
select is(
  (select count(*)::int from public.list_messages((select conv_id from chat_test_ids))),
  11,
  'existing message history remains readable after unfriending'
);
select throws_ok(
  $$select * from public.send_message((select conv_id from chat_test_ids), 'after unfriend')$$,
  '42501', null,
  'Alice cannot send new messages after unfriending'
);

set local request.jwt.claim.sub = '30000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select * from public.send_message((select conv_id from chat_test_ids), 'after unfriend')$$,
  '42501', null,
  'Bob cannot send new messages after unfriending'
);

set local role postgres;
select * from finish();
rollback;
