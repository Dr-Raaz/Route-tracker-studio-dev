begin;

set local role postgres;
create extension if not exists pgtap with schema extensions;
set local search_path = extensions, public;

select plan(57);

-- Seed verified users with profiles, one verified user without a profile, and one unverified user.
insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
)
values
  ('20000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'alice@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('20000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'bob@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('20000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'charlie@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('20000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'noprofile@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('20000000-0000-4000-8000-000000000005', 'authenticated', 'authenticated', 'unverified@example.test', '', null, '{}'::jsonb, '{}'::jsonb, now(), now());

insert into public.profiles (user_id, username, display_name)
values
  ('20000000-0000-4000-8000-000000000001', 'alice_trail', 'Alice'),
  ('20000000-0000-4000-8000-000000000002', 'bob_ridge', 'Bob'),
  ('20000000-0000-4000-8000-000000000003', 'charlie_peak', 'Charlie'),
  ('20000000-0000-4000-8000-000000000005', 'unverified_user', 'Unverified');

-- 1-3: RLS enabled on all new tables
select ok((select relrowsecurity from pg_class where oid = 'public.friend_requests'::regclass), 'RLS enabled on friend_requests');
select ok((select relrowsecurity from pg_class where oid = 'public.friendships'::regclass), 'RLS enabled on friendships');
select ok((select relrowsecurity from pg_class where oid = 'public.username_lookup_events'::regclass), 'RLS enabled on username_lookup_events');

-- 4-9: Unauthenticated (anon) rejection on tables and RPCs
set local role anon;

select throws_ok($$select * from public.friend_requests$$, '42501', null, 'anon cannot read friend_requests');
select throws_ok($$select * from public.friendships$$, '42501', null, 'anon cannot read friendships');
select throws_ok($$select * from public.username_lookup_events$$, '42501', null, 'anon cannot read username_lookup_events');
select throws_ok($$select * from public.lookup_profile_by_username('alice_trail')$$, '42501', null, 'anon cannot call lookup_profile_by_username');
select throws_ok($$select * from public.send_friend_request('20000000-0000-4000-8000-000000000001')$$, '42501', null, 'anon cannot call send_friend_request');
select throws_ok($$select * from public.list_friends()$$, '42501', null, 'anon cannot call list_friends');

-- 10-14: Unverified user rejection
set local role authenticated;
set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000005';

select throws_ok($$select * from public.lookup_profile_by_username('alice_trail')$$, '42501', null, 'unverified user cannot search usernames');
select throws_ok($$select * from public.send_friend_request('20000000-0000-4000-8000-000000000001')$$, '42501', null, 'unverified user cannot send friend requests');
select throws_ok($$select * from public.list_friend_requests()$$, '42501', null, 'unverified user cannot list friend requests');
select throws_ok($$select * from public.list_friends()$$, '42501', null, 'unverified user cannot list friends');
select throws_ok($$select public.remove_friend('20000000-0000-4000-8000-000000000001')$$, '42501', null, 'unverified user cannot remove friends');

-- 15: Verified user without completed profile is rejected
set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000004';
select throws_ok($$select * from public.lookup_profile_by_username('alice_trail')$$, '42501', null, 'user without a profile cannot search usernames');

-- 16-19: Direct client inspection of other profiles, internal lookup events, and direct DML are blocked
set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000001';

select is_empty(
  $$select user_id from public.profiles where user_id = '20000000-0000-4000-8000-000000000002'$$,
  'user cannot directly select another user profile row'
);
select throws_ok($$select * from public.username_lookup_events$$, '42501', null, 'authenticated user cannot read username_lookup_events');
select throws_ok(
  $$insert into public.friend_requests (sender_id, recipient_id) values ('20000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002')$$,
  '42501', null,
  'authenticated user cannot directly insert into friend_requests'
);
select throws_ok(
  $$insert into public.friendships (user_low, user_high) values ('20000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002')$$,
  '42501', null,
  'authenticated user cannot directly insert into friendships'
);

-- 20-23: Exact username lookup, normalization, validation, and minimal column exposure
select throws_ok($$select * from public.lookup_profile_by_username('bad name')$$, '23514', null, 'invalid username format rejected');
select is_empty($$select * from public.lookup_profile_by_username('unknown_user')$$, 'non-existent username returns empty set');

select is(
  (select relationship_status from public.lookup_profile_by_username('  ALICE_TRAIL  ')),
  'self',
  'lookup normalizes input and identifies self'
);

select is(
  (select row(user_id, username, display_name, relationship_status, pending_request_id)
   from public.lookup_profile_by_username('  Bob_Ridge ')),
  row('20000000-0000-4000-8000-000000000002'::uuid, 'bob_ridge'::text, 'Bob'::text, 'none'::text, null::uuid),
  'lookup returns minimal profile fields and none status for unrelated user'
);

-- 24: Self-request rejection
select throws_ok(
  $$select * from public.send_friend_request('20000000-0000-4000-8000-000000000001')$$,
  '22023', null,
  'self-request is rejected'
);

-- 25-28: Duplicate request handling & lookup outgoing_pending status
select is(
  (select outcome from public.send_friend_request('20000000-0000-4000-8000-000000000002')),
  'created',
  'first request from Alice to Bob is created'
);

select is(
  (select outcome from public.send_friend_request('20000000-0000-4000-8000-000000000002')),
  'already_pending',
  'duplicate request from Alice to Bob returns already_pending without duplicating'
);

select is(
  (select count(*)::int from public.friend_requests where sender_id = '20000000-0000-4000-8000-000000000001' and recipient_id = '20000000-0000-4000-8000-000000000002' and status = 'pending'),
  1,
  'only one pending request exists after duplicate send'
);

select is(
  (select relationship_status from public.lookup_profile_by_username('bob_ridge')),
  'outgoing_pending',
  'lookup shows outgoing_pending to sender'
);

-- 29-32: Crossed request handling, incoming_pending lookup, and request listing for Bob
set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000002';

select is(
  (select relationship_status from public.lookup_profile_by_username('alice_trail')),
  'incoming_pending',
  'lookup shows incoming_pending to recipient'
);

select is(
  (select outcome from public.send_friend_request('20000000-0000-4000-8000-000000000001')),
  'crossed_incoming',
  'crossed request returns crossed_incoming instead of silently accepting'
);

select is(
  (select count(*)::int from public.friendships),
  0,
  'crossed request does not auto-create a friendship'
);

select is(
  (select row(direction, peer_user_id, peer_username, peer_display_name) from public.list_friend_requests()),
  row('incoming'::text, '20000000-0000-4000-8000-000000000001'::uuid, 'alice_trail'::text, 'Alice'::text),
  'recipient Bob sees incoming request with Alice minimal profile'
);

-- 33-35: Request listing isolation & missing-id validation for Charlie
set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000003';
select is_empty($$select * from public.list_friend_requests()$$, 'third party Charlie sees no Alice-Bob requests');
select is_empty($$select * from public.friend_requests$$, 'third party Charlie cannot select Alice-Bob friend_requests');
select throws_ok(
  $$select * from public.respond_friend_request('99999999-9999-4999-8999-999999999999'::uuid, 'accept')$$,
  'P0002', null,
  'unknown request id raises P0002'
);

-- Capture actual request ID for authorization assertions
set local role postgres;
create temp table test_ids (req_id uuid);
insert into test_ids (req_id)
select id from public.friend_requests
where sender_id = '20000000-0000-4000-8000-000000000001'
  and recipient_id = '20000000-0000-4000-8000-000000000002'
  and status = 'pending';
grant select on table test_ids to authenticated;

-- 36-40: Unauthorized accept/decline/cancel rejection
set local role authenticated;
set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000003';
select throws_ok(
  $$select * from public.respond_friend_request((select req_id from test_ids), 'accept')$$,
  '42501', null,
  'third party cannot accept request'
);
select throws_ok(
  $$select * from public.respond_friend_request((select req_id from test_ids), 'cancel')$$,
  '42501', null,
  'third party cannot cancel request'
);

set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000001';
select throws_ok(
  $$select * from public.respond_friend_request((select req_id from test_ids), 'accept')$$,
  '42501', null,
  'sender cannot accept own request'
);
select throws_ok(
  $$select * from public.respond_friend_request((select req_id from test_ids), 'decline')$$,
  '42501', null,
  'sender cannot decline own request'
);

set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select * from public.respond_friend_request((select req_id from test_ids), 'cancel')$$,
  '42501', null,
  'recipient cannot cancel sender request'
);

-- 41-45: Bob accepts -> atomic canonical friendship created, lookup shows friends, replay & duplicate blocked
select is(
  (select status from public.respond_friend_request((select req_id from test_ids), 'accept')),
  'accepted',
  'recipient Bob can accept incoming request'
);
select throws_ok(
  $$select * from public.respond_friend_request((select req_id from test_ids), 'accept')$$,
  'P0001', null,
  'replaying acceptance on non-pending request is rejected'
);
select is(
  (select count(*)::int from public.friendships where user_low = '20000000-0000-4000-8000-000000000001' and user_high = '20000000-0000-4000-8000-000000000002'),
  1,
  'acceptance creates exactly one canonical friendship'
);
select is(
  (select relationship_status from public.lookup_profile_by_username('alice_trail')),
  'friends',
  'lookup reports friends status after acceptance'
);
select throws_ok(
  $$select * from public.send_friend_request('20000000-0000-4000-8000-000000000001')$$,
  'P0001', null,
  'cannot send friend request to an existing friend'
);

-- 46-47: Friend listing isolation & third-party remove_friend isolation
set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000003';
select is_empty($$select * from public.list_friends()$$, 'Charlie sees zero friends');
select is(
  public.remove_friend('20000000-0000-4000-8000-000000000001'),
  false,
  'Charlie removing Alice has no effect on Alice-Bob friendship'
);

-- 48-50: Removing friendship by member works and restores none status
set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000001';
select is(
  (select friend_user_id from public.list_friends()),
  '20000000-0000-4000-8000-000000000002'::uuid,
  'Alice sees Bob in list_friends'
);
select is(
  public.remove_friend('20000000-0000-4000-8000-000000000002'),
  true,
  'Alice removes friendship with Bob'
);
select is_empty($$select * from public.list_friends()$$, 'Alice sees zero friends after removal');

-- 51-52: Sender cancel and recipient decline lifecycle
select is(
  (select status from public.respond_friend_request(
    (select request_id from public.send_friend_request('20000000-0000-4000-8000-000000000003')),
    'cancel'
  )),
  'canceled',
  'sender Alice can cancel her pending request to Charlie'
);

set local role authenticated;
set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000001';
select is(
  (select outcome from public.send_friend_request('20000000-0000-4000-8000-000000000003')),
  'created',
  'Alice can send a fresh request to Charlie after canceling the previous one'
);

set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000003';
select is(
  (select status from public.respond_friend_request(
    (select request_id from public.list_friend_requests() where peer_user_id = '20000000-0000-4000-8000-000000000001' limit 1),
    'decline'
  )),
  'declined',
  'recipient Charlie can decline Alice request'
);

-- 53-54: Friendship canonical-order and uniqueness table constraints
set local role postgres;
select throws_ok(
  $$insert into public.friendships (user_low, user_high) values ('20000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001')$$,
  '23514', null,
  'friendships enforces canonical user_low < user_high ordering'
);
insert into public.friendships (user_low, user_high)
values ('20000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002');
select throws_ok(
  $$insert into public.friendships (user_low, user_high) values ('20000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002')$$,
  '23505', null,
  'friendships unique constraint rejects duplicate pairs'
);

-- 55-56: Rate limit test (expired events cleaned up; 25 searches allowed; 26th blocked with P0429)
set local role postgres;
delete from public.username_lookup_events where caller_id = '20000000-0000-4000-8000-000000000003';
insert into public.username_lookup_events (caller_id, created_at)
select '20000000-0000-4000-8000-000000000003', now() - interval '61 seconds'
from generate_series(1, 30);

set local role authenticated;
set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000003';
select is(
  (select relationship_status from public.lookup_profile_by_username('alice_trail')),
  'none',
  'expired lookup events (>60s) are cleaned up and do not block new search'
);

set local role postgres;
insert into public.username_lookup_events (caller_id, created_at)
select '20000000-0000-4000-8000-000000000003', now()
from generate_series(1, 24);

set local role authenticated;
set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000003';
select throws_ok(
  $$select * from public.lookup_profile_by_username('alice_trail')$$,
  'P0429', null,
  '26th username lookup within 60 seconds is rate-limited'
);

set local role postgres;
select * from finish();
rollback;
