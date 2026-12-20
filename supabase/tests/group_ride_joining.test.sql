begin;

set local role postgres;
create extension if not exists pgtap with schema extensions;
set local search_path = extensions, public;

create temporary table grj_tap_output (
  seq bigint generated always as identity primary key,
  result text not null
);
grant insert, select on pg_temp.grj_tap_output to public;

select plan(72);

-- Seed 22 verified users with profiles (71000000-...-0001..0022), plus unverified and profileless users.
do $$
declare
  v_idx integer;
  v_uid uuid;
begin
  for v_idx in 1..22 loop
    v_uid := ('71000000-0000-4000-8000-' || lpad(v_idx::text, 12, '0'))::uuid;
    insert into auth.users (
      id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at
    )
    values (
      v_uid, 'authenticated', 'authenticated',
      'grj-rider-' || v_idx || '@example.test', '', now(),
      '{}'::jsonb, '{}'::jsonb, now(), now()
    );

    insert into public.profiles (user_id, username, display_name)
    values (v_uid, 'grj_rider_' || v_idx, 'Join Rider ' || v_idx);
  end loop;

  -- Create accepted ChaTrack friendships between Leader (1) and Riders 2..20 (NOT 21 or 22)
  for v_idx in 2..20 loop
    v_uid := ('71000000-0000-4000-8000-' || lpad(v_idx::text, 12, '0'))::uuid;
    insert into public.friendships (user_low, user_high)
    values ('71000000-0000-4000-8000-000000000001'::uuid, v_uid);
  end loop;
end;
$$;

insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
)
values
  ('71000000-0000-4000-8000-000000000091', 'authenticated', 'authenticated', 'grj-noprofile@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('71000000-0000-4000-8000-000000000092', 'authenticated', 'authenticated', 'grj-unverified@example.test', '', null, '{}'::jsonb, '{}'::jsonb, now(), now());

insert into public.profiles (user_id, username, display_name)
values ('71000000-0000-4000-8000-000000000092', 'grj_unverified', 'Unverified Rider');

-- 1-7: RLS & table privilege lockdown on joining tables (and zero QR secret table)
insert into pg_temp.grj_tap_output(result) select ok((select to_regclass('public.group_ride_qr_secrets') is null), '1: group_ride_qr_secrets table does not exist');
insert into pg_temp.grj_tap_output(result) select ok((select relrowsecurity from pg_class where oid = 'public.group_ride_join_attempt_logs'::regclass), '2: RLS enabled on group_ride_join_attempt_logs');
insert into pg_temp.grj_tap_output(result) select ok((select relrowsecurity from pg_class where oid = 'public.group_ride_join_requests'::regclass), '3: RLS enabled on group_ride_join_requests');
insert into pg_temp.grj_tap_output(result) select ok((select relrowsecurity from pg_class where oid = 'public.group_ride_friend_invitations'::regclass), '4: RLS enabled on group_ride_friend_invitations');

set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
insert into pg_temp.grj_tap_output(result) select throws_ok($$select * from public.group_ride_join_attempt_logs$$, '42501', null, '5: authenticated cannot query group_ride_join_attempt_logs');
insert into pg_temp.grj_tap_output(result) select throws_ok($$select * from public.group_ride_join_requests$$, '42501', null, '6: authenticated cannot select group_ride_join_requests directly');
insert into pg_temp.grj_tap_output(result) select throws_ok($$select * from public.group_ride_friend_invitations$$, '42501', null, '7: authenticated cannot select group_ride_friend_invitations directly');

-- Temp context table
set local role postgres;
create temp table grj_ctx (
  ride_id uuid,
  req_stranger uuid,
  req_cred uuid,
  inv_2 uuid,
  inv_3 uuid
);
grant select, insert, update on table grj_ctx to authenticated;
insert into grj_ctx (ride_id) values (null);

-- 8-14: Password hashing safeguards (normal, >72 UTF-8 bytes, suffix distinction, wrong/null/bounds, bcrypt salt uniqueness)
insert into pg_temp.grj_tap_output(result) select is(
  public._group_ride_verify_password('NormalPass!23', public._group_ride_hash_password('NormalPass!23')),
  true,
  '8: normal password hashes and verifies cleanly'
);

insert into pg_temp.grj_tap_output(result) select is(
  public._group_ride_verify_password(repeat('A', 72) || '_suffix_one!', public._group_ride_hash_password(repeat('A', 72) || '_suffix_one!')),
  true,
  '9: ASCII password longer than 72 bytes hashes and verifies cleanly'
);

insert into pg_temp.grj_tap_output(result) select is(
  public._group_ride_verify_password(repeat(chr(128690), 25) || '_tail', public._group_ride_hash_password(repeat(chr(128690), 25) || '_tail')),
  true,
  '10: multi-byte UTF-8 password longer than 72 bytes (within 128 chars) verifies cleanly'
);

insert into pg_temp.grj_tap_output(result) select is(
  public._group_ride_verify_password(repeat('A', 72) || '_suffix_two!', public._group_ride_hash_password(repeat('A', 72) || '_suffix_one!')),
  false,
  '11: two passwords sharing first 72 bytes but differing afterward are NOT equivalent'
);

insert into pg_temp.grj_tap_output(result) select is(
  public._group_ride_verify_password('WrongPass!99', public._group_ride_hash_password('NormalPass!23')),
  false,
  '12: wrong password is rejected by verifier'
);

insert into pg_temp.grj_tap_output(result) select is(
  (
    select
      public._group_ride_verify_password(null, h) = false
      and public._group_ride_verify_password('', h) = false
      and public._group_ride_verify_password('12345', h) = false
      and public._group_ride_verify_password(repeat('x', 129), h) = false
    from (select public._group_ride_hash_password('NormalPass!23') as h) t
  ),
  true,
  '13: null, empty, too-short, and too-long passwords fail verification'
);

insert into pg_temp.grj_tap_output(result) select is(
  (
    select h1 like '$2%' and h2 like '$2%' and h1 <> h2 and position('SamePass!23' in h1) = 0
    from (
      select
        public._group_ride_hash_password('SamePass!23') as h1,
        public._group_ride_hash_password('SamePass!23') as h2
    ) t
  ),
  true,
  '14: stored hashes are unique salted bcrypt $2* digests without plaintext'
);

insert into pg_temp.grj_tap_output(result) select throws_ok(
  $$select public._group_ride_hash_password(repeat('z', 129))$$,
  '23514', null,
  '15: password longer than 128 characters is rejected during hashing'
);

-- 16-21: Group Username & Password creation, normalization, bcrypt hashing, and active uniqueness
set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';

insert into pg_temp.grj_tap_output(result) select is(public.check_group_username_availability('Coast_Run_01'), true, '16: unused group_username is available');

insert into pg_temp.grj_tap_output(result) select throws_ok(
  $$select * from public.create_group_ride('Bad Pass Run', 'motorcycle', null, null, 'bad_pw_run', '123', true, true)$$,
  '23514', null,
  '17: password shorter than 6 characters is rejected'
);

update grj_ctx
set ride_id = (
  select ride_id
  from public.create_group_ride(
    'Coastal Credentials Run',
    'motorcycle',
    'Point Reyes',
    'Leader approved ride',
    'Coast_Run_01',
    'RidePass!234',
    true,
    true
  )
);

insert into pg_temp.grj_tap_output(result) select is(
  (select group_username || ':' || has_password::text || ':' || allow_credential_joining::text || ':' || allow_friend_invitations::text from public.get_group_ride_details((select ride_id from grj_ctx))),
  'coast_run_01:true:true:true',
  '18: create_group_ride normalizes group_username and sets credential & friend flags'
);

insert into pg_temp.grj_tap_output(result) select is(public.check_group_username_availability('COAST_RUN_01'), false, '19: active group_username is unavailable');

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000021';
insert into pg_temp.grj_tap_output(result) select throws_ok(
  $$select * from public.create_group_ride('Duplicate Username Run', 'car', null, null, 'COAST_RUN_01', 'AnotherPass!1', true, true)$$,
  '23505', null,
  '20: duplicate active group_username is strictly rejected'
);

set local role postgres;
insert into pg_temp.grj_tap_output(result) select ok(
  (select group_password_hash is not null and group_password_hash <> 'RidePass!234' and group_password_hash like '$2%' from public.group_rides where id = (select ride_id from grj_ctx)),
  '21: group password is stored only as a bcrypt hash'
);

-- 22-27: Safe Credential Preview, Non-Auto-Join, Explicit Request, Non-Leader Rejection & Leader Reject
set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000021';
insert into pg_temp.grj_tap_output(result) select is(
  (select ride_id::text || ':' || group_username || ':' || participant_count::text from public.preview_group_ride_by_credentials('coast_run_01', 'RidePass!234')),
  (select ride_id::text || ':coast_run_01:1' from grj_ctx),
  '22: verifying credentials shows safe preview metadata before joining'
);

insert into pg_temp.grj_tap_output(result) select is(
  public._group_ride_rls_is_active_participant((select ride_id from grj_ctx)),
  false,
  '23: credential preview alone does NOT auto-join user into group_ride_participants'
);

update grj_ctx
set req_stranger = (
  select request_id
  from public.request_join_group_ride((select ride_id from grj_ctx), 'credentials', 'RidePass!234')
);

insert into pg_temp.grj_tap_output(result) select is(
  (select status || ':' || join_method from public.list_my_group_ride_requests() where request_id = (select req_stranger from grj_ctx)),
  'pending:credentials',
  '24: request_join_group_ride creates pending credentials request for leader approval'
);

insert into pg_temp.grj_tap_output(result) select throws_ok(
  $$select * from public.respond_group_ride_join_request((select req_stranger from grj_ctx), 'approve')$$,
  '42501', null,
  '25: non-leader requester cannot approve join request'
);

insert into pg_temp.grj_tap_output(result) select throws_ok(
  $$select * from public.request_join_group_ride((select ride_id from grj_ctx), 'qr', 'grq_disallowed')$$,
  '23514', null,
  '26: legacy qr join method is strictly rejected'
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
insert into pg_temp.grj_tap_output(result) select is(
  (select status from public.respond_group_ride_join_request((select req_stranger from grj_ctx), 'reject')),
  'rejected',
  '27: leader rejects pending credential join request cleanly'
);

-- 28-46: Credential Rate Limit Persistence, Caller Isolation, 1-Min Total Cap, Request Parity & Approval
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000022';
insert into pg_temp.grj_tap_output(result) select is(
  (select name from public.preview_group_ride_by_credentials('coast_run_01', 'RidePass!234')),
  'Coastal Credentials Run',
  '28: valid group_username and group_password return safe ride preview'
);

set local role postgres;
insert into pg_temp.grj_tap_output(result) select is(
  (
    select count(*)::integer
    from public.group_ride_join_attempt_logs
    where caller_user_id = '71000000-0000-4000-8000-000000000022'
      and attempt_kind = 'credentials_preview'
      and succeeded = true
  ),
  1,
  '29: successful credential preview attempt is recorded'
);

set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000022';
insert into pg_temp.grj_tap_output(result) select is(
  (select count(*)::integer from public.preview_group_ride_by_credentials('coast_run_01', 'WrongPass!99')),
  0,
  '30: incorrect group password returns empty preview without revealing group info'
);

set local role postgres;
insert into pg_temp.grj_tap_output(result) select is(
  (
    select count(*)::integer
    from public.group_ride_join_attempt_logs
    where caller_user_id = '71000000-0000-4000-8000-000000000022'
      and attempt_kind = 'credentials_preview'
      and succeeded = false
  ),
  1,
  '31: failed credential preview attempt is durably persisted without transaction rollback'
);

-- Rate limiting check on Rider 20 after 6 failed password previews
set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000020';
do $$
declare
  v_attempt integer;
begin
  for v_attempt in 1..6 loop
    perform * from public.preview_group_ride_by_credentials('coast_run_01', 'WrongGuess');
  end loop;
end;
$$;

set local role postgres;
insert into pg_temp.grj_tap_output(result) select is(
  (
    select count(*)::integer
    from public.group_ride_join_attempt_logs
    where caller_user_id = '71000000-0000-4000-8000-000000000020'
      and attempt_kind = 'credentials_preview'
      and succeeded = false
  ),
  6,
  '32: six failed credential preview attempts are persisted for caller'
);

set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000020';
insert into pg_temp.grj_tap_output(result) select throws_ok(
  $$select * from public.preview_group_ride_by_credentials('coast_run_01', 'RidePass!234')$$,
  'P0429', null,
  '33: seventh attempt after six failed credential previews triggers P0429'
);

-- Rate limit isolation by caller: Rider 22 is unaffected by Rider 20 lockout
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000022';
insert into pg_temp.grj_tap_output(result) select is(
  (select name from public.preview_group_ride_by_credentials('coast_run_01', 'RidePass!234')),
  'Coastal Credentials Run',
  '34: rate limits are isolated per caller so other users can still preview'
);

-- 1-minute total-attempt limit (20 attempts) on Rider 19 with successful previews
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000019';
do $$
declare
  v_attempt integer;
begin
  for v_attempt in 1..20 loop
    perform * from public.preview_group_ride_by_credentials('coast_run_01', 'RidePass!234');
  end loop;
end;
$$;

set local role postgres;
insert into pg_temp.grj_tap_output(result) select is(
  (
    select
      count(*) filter (where succeeded = true)::integer || ':' ||
      count(*) filter (where succeeded = false)::integer
    from public.group_ride_join_attempt_logs
    where caller_user_id = '71000000-0000-4000-8000-000000000019'
  ),
  '20:0',
  '35: twenty successful credential attempts are recorded without false failures'
);

set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000019';
insert into pg_temp.grj_tap_output(result) select throws_ok(
  $$select * from public.preview_group_ride_by_credentials('coast_run_01', 'RidePass!234')$$,
  'P0429', null,
  '36: twenty-first credential attempt within one minute triggers P0429'
);

-- Equivalent rate-limit and empty-result protection on request_join_group_ride (Rider 18)
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000018';
insert into pg_temp.grj_tap_output(result) select is(
  (
    (select count(*)::integer from public.request_join_group_ride((select ride_id from grj_ctx), 'credentials', 'WrongJoinPass')) || ':' ||
    (select count(*)::integer from public.list_my_group_ride_requests())
  ),
  '0:0',
  '37: request_join_group_ride with invalid credentials returns empty result and creates no join request'
);

insert into pg_temp.grj_tap_output(result) select is(
  (select count(*)::integer from public.request_join_group_ride('00000000-0000-4000-8000-000000000999'::uuid, 'credentials', 'WrongJoinPass')),
  0,
  '38: request_join_group_ride for unknown ride returns empty result cleanly'
);

do $$
declare
  v_attempt integer;
  v_ride_id uuid;
begin
  select ride_id into v_ride_id from grj_ctx;
  for v_attempt in 1..4 loop
    perform * from public.request_join_group_ride(v_ride_id, 'credentials', 'WrongJoinPass');
  end loop;
end;
$$;

set local role postgres;
insert into pg_temp.grj_tap_output(result) select is(
  (
    select count(*)::integer
    from public.group_ride_join_attempt_logs
    where caller_user_id = '71000000-0000-4000-8000-000000000018'
      and attempt_kind = 'credentials_request'
      and succeeded = false
  ),
  6,
  '39: six failed request_join_group_ride attempts are persisted for caller'
);

set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000018';
insert into pg_temp.grj_tap_output(result) select throws_ok(
  $$select * from public.request_join_group_ride((select ride_id from grj_ctx), 'credentials', 'RidePass!234')$$,
  'P0429', null,
  '40: seventh request_join_group_ride attempt after six failures triggers P0429'
);

-- Rider 22 submits pending request with original password, then leader rotates password
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000022';
update grj_ctx
set req_cred = (
  select request_id
  from public.request_join_group_ride((select ride_id from grj_ctx), 'credentials', 'RidePass!234')
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
insert into pg_temp.grj_tap_output(result) select is(
  (
    select
      group_username || ':' ||
      has_password::text || ':' ||
      invalidated_request_count::text || ':' ||
      (password_updated_at is not null)::text || ':' ||
      (event_id is not null)::text
    from public.update_group_ride_credentials((select ride_id from grj_ctx), 'RotatedPass!567')
  ),
  'coast_run_01:true:1:true:true',
  '41: changing group password returns updated metadata and invalidates stale pending credential join requests without ambiguity'
);

set local role postgres;
insert into pg_temp.grj_tap_output(result) select is(
  (
    select
      status || ':' ||
      reviewed_by::text || ':' ||
      (reviewed_at is not null)::text
    from public.group_ride_join_requests
    where id = (select req_cred from grj_ctx)
  ),
  'invalidated:71000000-0000-4000-8000-000000000001:true',
  '42: previously pending credential join request row is persisted as invalidated with reviewer metadata'
);

set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000022';
insert into pg_temp.grj_tap_output(result) select is(
  (select count(*)::integer from public.preview_group_ride_by_credentials('coast_run_01', 'RidePass!234')),
  0,
  '43: old password returns empty preview after credential update'
);

-- Rider 22 submits new request with rotated password, leader lists and approves
update grj_ctx
set req_cred = (
  select request_id
  from public.request_join_group_ride((select ride_id from grj_ctx), 'credentials', 'RotatedPass!567')
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
insert into pg_temp.grj_tap_output(result) select is(
  (select count(*)::integer from public.list_group_ride_join_requests((select ride_id from grj_ctx))),
  1,
  '44: leader sees pending join request in queue'
);

insert into pg_temp.grj_tap_output(result) select is(
  (select status from public.respond_group_ride_join_request((select req_cred from grj_ctx), 'approve')),
  'approved',
  '45: leader approves credential join request'
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000022';
insert into pg_temp.grj_tap_output(result) select is(
  public._group_ride_rls_is_active_participant((select ride_id from grj_ctx)),
  true,
  '46: approved requester becomes an active participant'
);

-- 47-54: Leader Friend Invitations & Explicit Friend Consent
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
insert into pg_temp.grj_tap_output(result) select throws_ok(
  $$select * from public.invite_friends_to_group_ride((select ride_id from grj_ctx), array['71000000-0000-4000-8000-000000000021'::uuid])$$,
  '42501', null,
  '47: leader cannot invite non-friend user via friend invitations'
);

insert into pg_temp.grj_tap_output(result) select is(
  (
    select count(*)::integer
    from public.invite_friends_to_group_ride(
      (select ride_id from grj_ctx),
      array['71000000-0000-4000-8000-000000000002'::uuid, '71000000-0000-4000-8000-000000000003'::uuid]
    )
  ),
  2,
  '48: leader invites two accepted ChaTrack friends cleanly'
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000002';
insert into pg_temp.grj_tap_output(result) select is(
  public._group_ride_rls_is_active_participant((select ride_id from grj_ctx)),
  false,
  '49: invited friend is NOT auto-added before explicit consent'
);
update grj_ctx
set inv_2 = (select invitation_id from public.list_my_group_ride_invitations() where ride_id = (select ride_id from grj_ctx) limit 1);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000003';
update grj_ctx
set inv_3 = (select invitation_id from public.list_my_group_ride_invitations() where ride_id = (select ride_id from grj_ctx) limit 1);

insert into pg_temp.grj_tap_output(result) select throws_ok(
  $$select * from public.respond_group_ride_friend_invitation((select inv_2 from grj_ctx), 'accept')$$,
  '42501', null,
  '50: another user cannot accept someone else''s friend invitation'
);

insert into pg_temp.grj_tap_output(result) select is(
  (select status from public.respond_group_ride_friend_invitation((select inv_3 from grj_ctx), 'decline')),
  'declined',
  '51: invited friend can decline Group Ride invitation'
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000002';
insert into pg_temp.grj_tap_output(result) select is(
  (select status from public.respond_group_ride_friend_invitation((select inv_2 from grj_ctx), 'accept')),
  'accepted',
  '52: invited friend explicitly accepts invitation and joins ride'
);
insert into pg_temp.grj_tap_output(result) select is(
  public._group_ride_rls_is_active_participant((select ride_id from grj_ctx)),
  true,
  '53: accepting friend invitation activates participation'
);

-- Non-leader cannot invite friends
insert into pg_temp.grj_tap_output(result) select throws_ok(
  $$select * from public.invite_friends_to_group_ride((select ride_id from grj_ctx), array['71000000-0000-4000-8000-000000000004'::uuid])$$,
  '42501', null,
  '54: non-leader rider cannot send Group Ride friend invitations'
);

-- 55-60: Joining settings while active, Start ride, remove Rider 2, confirm location privacy revoked
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
insert into pg_temp.grj_tap_output(result) select is(
  (select allow_credential_joining from public.update_group_ride_joining_settings((select ride_id from grj_ctx), true, true)),
  true,
  '55: authenticated leader updates joining settings while ride is active'
);

insert into pg_temp.grj_tap_output(result) select is(
  (select status from public.start_group_ride((select ride_id from grj_ctx))),
  'active',
  '56: leader starts group ride cleanly'
);

set local role postgres;
insert into public.group_ride_location_latest (ride_id, user_id, latitude, longitude, is_mock, captured_at)
values
  ((select ride_id from grj_ctx), '71000000-0000-4000-8000-000000000001', 37.90, -122.60, false, now()),
  ((select ride_id from grj_ctx), '71000000-0000-4000-8000-000000000002', 37.91, -122.61, false, now());

set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
insert into pg_temp.grj_tap_output(result) select is(
  (select removed_user_id from public.remove_group_ride_participant((select ride_id from grj_ctx), '71000000-0000-4000-8000-000000000002')),
  '71000000-0000-4000-8000-000000000002'::uuid,
  '57: leader removes participant cleanly'
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000002';
insert into pg_temp.grj_tap_output(result) select is(
  public._group_ride_rls_can_read_locations((select ride_id from grj_ctx)),
  false,
  '58: removed participant loses live location access immediately'
);
insert into pg_temp.grj_tap_output(result) select throws_ok(
  $$select * from public.request_join_group_ride((select ride_id from grj_ctx), 'credentials', 'RotatedPass!567')$$,
  '42501', null,
  '59: removed participant cannot rejoin via credentials'
);

set local role postgres;
insert into pg_temp.grj_tap_output(result) select is(
  (select count(*)::integer from public.group_ride_location_latest where ride_id = (select ride_id from grj_ctx) and user_id = '71000000-0000-4000-8000-000000000002'),
  0,
  '60: removed participant location row is deleted'
);

-- 61-62: 20-Participant Cap Enforcement on Friend Invite & Request Approval
-- Currently active: Leader (1) + Rider 22 = 2 active participants. Seed Riders 4..21 => total 20 active.
do $$
declare
  v_idx integer;
  v_uid uuid;
  v_ride_id uuid;
begin
  select ride_id into v_ride_id from grj_ctx;
  for v_idx in 4..21 loop
    v_uid := ('71000000-0000-4000-8000-' || lpad(v_idx::text, 12, '0'))::uuid;
    insert into public.group_ride_participants (ride_id, user_id, role, transport_category, status, readiness)
    values (v_ride_id, v_uid, 'rider', 'motorcycle', 'active', 'ready');
  end loop;
end;
$$;

set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000003';
insert into pg_temp.grj_tap_output(result) select throws_ok(
  $$select * from public.request_join_group_ride((select ride_id from grj_ctx), 'credentials', 'RotatedPass!567')$$,
  'P0001', null,
  '61: join request rejected when ride already reached 20 active participants'
);

-- Verify 20-cap when friend invite was pending BEFORE saturation and friend accepts AFTER saturation
set local role postgres;
update public.group_ride_participants
set
  status = 'left',
  left_at = now(),
  updated_at = now()
where ride_id = (select ride_id from grj_ctx)
  and user_id = '71000000-0000-4000-8000-000000000021';

set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
update grj_ctx
set inv_3 = (
  select invitation_id
  from public.invite_friends_to_group_ride((select ride_id from grj_ctx), array['71000000-0000-4000-8000-000000000003'::uuid])
  limit 1
);

set local role postgres;
update public.group_ride_participants
set
  status = 'active',
  left_at = null,
  updated_at = now()
where ride_id = (select ride_id from grj_ctx)
  and user_id = '71000000-0000-4000-8000-000000000021';

set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000003';
insert into pg_temp.grj_tap_output(result) select throws_ok(
  $$select * from public.respond_group_ride_friend_invitation((select inv_3 from grj_ctx), 'accept')$$,
  'P0001', null,
  '62: accepting friend invite fails once ride reaches 20 active participants'
);

-- 63-68: End Ride Releases group_username While Preserving Historical Record & Rejecting Settings Edits
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
insert into pg_temp.grj_tap_output(result) select is(
  (select status from public.end_group_ride((select ride_id from grj_ctx))),
  'completed',
  '63: leader ends ride cleanly'
);

insert into pg_temp.grj_tap_output(result) select is(
  public.check_group_username_availability('coast_run_01'),
  true,
  '64: ending ride automatically frees group_username for reuse'
);

insert into pg_temp.grj_tap_output(result) select throws_ok(
  $$select * from public.update_group_ride_joining_settings((select ride_id from grj_ctx), true, true)$$,
  'P0001', null,
  '65: joining settings cannot be changed after ride ends'
);

set local role postgres;
insert into pg_temp.grj_tap_output(result) select is(
  (select group_username from public.group_rides where id = (select ride_id from grj_ctx)),
  'coast_run_01',
  '66: historical group_rides record retains original group_username after release'
);

set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000021';
insert into pg_temp.grj_tap_output(result) select is(
  (select group_username from public.create_group_ride('Reused Username Ride', 'bicycle', null, null, 'coast_run_01', 'NewRidePass!1', true, true)),
  'coast_run_01',
  '67: new ride successfully reclaims released group_username'
);

insert into pg_temp.grj_tap_output(result) select is(
  (select name from public.preview_group_ride_by_credentials('coast_run_01', 'NewRidePass!1')),
  'Reused Username Ride',
  '68: reclaimed username authenticates strictly against the new ride credentials'
);

-- 69-71: Function & Schema Security Hygiene Invariants
set local role postgres;
insert into pg_temp.grj_tap_output(result) select is(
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
  '69: every Group Ride SECURITY DEFINER function pins search_path=""'
);

insert into pg_temp.grj_tap_output(result) select is(
  (
    select count(*)::integer
    from information_schema.columns c
    where c.table_schema = 'public'
      and c.table_name like 'group_ride%'
      and c.column_name ilike '%qr%'
  ) + (
    select count(*)::integer
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname ilike '%group_ride%qr%'
  ),
  0,
  '70: zero QR columns or RPCs remain in Group Ride schema'
);

insert into pg_temp.grj_tap_output(result) select is(
  (
    select count(*)::integer
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname like '%group_ride%'
      and pg_catalog.pg_get_functiondef(p.oid) ilike '%realtime.send%'
      and (
        pg_catalog.pg_get_functiondef(p.oid) ilike '%invite_token%'
        or pg_catalog.pg_get_functiondef(p.oid) ilike '%password%'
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
  '71: Group Ride realtime broadcasts never leak tokens or passwords, and non-location helpers never emit coordinates'
);

insert into pg_temp.grj_tap_output(result) select ok(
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
  ),
  '72: _group_ride_emit_location_update is private, revoked from clients, active-participant scoped, and secret-free'
);

select * from finish();

-- Return every assertion result in one SQL Editor result grid for diagnosis.
select string_agg(result, E'\n' order by seq) as all_72_assertion_results
from pg_temp.grj_tap_output;

rollback;
