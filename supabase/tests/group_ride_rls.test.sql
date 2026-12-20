begin;

set local role postgres;
create extension if not exists pgtap with schema extensions;
set local search_path = extensions, public;

select plan(77);

-- Seed 21 verified users with profiles (leader + 20 candidate riders),
-- plus 1 verified user without profile, 1 unverified user, and 1 outsider stranger.
do $$
declare
  v_idx integer;
  v_uid uuid;
begin
  for v_idx in 1..21 loop
    v_uid := ('70000000-0000-4000-8000-' || lpad(v_idx::text, 12, '0'))::uuid;
    insert into auth.users (
      id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at
    )
    values (
      v_uid, 'authenticated', 'authenticated',
      'gr-rider-' || v_idx || '@example.test', '', now(),
      '{}'::jsonb, '{}'::jsonb, now(), now()
    );

    insert into public.profiles (user_id, username, display_name)
    values (v_uid, 'gr_rider_' || v_idx, 'Rider ' || v_idx);
  end loop;
end;
$$;

insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
)
values
  ('70000000-0000-4000-8000-000000000090', 'authenticated', 'authenticated', 'gr-stranger@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('70000000-0000-4000-8000-000000000091', 'authenticated', 'authenticated', 'gr-noprofile@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('70000000-0000-4000-8000-000000000092', 'authenticated', 'authenticated', 'gr-unverified@example.test', '', null, '{}'::jsonb, '{}'::jsonb, now(), now());

insert into public.profiles (user_id, username, display_name)
values
  ('70000000-0000-4000-8000-000000000090', 'gr_stranger', 'Stranger User'),
  ('70000000-0000-4000-8000-000000000092', 'gr_unverified', 'Unverified User');

-- 1-8: RLS enabled on remaining Group Ride tables & invitation artifacts completely removed
select ok((select relrowsecurity from pg_class where oid = 'public.group_rides'::regclass), '1: RLS enabled on group_rides');
select ok((select relrowsecurity from pg_class where oid = 'public.group_ride_participants'::regclass), '2: RLS enabled on group_ride_participants');
select ok((select relrowsecurity from pg_class where oid = 'public.group_ride_events'::regclass), '3: RLS enabled on group_ride_events');
select ok((select relrowsecurity from pg_class where oid = 'public.group_ride_location_latest'::regclass), '4: RLS enabled on group_ride_location_latest');
select ok(to_regclass('public.group_ride_invitations') is null, '5: obsolete group_ride_invitations table is removed');
select ok(to_regclass('public.group_ride_invitation_redemptions') is null, '6: obsolete group_ride_invitation_redemptions table is removed');
select is(
  (
    select count(*)::integer
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'create_group_ride_invitation',
        'redeem_group_ride_invitation',
        'revoke_group_ride_invitation',
        'list_group_ride_invitations',
        '_group_ride_sha256_hex',
        '_group_ride_normalize_code',
        '_group_ride_generate_manual_code'
      )
  ),
  0,
  '7: obsolete Group Ride invitation RPCs and helpers are removed'
);
select is(
  (
    select count(*)::integer
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'group_ride_participants'
      and column_name = 'invitation_id'
  ),
  0,
  '8: group_ride_participants no longer has invitation_id column'
);

-- 9-17: Anon access blocked on tables, RPCs, and helper functions
set local role anon;
select throws_ok($$select * from public.group_rides$$, '42501', null, '9: anon cannot read group_rides');
select throws_ok($$select * from public.group_ride_participants$$, '42501', null, '10: anon cannot read group_ride_participants');
select throws_ok($$select * from public.group_ride_location_latest$$, '42501', null, '11: anon cannot read group_ride_location_latest');
select throws_ok($$select * from public.create_group_ride('Anon Ride', 'motorcycle', null, null)$$, '42501', null, '12: anon cannot create_group_ride');
select throws_ok($$select * from public.list_my_group_rides()$$, '42501', null, '13: anon cannot list_my_group_rides');
select throws_ok($$select * from public.start_group_ride('99999999-9999-4999-8999-999999999999')$$, '42501', null, '14: anon cannot start_group_ride');
select throws_ok($$select public._group_ride_rls_is_active_participant('99999999-9999-4999-8999-999999999999')$$, '42501', null, '15: anon cannot execute _group_ride_rls_is_active_participant');
select throws_ok($$select public._group_ride_rls_can_read_locations('99999999-9999-4999-8999-999999999999')$$, '42501', null, '16: anon cannot execute _group_ride_rls_can_read_locations');
select throws_ok($$select public._group_ride_is_active_participant('99999999-9999-4999-8999-999999999999', '70000000-0000-4000-8000-000000000001')$$, '42501', null, '17: anon cannot execute private two-argument membership helper');

