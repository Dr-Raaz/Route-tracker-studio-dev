begin;

set local role postgres;
create extension if not exists pgtap with schema extensions;
set local search_path = extensions, public;

select plan(93);

-- Seed verified users with profiles, one verified user without a profile, and one unverified user.
insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
)
values
  ('40000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'loc-alice@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('40000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'loc-bob@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('40000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'loc-charlie@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('40000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'loc-noprofile@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('40000000-0000-4000-8000-000000000005', 'authenticated', 'authenticated', 'loc-unverified@example.test', '', null, '{}'::jsonb, '{}'::jsonb, now(), now());

insert into public.profiles (user_id, username, display_name)
values
  ('40000000-0000-4000-8000-000000000001', 'loc_alice', 'Alice'),
  ('40000000-0000-4000-8000-000000000002', 'loc_bob', 'Bob'),
  ('40000000-0000-4000-8000-000000000003', 'loc_charlie', 'Charlie'),
  ('40000000-0000-4000-8000-000000000005', 'loc_unverified', 'Unverified');

-- 1-2: RLS enabled on both location-sharing tables
select ok((select relrowsecurity from pg_class where oid = 'public.location_share_sessions'::regclass), '1: RLS enabled on location_share_sessions');
select ok((select relrowsecurity from pg_class where oid = 'public.live_locations'::regclass), '2: RLS enabled on live_locations');

-- 3-13: Unauthenticated (anon) rejection on tables and all RPCs
set local role anon;

select throws_ok($$select * from public.location_share_sessions$$, '42501', null, '3: anon cannot read location_share_sessions');
select throws_ok($$select * from public.live_locations$$, '42501', null, '4: anon cannot read live_locations');
select throws_ok($$select * from public.request_location_share('40000000-0000-4000-8000-000000000002')$$, '42501', null, '5: anon cannot call request_location_share');
select throws_ok($$select * from public.accept_location_share('99999999-9999-4999-8999-999999999999'::uuid)$$, '42501', null, '6: anon cannot call accept_location_share');
select throws_ok($$select * from public.decline_location_share('99999999-9999-4999-8999-999999999999'::uuid)$$, '42501', null, '7: anon cannot call decline_location_share');
select throws_ok($$select * from public.end_location_share('99999999-9999-4999-8999-999999999999'::uuid)$$, '42501', null, '8: anon cannot call end_location_share');
select throws_ok($$select * from public.extend_location_share('99999999-9999-4999-8999-999999999999'::uuid)$$, '42501', null, '9: anon cannot call extend_location_share');
select throws_ok($$select public.publish_live_location('99999999-9999-4999-8999-999999999999'::uuid, 37.8, -122.4, null, null, null, pg_catalog.clock_timestamp())$$, '42501', null, '10: anon cannot call publish_live_location');
select throws_ok($$select * from public.get_location_share_sessions()$$, '42501', null, '11: anon cannot call get_location_share_sessions');
select throws_ok($$select * from public.get_live_locations('99999999-9999-4999-8999-999999999999'::uuid)$$, '42501', null, '12: anon cannot call get_live_locations');
select throws_ok($$select public.cleanup_expired_location_shares()$$, '42501', null, '13: anon cannot call cleanup_expired_location_shares');

-- 14-16: Unverified user rejection
set local role authenticated;
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000005';

select throws_ok($$select * from public.request_location_share('40000000-0000-4000-8000-000000000001')$$, '42501', null, '14: unverified user cannot request location share');
select throws_ok($$select * from public.get_location_share_sessions()$$, '42501', null, '15: unverified user cannot list location share sessions');
select throws_ok($$select public.cleanup_expired_location_shares()$$, '42501', null, '16: unverified user cannot run cleanup_expired_location_shares');

-- 17-18: Verified user without completed profile is rejected
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000004';
select throws_ok($$select * from public.request_location_share('40000000-0000-4000-8000-000000000001')$$, '42501', null, '17: user without profile cannot request location share');
select throws_ok($$select * from public.get_location_share_sessions()$$, '42501', null, '18: user without profile cannot list location share sessions');

-- 19-22: Direct client table DML & live_locations direct select denial
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000001';

select throws_ok(
  $$select * from public.live_locations$$,
  '42501', null,
  '19: authenticated user cannot directly select from live_locations'
);
select throws_ok(
  $$insert into public.live_locations (session_id, user_id, latitude, longitude, captured_at) values ('99999999-9999-4999-8999-999999999999'::uuid, '40000000-0000-4000-8000-000000000001', 37.8, -122.4, pg_catalog.clock_timestamp())$$,
  '42501', null,
  '20: authenticated user cannot directly insert into live_locations'
);
select throws_ok(
  $$insert into public.location_share_sessions (user_low, user_high, requester_id, recipient_id, expires_at) values ('40000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000002', '40000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000002', now() + interval '10 minutes')$$,
  '42501', null,
  '21: authenticated user cannot directly insert into location_share_sessions'
);
select throws_ok(
  $$update public.location_share_sessions set status = 'active'$$,
  '42501', null,
  '22: authenticated user cannot directly update location_share_sessions'
);

-- 23-24: Non-friend and self-share rejection
select throws_ok(
  $$select * from public.request_location_share('40000000-0000-4000-8000-000000000003')$$,
  '42501', null,
  '23: non-friend cannot request location sharing'
);
select throws_ok(
  $$select * from public.request_location_share('40000000-0000-4000-8000-000000000001')$$,
  '22023', null,
  '24: self location-share request is rejected'
);

-- Seed friendship between Alice and Bob, plus temp holder for session IDs
set local role postgres;
insert into public.friendships (user_low, user_high)
values ('40000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000002');

create temp table loc_test_ids (
  ab_session_id uuid,
  ac_session_id uuid
);
grant select, insert, update on table loc_test_ids to authenticated;
insert into loc_test_ids (ab_session_id, ac_session_id) values (null, null);

-- 25-28: Request creation (10-min expiry), duplicate/crossed open session prevention
set local role authenticated;
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000001';

update loc_test_ids
set ab_session_id = (
  select session_id from public.request_location_share('40000000-0000-4000-8000-000000000002')
);

select is(
  (select status from public.get_location_share_sessions() where session_id = (select ab_session_id from loc_test_ids)),
  'pending',
  '25: verified friend Alice creates pending location share session'
);
select ok(
  (select expires_at > requested_at + interval '9 minutes' and expires_at <= requested_at + interval '10 minutes 1 second'
   from public.get_location_share_sessions()
   where session_id = (select ab_session_id from loc_test_ids)),
  '26: pending request uses 10-minute default expiry'
);
select is(
  (select outcome from public.request_location_share('40000000-0000-4000-8000-000000000002')),
  'already_pending',
  '27: duplicate request from requester returns already_pending without creating a second session'
);

set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000002';
select is(
  (select outcome from public.request_location_share('40000000-0000-4000-8000-000000000001')),
  'crossed_incoming',
  '28: crossed request from recipient returns crossed_incoming without creating a duplicate open session'
);

-- 29-34: Pre-acceptance privacy & requester self-accept prohibition
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000001';
select throws_ok(
  $$select * from public.accept_location_share((select ab_session_id from loc_test_ids))$$,
  '42501', null,
  '29: requester cannot accept own location-share request'
);
select is(
  (select row(can_accept, is_active) from public.get_location_share_sessions() where session_id = (select ab_session_id from loc_test_ids)),
  row(false, false),
  '30: requester sees can_accept=false and is_active=false on pending session'
);
select throws_ok(
  $$select public.publish_live_location((select ab_session_id from loc_test_ids), 37.801, -122.401, 5.0, null, null, pg_catalog.clock_timestamp())$$,
  '42501', null,
  '31: requester cannot publish location before session acceptance'
);
select throws_ok(
  $$select * from public.get_live_locations((select ab_session_id from loc_test_ids))$$,
  '42501', null,
  '32: pending session exposes no coordinates via get_live_locations'
);

set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select public.publish_live_location((select ab_session_id from loc_test_ids), 37.802, -122.402, 5.0, null, null, pg_catalog.clock_timestamp())$$,
  '42501', null,
  '33: recipient cannot publish location before accepting pending session'
);

set local role postgres;
select is(
  (select count(*)::int from public.live_locations where session_id = (select ab_session_id from loc_test_ids)),
  0,
  '34: zero live_locations rows exist while session is pending'
);

-- 35-38: Recipient Bob accepts (1-hour expiry, active flags, replay & duplicate request blocked)
set local role authenticated;
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000002';

select is(
  (select status from public.accept_location_share((select ab_session_id from loc_test_ids))),
  'active',
  '35: designated recipient Bob can accept pending session'
);
select ok(
  (select is_active and accepted_at is not null and expires_at = accepted_at + interval '1 hour'
   from public.get_location_share_sessions()
   where session_id = (select ab_session_id from loc_test_ids)),
  '36: accepted session lasts exactly one hour after acceptance'
);
select is(
  (select outcome from public.request_location_share('40000000-0000-4000-8000-000000000001')),
  'already_active',
  '37: requesting while session is active returns already_active'
);
select throws_ok(
  $$select * from public.accept_location_share((select ab_session_id from loc_test_ids))$$,
  'P0001', null,
  '38: cannot re-accept an already active session'
);

-- 39-44: Invalid coordinates and sensor validation rejected
select throws_ok(
  $$select public.publish_live_location((select ab_session_id from loc_test_ids), 90.0001, -122.4, null, null, null, pg_catalog.clock_timestamp())$$,
  '23514', null,
  '39: latitude > 90 is rejected'
);
select throws_ok(
  $$select public.publish_live_location((select ab_session_id from loc_test_ids), 'NaN'::double precision, -122.4, null, null, null, pg_catalog.clock_timestamp())$$,
  '23514', null,
  '40: NaN latitude is rejected'
);
select throws_ok(
  $$select public.publish_live_location((select ab_session_id from loc_test_ids), 37.8, -180.0001, null, null, null, pg_catalog.clock_timestamp())$$,
  '23514', null,
  '41: longitude < -180 is rejected'
);
select throws_ok(
  $$select public.publish_live_location((select ab_session_id from loc_test_ids), 37.8, -122.4, -1.0, null, null, pg_catalog.clock_timestamp())$$,
  '23514', null,
  '42: negative accuracy is rejected'
);
select throws_ok(
  $$select public.publish_live_location((select ab_session_id from loc_test_ids), 37.8, -122.4, 5.0, 360.1, null, pg_catalog.clock_timestamp())$$,
  '23514', null,
  '43: heading > 360 is rejected'
);
select throws_ok(
  $$select public.publish_live_location((select ab_session_id from loc_test_ids), 37.8, -122.4, 5.0, 90.0, -0.5, pg_catalog.clock_timestamp())$$,
  '23514', null,
  '44: negative speed is rejected'
);

-- 45-48: captured_at timestamp enforcement (NULL, pre-acceptance, and future skew)
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000001';
select throws_ok(
  $$select public.publish_live_location((select ab_session_id from loc_test_ids), 37.8010, -122.4010)$$,
  '22023', null,
  '45: omitted captured_at defaulting to null is rejected'
);
select throws_ok(
  $$select public.publish_live_location((select ab_session_id from loc_test_ids), 37.8010, -122.4010, 8.0, 45.0, 1.5, null)$$,
  '22023', null,
  '46: explicit null captured_at is rejected'
);
select throws_ok(
  $$select public.publish_live_location(
      (select ab_session_id from loc_test_ids),
      37.8010,
      -122.4010,
      8.0,
      45.0,
      1.5,
      (select accepted_at - interval '1 second' from public.get_location_share_sessions() where session_id = (select ab_session_id from loc_test_ids))
    )$$,
  '42501', null,
  '47: coordinate captured before acceptance is rejected even when submitted after acceptance'
);
select throws_ok(
  $$select public.publish_live_location(
      (select ab_session_id from loc_test_ids),
      37.8010,
      -122.4010,
      8.0,
      45.0,
      1.5,
      pg_catalog.clock_timestamp() + interval '2 minutes 5 seconds'
    )$$,
  '22023', null,
  '48: coordinate with captured_at more than 2 minutes in the future is rejected'
);

-- 49-59: Post-acceptance publishing, monotonic upsert, reading, third-party isolation, and pre-acceptance captured_at read guard
select ok(
  public.publish_live_location(
    (select ab_session_id from loc_test_ids),
    37.8010,
    -122.4010,
    8.0,
    45.0,
    1.5,
    (select accepted_at + interval '1 second' from public.get_location_share_sessions() where session_id = (select ab_session_id from loc_test_ids))
  ) is not null,
  '49: requester Alice publishes initial live location captured after acceptance'
);
select ok(
  public.publish_live_location(
    (select ab_session_id from loc_test_ids),
    37.8015,
    -122.4015,
    6.0,
    90.0,
    2.0,
    (select accepted_at + interval '5 seconds' from public.get_location_share_sessions() where session_id = (select ab_session_id from loc_test_ids))
  ) is not null,
  '50: Alice publishes newer live location'
);

-- Attempt out-of-order overwrite with an older post-acceptance captured_at (+2s < +5s)
select is(
  (
    select row(l.latitude, l.longitude)::text
    from (
      select public.publish_live_location(
        (select ab_session_id from loc_test_ids),
        37.7000,
        -122.3000,
        12.0,
        10.0,
        0.5,
        (select accepted_at + interval '2 seconds' from public.get_location_share_sessions() where session_id = (select ab_session_id from loc_test_ids))
      ) as published_at
    ) as op
    cross join public.get_live_locations((select ab_session_id from loc_test_ids)) as l
    where l.user_id = '40000000-0000-4000-8000-000000000001'
  ),
  row(37.8015::double precision, -122.4015::double precision)::text,
  '51: older captured_at coordinate does not overwrite newer stored coordinate'
);

set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000002';
select ok(
  public.publish_live_location(
    (select ab_session_id from loc_test_ids),
    37.8050,
    -122.4050,
    7.0,
    180.0,
    1.2,
    (select accepted_at + interval '6 seconds' from public.get_location_share_sessions() where session_id = (select ab_session_id from loc_test_ids))
  ) is not null,
  '52: recipient Bob publishes live location captured after acceptance'
);

set local role postgres;
select is(
  (select count(*)::int from public.live_locations where session_id = (select ab_session_id from loc_test_ids)),
  2,
  '53: upsert stores strictly one latest row per participant (no history buildup)'
);

set local role authenticated;
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000001';
select is(
  (select count(*)::int from public.get_live_locations((select ab_session_id from loc_test_ids))),
  2,
  '54: Alice reads both latest coordinates in active session'
);

set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000002';
select is(
  (select latitude from public.get_live_locations((select ab_session_id from loc_test_ids)) where user_id = '40000000-0000-4000-8000-000000000001'),
  37.8015::double precision,
  '55: Bob reads Alice latest coordinate (37.8015) without tampering by his own publish'
);

-- Third party Charlie isolation even knowing ab_session_id UUID
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000003';
select throws_ok(
  $$select * from public.get_live_locations((select ab_session_id from loc_test_ids))$$,
  '42501', null,
  '56: third party Charlie cannot read Alice-Bob session locations even knowing session UUID'
);
select throws_ok(
  $$select public.publish_live_location((select ab_session_id from loc_test_ids), 10.0, 10.0, null, null, null, pg_catalog.clock_timestamp())$$,
  '42501', null,
  '57: third party Charlie cannot publish into Alice-Bob session even knowing session UUID'
);
select is_empty(
  $$select * from public.location_share_sessions where id = (select ab_session_id from loc_test_ids)$$,
  '58: third party Charlie cannot directly select Alice-Bob session via RLS'
);

-- Pre-acceptance captured_at guard even when row is directly inserted/updated with updated_at >= accepted_at
set local role postgres;
update public.live_locations
set captured_at = (
      select accepted_at - interval '1 second'
      from public.location_share_sessions
      where id = (select ab_session_id from loc_test_ids)
    ),
    updated_at = pg_catalog.clock_timestamp()
where session_id = (select ab_session_id from loc_test_ids)
  and user_id = '40000000-0000-4000-8000-000000000001';

set local role authenticated;
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000002';
select is_empty(
  $$select * from public.get_live_locations((select ab_session_id from loc_test_ids)) where user_id = '40000000-0000-4000-8000-000000000001'$$,
  '59: row with captured_at before accepted_at is never returned even if updated_at is after acceptance'
);

set local role postgres;
update public.live_locations
set captured_at = (
      select accepted_at + interval '5 seconds'
      from public.location_share_sessions
      where id = (select ab_session_id from loc_test_ids)
    ),
    updated_at = pg_catalog.clock_timestamp()
where session_id = (select ab_session_id from loc_test_ids)
  and user_id = '40000000-0000-4000-8000-000000000001';

-- 60-65: Extend active session, end session by participant, verify cleanup & rejection
select pg_sleep(0.01);
set local role authenticated;
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000001';

select ok(
  (select expires_at > accepted_at + interval '1 hour'
   from public.extend_location_share((select ab_session_id from loc_test_ids))),
  '60: participant Alice extends active session to clock_timestamp + 1 hour'
);

select is(
  (select row(status, ended_by) from public.end_location_share((select ab_session_id from loc_test_ids))),
  row('ended'::text, '40000000-0000-4000-8000-000000000001'::uuid),
  '61: participant Alice ends active session and records ended_by'
);

set local role postgres;
select is(
  (select count(*)::int from public.live_locations where session_id = (select ab_session_id from loc_test_ids)),
  0,
  '62: ending session deletes associated live_locations rows'
);

set local role authenticated;
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select * from public.get_live_locations((select ab_session_id from loc_test_ids))$$,
  'P0001', null,
  '63: ended session no longer exposes coordinates'
);
select throws_ok(
  $$select public.publish_live_location((select ab_session_id from loc_test_ids), 37.805, -122.405, null, null, null, pg_catalog.clock_timestamp())$$,
  'P0001', null,
  '64: ended session rejects live location publishing'
);
select throws_ok(
  $$select * from public.extend_location_share((select ab_session_id from loc_test_ids))$$,
  'P0001', null,
  '65: ended session cannot be extended'
);

-- 66-69: Decline lifecycle (declined session cannot be accepted)
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000001';
update loc_test_ids
set ab_session_id = (
  select session_id from public.request_location_share('40000000-0000-4000-8000-000000000002')
);

select throws_ok(
  $$select * from public.decline_location_share((select ab_session_id from loc_test_ids))$$,
  '42501', null,
  '66: requester Alice cannot decline her own request'
);

set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000002';
select is(
  (select status from public.decline_location_share((select ab_session_id from loc_test_ids))),
  'declined',
  '67: recipient Bob declines pending request'
);
select throws_ok(
  $$select * from public.accept_location_share((select ab_session_id from loc_test_ids))$$,
  'P0001', null,
  '68: declined session cannot be accepted'
);
select is(
  (select outcome from public.request_location_share('40000000-0000-4000-8000-000000000001')),
  'created',
  '69: fresh session request succeeds after previous session was declined'
);

-- Capture new pending request and accept it
update loc_test_ids
set ab_session_id = (
  select session_id from public.get_location_share_sessions()
  where peer_user_id = '40000000-0000-4000-8000-000000000001'
    and status = 'pending'
  limit 1
);

-- 70-77: Server-authoritative expiry enforcement (even before cleanup updates stored status)
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000001';
select ok(
  (select status = 'active' from public.accept_location_share((select ab_session_id from loc_test_ids))),
  '70: Bob-requested session accepted by Alice'
);
select ok(
  public.publish_live_location((select ab_session_id from loc_test_ids), 37.8100, -122.4100, 4.0, null, null, pg_catalog.clock_timestamp()) is not null,
  '71: Alice publishes location before expiry'
);

set local role postgres;
update public.location_share_sessions
set expires_at = pg_catalog.clock_timestamp() - interval '1 second'
where id = (select ab_session_id from loc_test_ids);

set local role authenticated;
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000002';

select is(
  (select row(status, is_active) from public.get_location_share_sessions() where session_id = (select ab_session_id from loc_test_ids)),
  row('expired'::text, false),
  '72: get_location_share_sessions marks expired session expired immediately based on DB clock'
);
select throws_ok(
  $$select * from public.get_live_locations((select ab_session_id from loc_test_ids))$$,
  'P0001', null,
  '73: expired session exposes no coordinates even before stored status is updated'
);
select throws_ok(
  $$select public.publish_live_location((select ab_session_id from loc_test_ids), 37.811, -122.411, null, null, null, pg_catalog.clock_timestamp())$$,
  'P0001', null,
  '74: expired session rejects live location publishing'
);
select throws_ok(
  $$select * from public.extend_location_share((select ab_session_id from loc_test_ids))$$,
  'P0001', null,
  '75: expired session cannot be extended'
);

select is(
  public.cleanup_expired_location_shares(),
  1,
  '76: cleanup_expired_location_shares cleans up caller expired session'
);

set local role postgres;
select ok(
  (select s.status = 'expired'
   and not exists (select 1 from public.live_locations as l where l.session_id = s.id)
   from public.location_share_sessions as s
   where s.id = (select ab_session_id from loc_test_ids)),
  '77: cleanup transitions session to expired and deletes its live_locations'
);

-- 78: Expired pending request cannot be accepted
set local role authenticated;
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000001';
update loc_test_ids
set ab_session_id = (
  select session_id from public.request_location_share('40000000-0000-4000-8000-000000000002')
);

set local role postgres;
update public.location_share_sessions
set expires_at = pg_catalog.clock_timestamp() - interval '1 second'
where id = (select ab_session_id from loc_test_ids);

set local role authenticated;
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select * from public.accept_location_share((select ab_session_id from loc_test_ids))$$,
  'P0001', null,
  '78: expired pending session cannot be accepted'
);

-- 79-86: Multiple simultaneous friend sessions + friendship removal atomically cancels & purges sharing
set local role postgres;
insert into public.friendships (user_low, user_high)
values ('40000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000003');

set local role authenticated;
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000001';

update loc_test_ids
set ab_session_id = (
  select session_id from public.request_location_share('40000000-0000-4000-8000-000000000002')
),
ac_session_id = (
  select session_id from public.request_location_share('40000000-0000-4000-8000-000000000003')
);

set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000002';
select ok(
  (select status = 'active' from public.accept_location_share((select ab_session_id from loc_test_ids))),
  '79: Bob accepts Alice-Bob session while Alice-Charlie request is also open'
);
select ok(
  public.publish_live_location((select ab_session_id from loc_test_ids), 37.820, -122.420, null, null, null, pg_catalog.clock_timestamp()) is not null,
  '80: Bob publishes into Alice-Bob active session'
);

set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000003';
select ok(
  (select status = 'active' from public.accept_location_share((select ac_session_id from loc_test_ids))),
  '81: Charlie accepts Alice-Charlie session while Alice-Bob session remains active'
);
select ok(
  public.publish_live_location((select ac_session_id from loc_test_ids), 37.830, -122.430, null, null, null, pg_catalog.clock_timestamp()) is not null,
  '82: Charlie publishes into independent Alice-Charlie active session'
);

set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000001';
select is(
  (select count(*)::int from public.get_location_share_sessions() where is_active),
  2,
  '83: Alice holds two simultaneous active sessions with different friends'
);

-- Alice unfriends Bob: must cancel Alice-Bob session, delete its locations, and preserve Alice-Charlie
select is(
  public.remove_friend('40000000-0000-4000-8000-000000000002'),
  true,
  '84: remove_friend removes Alice-Bob friendship and cancels active sharing'
);

set local role postgres;
select ok(
  (select s.status = 'canceled'
   and not exists (select 1 from public.live_locations as l where l.session_id = s.id)
   from public.location_share_sessions as s
   where s.id = (select ab_session_id from loc_test_ids)),
  '85: friendship removal marks open session canceled and deletes associated live_locations'
);

set local role authenticated;
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select * from public.get_live_locations((select ab_session_id from loc_test_ids))$$,
  '42501', null,
  '86: removed friend Bob cannot read locations from canceled session'
);

-- Verify independent Alice-Charlie session stays active under authenticated role
set local role authenticated;
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000001';
select is(
  (select latitude from public.get_live_locations((select ac_session_id from loc_test_ids)) where user_id = '40000000-0000-4000-8000-000000000003'),
  37.830::double precision,
  '87: independent peer sharing persists across another unfriend'
);

-- 88: Verify Realtime invalidation metadata contains no coordinates, and all mutating RPCs share canonical pair advisory locks
set local role postgres;
select ok(
  not exists (
    select 1
    from realtime.messages as rm
    where rm.topic in (
      'user:40000000-0000-4000-8000-000000000001',
      'user:40000000-0000-4000-8000-000000000002',
      'user:40000000-0000-4000-8000-000000000003'
    )
      and (
        rm.payload::text ilike '%latitude%'
        or rm.payload::text ilike '%longitude%'
        or rm.payload::text ilike '%37.8%'
        or rm.payload::text ilike '%-122.4%'
      )
  )
  and pg_catalog.pg_get_functiondef('public.request_location_share(uuid)'::regprocedure) like '%pg_advisory_xact_lock%'
  and pg_catalog.pg_get_functiondef('public.accept_location_share(uuid)'::regprocedure) like '%pg_advisory_xact_lock%'
  and pg_catalog.pg_get_functiondef('public.decline_location_share(uuid)'::regprocedure) like '%pg_advisory_xact_lock%'
  and pg_catalog.pg_get_functiondef('public.end_location_share(uuid)'::regprocedure) like '%pg_advisory_xact_lock%'
  and pg_catalog.pg_get_functiondef('public.extend_location_share(uuid)'::regprocedure) like '%pg_advisory_xact_lock%'
  and pg_catalog.pg_get_functiondef('public.publish_live_location(uuid, double precision, double precision, double precision, double precision, double precision, timestamptz)'::regprocedure) like '%pg_advisory_xact_lock%'
  and pg_catalog.pg_get_functiondef('public.set_location_share_paused(uuid, boolean)'::regprocedure) like '%pg_advisory_xact_lock%'
  and pg_catalog.pg_get_functiondef('public.remove_friend(uuid)'::regprocedure) like '%pg_advisory_xact_lock%',
  '88: realtime invalidation payloads exclude coordinates and all mutating RPCs share canonical pair advisory locks'
);