-- 18-20: Unverified & profile-less authenticated users rejected
set local role authenticated;
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000092';
select throws_ok($$select * from public.create_group_ride('Unverified Ride', 'car', null, null)$$, '42501', null, '18: unverified user cannot create_group_ride');
select throws_ok($$select * from public.list_my_group_rides()$$, '42501', null, '19: unverified user cannot list_my_group_rides');

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000091';
select throws_ok($$select * from public.create_group_ride('No Profile Ride', 'car', null, null)$$, '42501', null, '20: profile-less user cannot create_group_ride');

-- 21-30: Direct authenticated client table access denied & helper privilege isolation
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';
select throws_ok($$select * from public.group_rides$$, '42501', null, '21: authenticated user cannot select group_rides directly by default');
select throws_ok($$select * from public.group_ride_participants$$, '42501', null, '22: authenticated user cannot select group_ride_participants directly by default');
select throws_ok($$select * from public.group_ride_events$$, '42501', null, '23: authenticated user cannot select group_ride_events directly by default');
select throws_ok($$select * from public.group_ride_location_latest$$, '42501', null, '24: authenticated user cannot select group_ride_location_latest directly by default');
select throws_ok($$insert into public.group_rides (name, transport_category, owner_user_id, leader_user_id) values ('Bypass', 'car', '70000000-0000-4000-8000-000000000001', '70000000-0000-4000-8000-000000000001')$$, '42501', null, '25: authenticated user cannot insert group_rides directly');
select throws_ok($$insert into public.group_ride_participants (ride_id, user_id, role, transport_category) values ('99999999-9999-4999-8999-999999999999', '70000000-0000-4000-8000-000000000001', 'rider', 'car')$$, '42501', null, '26: authenticated user cannot insert group_ride_participants directly');
select ok(
  pg_catalog.has_function_privilege('authenticated', 'public._group_ride_rls_is_active_participant(uuid)', 'EXECUTE'),
  '27: authenticated has EXECUTE privilege on _group_ride_rls_is_active_participant'
);
select ok(
  pg_catalog.has_function_privilege('authenticated', 'public._group_ride_rls_can_read_locations(uuid)', 'EXECUTE'),
  '28: authenticated has EXECUTE privilege on _group_ride_rls_can_read_locations'
);
select ok(
  not pg_catalog.has_function_privilege('authenticated', 'public._group_ride_is_active_participant(uuid, uuid)', 'EXECUTE'),
  '29: authenticated does not have EXECUTE privilege on private two-argument _group_ride_is_active_participant'
);
select throws_ok(
  $$select public._group_ride_is_active_participant('99999999-9999-4999-8999-999999999999', '70000000-0000-4000-8000-000000000002')$$,
  '42501', null,
  '30: authenticated user cannot call private two-argument helper to inspect arbitrary membership'
);

-- Temp holder for generated ride IDs
set local role postgres;
create temp table gr_test_ctx (
  ride_id uuid,
  handoff_ride_id uuid,
  stranger_ride_id uuid,
  cancel_ride_id uuid
);
grant select, insert, update on table gr_test_ctx to authenticated;
insert into gr_test_ctx (ride_id) values (null);

-- 31-33: Ride creation -> creator becomes leader, lobby state, restricted joining policy, 20 cap
set local role authenticated;
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';

update gr_test_ctx
set ride_id = (
  select ride_id from public.create_group_ride('Sunday Coastal Run', 'motorcycle', 'Half Moon Bay', 'Steady pace')
);

select is(
  (select status || ':' || joining_policy || ':' || max_participants::text from public.list_my_group_rides() where ride_id = (select ride_id from gr_test_ctx)),
  'lobby:restricted:20',
  '31: ride created in lobby status with restricted joining policy and cap 20'
);

select is(
  (select leader_user_id from public.list_my_group_rides() where ride_id = (select ride_id from gr_test_ctx)),
  '70000000-0000-4000-8000-000000000001'::uuid,
  '32: creator automatically becomes ride leader'
);

select is(
  (select pg_catalog.jsonb_array_length(participants) from public.list_my_group_rides() where ride_id = (select ride_id from gr_test_ctx)),
  1,
  '33: newly created lobby has exactly 1 active participant (leader)'
);

-- Seed Rider 2 and Rider 3 as active participants inside the primary test ride via privileged role
-- (leader User 1 remains active in ride_id).
set local role postgres;
insert into public.group_ride_participants (ride_id, user_id, role, transport_category, status, readiness)
values
  ((select ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000002', 'rider', 'motorcycle', 'active', 'waiting'),
  ((select ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000003', 'rider', 'motorcycle', 'active', 'waiting');

-- 34-37: Non-participant & non-leader access controls
set local role authenticated;
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000090';

select throws_ok(
  $$select * from public.get_group_ride_details((select ride_id from gr_test_ctx))$$,
  '42501', null,
  '34: non-participant cannot inspect ride details'
);

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select * from public.update_group_ride_roles((select ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000003', null, false)$$,
  '42501', null,
  '35: non-leader cannot assign sweep'
);
select throws_ok(
  $$select * from public.start_group_ride((select ride_id from gr_test_ctx))$$,
  '42501', null,
  '36: non-leader cannot start ride'
);

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';
select throws_ok(
  $$select * from public.update_group_ride_roles((select ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000090', null, false)$$,
  '23514', null,
  '37: non-participant cannot be assigned as sweep'
);

-- 38-39: Sweep assignment & orphan-leader prevention on primary ride (leader stays active)
select is(
  (select sweep_user_id from public.update_group_ride_roles((select ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000002', null, false)),
  '70000000-0000-4000-8000-000000000002'::uuid,
  '38: leader assigns Rider 2 as sweep'
);

select throws_ok(
  $$select * from public.leave_group_ride((select ride_id from gr_test_ctx))$$,
  'P0001', null,
  '39: leader with other active riders must transfer leadership before leaving'
);

-- 40-42: Leadership transfer & former-leader leave on dedicated handoff ride
update gr_test_ctx
set handoff_ride_id = (
  select ride_id from public.create_group_ride('Leadership Handoff Run', 'motorcycle', null, null)
);

set local role postgres;
insert into public.group_ride_participants (ride_id, user_id, role, transport_category, status, readiness)
values
  ((select handoff_ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000003', 'rider', 'motorcycle', 'active', 'ready');

set local role authenticated;
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';

select is(
  (select leader_user_id from public.update_group_ride_roles((select handoff_ride_id from gr_test_ctx), null, '70000000-0000-4000-8000-000000000003', false)),
  '70000000-0000-4000-8000-000000000003'::uuid,
  '40: leader transfers leadership to Rider 3 on handoff ride'
);

select is(
  (select ride_status from public.leave_group_ride((select handoff_ride_id from gr_test_ctx))),
  'lobby',
  '41: former leader leaves without orphaning lobby'
);

select is(
  public._group_ride_rls_is_active_participant((select handoff_ride_id from gr_test_ctx)),
  false,
  '42: former leader with status=left is excluded by _group_ride_rls_is_active_participant'
);

-- 43: Readiness update on primary ride
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
select is(
  public.set_group_ride_readiness((select ride_id from gr_test_ctx), 'ready'),
  true,
  '43: active participant updates readiness to ready'
);

-- 44-45: Database-level 20-participant cap trigger saturation & 21st rider rejection
-- Preserves existing Leader (User 1), Rider 2, and Rider 3; adds ONLY distinct Riders 4..20.
set local role postgres;
do $$
declare
  v_idx integer;
  v_uid uuid;
  v_ride_id uuid;
begin
  select ride_id into v_ride_id from gr_test_ctx;

  for v_idx in 4..20 loop
    v_uid := ('70000000-0000-4000-8000-' || lpad(v_idx::text, 12, '0'))::uuid;
    insert into public.group_ride_participants (ride_id, user_id, role, transport_category, status, readiness)
    values (v_ride_id, v_uid, 'rider', 'motorcycle', 'active', 'waiting');
  end loop;
end;
$$;

set local role authenticated;
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';
select is(
  (select pg_catalog.jsonb_array_length(participants) from public.get_group_ride_details((select ride_id from gr_test_ctx))),
  20,
  '44: ride holds exactly 20 distinct active participants including leader'
);

set local role postgres;
select throws_ok(
  $$insert into public.group_ride_participants (ride_id, user_id, role, transport_category, status, readiness) values ((select ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000021', 'rider', 'motorcycle', 'active', 'waiting')$$,
  'P0001',
  'This Group Ride is full (maximum 20 participants including the leader).',
  '45: 21st active participant is strictly rejected at the database level'
);

-- 46: Mock GPS rejection check
select throws_ok(
  $$insert into public.group_ride_location_latest (ride_id, user_id, latitude, longitude, is_mock, captured_at) values ((select ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000001', 37.77, -122.41, true, now())$$,
  '23514', null,
  '46: group_ride_location_latest rejects mock coordinates'
);

-- 47-72: RLS Helper Execution & Live Location Privacy across lobby -> active -> completed & cancelled
set local role authenticated;
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000090';
update gr_test_ctx
set stranger_ride_id = (
  select ride_id from public.create_group_ride('Stranger Active Ride', 'car', null, null)
);
do $$
begin
  perform * from public.start_group_ride((select stranger_ride_id from gr_test_ctx));
end $$;

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000003';
do $$
begin
  perform * from public.start_group_ride((select handoff_ride_id from gr_test_ctx));
end $$;

set local role postgres;
insert into public.group_ride_location_latest (ride_id, user_id, latitude, longitude, is_mock, captured_at)
values
  ((select ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000001', 37.7749, -122.4194, false, now()),
  ((select ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000002', 37.7755, -122.4201, false, now()),
  ((select stranger_ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000090', 34.0522, -118.2437, false, now()),
  ((select handoff_ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000003', 37.7810, -122.4110, false, now());

-- Direct execution of safe RLS helpers under authenticated role
set local role authenticated;
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
select is(
  public._group_ride_rls_is_active_participant((select ride_id from gr_test_ctx)),
  true,
  '47: _group_ride_rls_is_active_participant executes under authenticated for active participant'
);
select is(
  public._group_ride_rls_can_read_locations((select ride_id from gr_test_ctx)),
  false,
  '48: _group_ride_rls_can_read_locations returns false while ride is still in lobby status'
);

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000090';
select is(
  public._group_ride_rls_is_active_participant((select ride_id from gr_test_ctx)),
  false,
  '49: _group_ride_rls_is_active_participant returns false for nonparticipant'
);

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000092';
select is(
  public._group_ride_rls_is_active_participant((select ride_id from gr_test_ctx)),
  false,
  '50: _group_ride_rls_is_active_participant returns false for unverified user'
);

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000091';
select is(
  public._group_ride_rls_is_active_participant((select ride_id from gr_test_ctx)),
  false,
  '51: _group_ride_rls_is_active_participant returns false for profile-less verified user'
);

-- Grant temporary SELECT inside this rolled-back test transaction to exercise all four RLS policies directly.
set local role postgres;
grant select on table public.group_rides to authenticated;
grant select on table public.group_ride_participants to authenticated;
grant select on table public.group_ride_events to authenticated;
grant select on table public.group_ride_location_latest to authenticated;

set local role authenticated;
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
select is(
  (select count(*)::integer from public.group_rides),
  1,
  '52: authenticated participant RLS policy on group_rides executes and scopes to active membership'
);
select is(
  (select count(*)::integer from public.group_ride_participants where ride_id = (select ride_id from gr_test_ctx)),
  20,
  '53: authenticated participant RLS policy on group_ride_participants executes cleanly'
);
select ok(
  (select count(*) >= 1 from public.group_ride_events where ride_id = (select ride_id from gr_test_ctx)),
  '54: authenticated participant RLS policy on group_ride_events executes cleanly'
);
select is(
  (select count(*)::integer from public.group_ride_location_latest where ride_id = (select ride_id from gr_test_ctx)),
  0,
  '55: active participant cannot read group_ride_location_latest while ride is still in lobby status'
);

-- Start primary ride (lobby -> active)
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';
select is(
  (select status from public.start_group_ride((select ride_id from gr_test_ctx))),
  'active',
  '56: leader starts ride (lobby -> active)'
);

-- Active participants CAN read locations during an active ride
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
select is(
  public._group_ride_rls_can_read_locations((select ride_id from gr_test_ctx)),
  true,
  '57: _group_ride_rls_can_read_locations executes under authenticated and returns true during active ride'
);
select is(
  (select count(*)::integer from public.group_ride_location_latest where ride_id = (select ride_id from gr_test_ctx)),
  2,
  '58: active participant can read participant locations during an active ride'
);

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';
select is(
  (select count(*)::integer from public.group_ride_location_latest where ride_id = (select ride_id from gr_test_ctx)),
  2,
  '59: active leader can read participant locations during an active ride'
);

-- Active participant in Ride A CANNOT read locations of another active ride (Ride B)
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
select is(
  (select count(*)::integer from public.group_ride_location_latest where ride_id = (select stranger_ride_id from gr_test_ctx)),
  0,
  '60: active participant cannot access another ride''s location rows'
);

-- Nonparticipant (verified user in another ride) CANNOT read locations of primary ride
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000090';
select is(
  (select count(*)::integer from public.group_ride_location_latest where ride_id = (select ride_id from gr_test_ctx)),
  0,
  '61: nonparticipant cannot read group_ride_location_latest for active ride'
);

-- Unverified user CANNOT read any participant location
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000092';
select is(
  (select count(*)::integer from public.group_ride_location_latest),
  0,
  '62: unauthorized/unverified user cannot read any participant location'
);

-- Profile-less user CANNOT read any participant location
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000091';
select is(
  (select count(*)::integer from public.group_ride_location_latest),
  0,
  '63: profile-less user cannot read any participant location'
);

-- Former participant who left handoff ride CANNOT read locations even while handoff ride is active
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';
select is(
  (select count(*)::integer from public.group_ride_location_latest where ride_id = (select handoff_ride_id from gr_test_ctx)),
  0,
  '64: former participant who left cannot read locations of active ride'
);

-- Lifecycle completion & post-completion privacy lockdown
select throws_ok(
  $$select * from public.start_group_ride((select ride_id from gr_test_ctx))$$,
  'P0001', null,
  '65: cannot start ride that is already active'
);

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select * from public.end_group_ride((select ride_id from gr_test_ctx))$$,
  '42501', null,
  '66: non-leader cannot end active ride'
);

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';
select is(
  (select status from public.end_group_ride((select ride_id from gr_test_ctx))),
  'completed',
  '67: leader ends active ride (active -> completed)'
);

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
select is(
  public._group_ride_rls_can_read_locations((select ride_id from gr_test_ctx)),
  false,
  '68: _group_ride_rls_can_read_locations returns false after ride completion'
);
select is(
  (select count(*)::integer from public.group_ride_location_latest where ride_id = (select ride_id from gr_test_ctx)),
  0,
  '69: active participant cannot read locations after ride is completed'
);

-- Cancellation & post-cancellation privacy lockdown
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';
update gr_test_ctx
set cancel_ride_id = (
  select ride_id from public.create_group_ride('Cancel Privacy Ride', 'bicycle', null, null)
);

set local role postgres;
insert into public.group_ride_participants (ride_id, user_id, role, transport_category, status, readiness)
values ((select cancel_ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000002', 'rider', 'bicycle', 'active', 'ready');
insert into public.group_ride_location_latest (ride_id, user_id, latitude, longitude, is_mock, captured_at)
values ((select cancel_ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000001', 37.80, -122.40, false, now());

set local role authenticated;
select is(
  (select status from public.end_group_ride((select cancel_ride_id from gr_test_ctx))),
  'cancelled',
  '70: leader ending lobby ride transitions status cleanly to cancelled'
);

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
select is(
  public._group_ride_rls_can_read_locations((select cancel_ride_id from gr_test_ctx)),
  false,
  '71: _group_ride_rls_can_read_locations returns false after ride cancellation'
);
select is(
  (select count(*)::integer from public.group_ride_location_latest where ride_id = (select cancel_ride_id from gr_test_ctx)),
  0,
  '72: active participant cannot read locations after ride is cancelled'
);

-- Restore strict table privilege lockdown and verify preserved records
set local role postgres;
revoke select on table public.group_rides from authenticated;
revoke select on table public.group_ride_participants from authenticated;
revoke select on table public.group_ride_events from authenticated;
revoke select on table public.group_ride_location_latest from authenticated;

select ok(
  (select count(*) = 20 from public.group_ride_participants where ride_id = (select ride_id from gr_test_ctx) and status = 'active'),
  '73: participant records preserved after ride completion'
);
select ok(
  (select count(*) >= 4 from public.group_ride_events where ride_id = (select ride_id from gr_test_ctx)),
  '74: structured ride events preserved after ride completion'
);

-- 75-76: Security hygiene: exact search_path="" pinning & metadata-only realtime broadcast
select is(
  (
    select count(*)::integer
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname like '%group_ride%'
      and p.prosecdef = true
      and not ('search_path=""' = any(coalesce(p.proconfig, array[]::text[])))
  ),
  0,
  '75: every Group Ride SECURITY DEFINER function pins empty search_path=""'
);

select is(
  (
    select count(*)::integer
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname like '%group_ride%'
      and pg_catalog.pg_get_functiondef(p.oid) ilike '%realtime.send%'
      and (
        pg_catalog.pg_get_functiondef(p.oid) ilike '%invite_token%'
        or (
          p.proname <> '_group_ride_emit_location_update'
          and (
            pg_catalog.pg_get_functiondef(p.oid) ilike '%latitude%'
            or pg_catalog.pg_get_functiondef(p.oid) ilike '%longitude%'
          )
        )
      )
  ),
  0,
  '76: non-location Group Ride realtime broadcast helpers emit metadata-only invalidations without invite tokens or coordinates'
);

select ok(
  exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = '_group_ride_emit_location_update'
      and p.prosecdef = true
      and ('search_path=""' = any(coalesce(p.proconfig, array[]::text[])))
      and not pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
      and not pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE')
      and not exists (
        select 1
        from pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))) as acl
        where acl.grantee = 0
          and acl.privilege_type = 'EXECUTE'
      )
      and pg_catalog.pg_get_functiondef(p.oid) ilike '%private => true%'
      and pg_catalog.pg_get_functiondef(p.oid) ilike '%group_ride_location_updated%'
      and pg_catalog.pg_get_functiondef(p.oid) ilike '%''user:'' || v_recipient_id::text%'
      and pg_catalog.pg_get_functiondef(p.oid) ilike '%from public.group_ride_participants%'
      and pg_catalog.pg_get_functiondef(p.oid) ilike '%grp.ride_id = p_ride_id%'
      and pg_catalog.pg_get_functiondef(p.oid) ilike '%grp.status = ''active''%'
      and pg_catalog.pg_get_functiondef(p.oid) not ilike '%invite_token%'
      and pg_catalog.pg_get_functiondef(p.oid) not ilike '%password%'
      and pg_catalog.pg_get_functiondef(p.oid) not ilike '%group_username%'
      and pg_catalog.pg_get_functiondef(p.oid) not ilike '%email%'
  )
  and exists (
    select 1
    from pg_policies pol
    where pol.schemaname = 'realtime'
      and pol.tablename = 'messages'
      and pol.policyname = 'realtime_messages_select_own_user_broadcast'
      and pol.cmd = 'SELECT'
      and pol.qual ilike '%realtime.topic()%'
      and pol.qual ilike '%auth.uid()%'
      and pol.qual ilike '%is_verified_profile_owner()%'
  )
  and not exists (
    select 1
    from pg_policies pol
    where pol.schemaname = 'realtime'
      and pol.tablename = 'messages'
      and pol.cmd = 'INSERT'
  ),
  '77: _group_ride_emit_location_update is private, revoked from clients, active-participant scoped, secret-free, and protected by own-user realtime.messages policy'
);

select * from finish();
rollback;