-- 89-93: Pause-state RPC ambiguity/trigger regression tests
set local role authenticated;
set local request.jwt.claim.sub = '40000000-0000-4000-8000-000000000001';

select is(
  public.set_location_share_paused((select ac_session_id from loc_test_ids), true),
  true,
  '89: Alice pauses active Alice-Charlie session without ON CONFLICT session_id ambiguity'
);

select is(
  (
    select is_paused
    from public.get_location_share_pause_states((select ac_session_id from loc_test_ids))
    where user_id = '40000000-0000-4000-8000-000000000001'
  ),
  true,
  '90: get_location_share_pause_states reflects Alice paused=true'
);

select throws_ok(
  $$select public.publish_live_location((select ac_session_id from loc_test_ids), 37.835, -122.435, 5.0, null, null, pg_catalog.clock_timestamp())$$,
  '55000', null,
  '91: publishing while paused is rejected with SQLSTATE 55000'
);

select is(
  public.set_location_share_paused((select ac_session_id from loc_test_ids), false),
  true,
  '92: Alice resumes active Alice-Charlie session via repeated upsert without ON CONFLICT ambiguity'
);

select ok(
  public.publish_live_location((select ac_session_id from loc_test_ids), 37.836, -122.436, 5.0, null, null, pg_catalog.clock_timestamp()) is not null,
  '93: Alice publishes live location after resuming without ON CONFLICT ambiguity'
);

select * from finish();
rollback;
