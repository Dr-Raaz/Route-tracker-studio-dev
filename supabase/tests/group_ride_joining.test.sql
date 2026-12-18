begin;

set local role postgres;
create extension if not exists pgtap with schema extensions;
set local search_path = extensions, public;

select plan(54);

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

-- 1-8: RLS & table privilege lockdown on all new joining/secret tables
select ok((select relrowsecurity from pg_class where oid = 'public.group_ride_qr_secrets'::regclass), '1: RLS enabled on group_ride_qr_secrets');
select ok((select relrowsecurity from pg_class where oid = 'public.group_ride_join_attempt_logs'::regclass), '2: RLS enabled on group_ride_join_attempt_logs');
select ok((select relrowsecurity from pg_class where oid = 'public.group_ride_join_requests'::regclass), '3: RLS enabled on group_ride_join_requests');
select ok((select relrowsecurity from pg_class where oid = 'public.group_ride_friend_invitations'::regclass), '4: RLS enabled on group_ride_friend_invitations');

set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
select throws_ok($$select * from public.group_ride_qr_secrets$$, '42501', null, '5: authenticated cannot query group_ride_qr_secrets');
select throws_ok($$select * from public.group_ride_join_attempt_logs$$, '42501', null, '6: authenticated cannot query group_ride_join_attempt_logs');
select throws_ok($$select * from public.group_ride_join_requests$$, '42501', null, '7: authenticated cannot select group_ride_join_requests directly');
select throws_ok($$select * from public.group_ride_friend_invitations$$, '42501', null, '8: authenticated cannot select group_ride_friend_invitations directly');

-- Temp context table
set local role postgres;
create temp table grj_ctx (
  ride_id uuid,
  qr_v1 text,
  qr_v2 text,
  req_stranger uuid,
  req_cred uuid,
  inv_2 uuid,
  inv_3 uuid
);
grant select, insert, update on table grj_ctx to authenticated;
insert into grj_ctx (ride_id) values (null);

-- 9-14: Group Username & Password creation, normalization, bcrypt hashing, and active uniqueness
set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';

select is(public.check_group_username_availability('Coast_Run_01'), true, '9: unused group_username is available');

select throws_ok(
  $$select * from public.create_group_ride('Bad Pass Run', 'motorcycle', null, null, 'bad_pw_run', '123', true, true, true)$$,
  '23514', null,
  '10: password shorter than 6 characters is rejected'
);

update grj_ctx
set ride_id = (
  select ride_id
  from public.create_group_ride(
    'Coastal QR & Cred Run',
    'motorcycle',
    'Point Reyes',
    'Leader approved ride',
    'Coast_Run_01',
    'RidePass!234',
    true,
    true,
    true
  )
);

select is(
  (select group_username || ':' || has_password::text || ':' || qr_active::text || ':' || qr_token_version::text from public.get_group_ride_details((select ride_id from grj_ctx))),
  'coast_run_01:true:true:1',
  '11: create_group_ride normalizes group_username, sets password flag, and mints QR v1'
);

select is(public.check_group_username_availability('COAST_RUN_01'), false, '12: active group_username is unavailable');

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000021';
select throws_ok(
  $$select * from public.create_group_ride('Duplicate Username Run', 'car', null, null, 'COAST_RUN_01', 'AnotherPass!1', true, true, true)$$,
  '23505', null,
  '13: duplicate active group_username is strictly rejected'
);

set local role postgres;
select ok(
  (select group_password_hash is not null and group_password_hash <> 'RidePass!234' and group_password_hash like '$2%' from public.group_rides where id = (select ride_id from grj_ctx)),
  '14: group password is stored only as a bcrypt hash'
);

-- 15-21: QR Token Non-Disclosure, Safe Preview, Join Request, and QR Regeneration/Revocation
set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000021';
select throws_ok(
  $$select * from public.get_group_ride_qr_token((select ride_id from grj_ctx))$$,
  '42501', null,
  '15: non-leader cannot read active QR token'
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
update grj_ctx
set qr_v1 = (select qr_token from public.get_group_ride_qr_token((select ride_id from grj_ctx)));

select ok((select qr_v1 like 'grq_%' from grj_ctx), '16: active leader retrieves minted grq_ token');

-- Stranger previews ride via QR without auto-joining
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000021';
select is(
  (select ride_id::text || ':' || group_username || ':' || participant_count::text from public.preview_group_ride_by_qr((select qr_v1 from grj_ctx))),
  (select ride_id::text || ':coast_run_01:1' from grj_ctx),
  '17: scanning QR shows safe preview metadata before joining'
);

select is(
  public._group_ride_rls_is_active_participant((select ride_id from grj_ctx)),
  false,
  '18: QR preview alone does NOT auto-join user into group_ride_participants'
);

-- Stranger submits explicit join request via QR
update grj_ctx
set req_stranger = (
  select request_id
  from public.request_join_group_ride((select ride_id from grj_ctx), 'qr', (select qr_v1 from grj_ctx))
);

select is(
  (select status || ':' || join_method from public.list_my_group_ride_requests() where request_id = (select req_stranger from grj_ctx)),
  'pending:qr',
  '19: request_join_group_ride creates pending QR request for leader approval'
);

-- Stranger cannot self-approve or approve their own request
select throws_ok(
  $$select * from public.respond_group_ride_join_request((select req_stranger from grj_ctx), 'approve')$$,
  '42501', null,
  '20: non-leader requester cannot approve join request'
);

-- Leader regenerates QR -> v2; stale QR v1 rejected & old pending QR request invalidated
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
update grj_ctx
set qr_v2 = (select qr_token from public.regenerate_group_ride_qr_token((select ride_id from grj_ctx)));

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000021';
select throws_ok(
  $$select * from public.preview_group_ride_by_qr((select qr_v1 from grj_ctx))$$,
  'P0002', null,
  '21: old QR token fails immediately after leader regenerates QR'
);

select is(
  (select status from public.list_my_group_ride_requests() where request_id = (select req_stranger from grj_ctx)),
  'invalidated',
  '22: regenerating QR invalidates stale pending QR join requests'
);

-- Stranger requests with qr_v2 and leader explicitly rejects it
update grj_ctx
set req_stranger = (
  select request_id
  from public.request_join_group_ride((select ride_id from grj_ctx), 'qr', (select qr_v2 from grj_ctx))
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
select is(
  (select status from public.respond_group_ride_join_request((select req_stranger from grj_ctx), 'reject')),
  'rejected',
  '23: leader rejects pending QR request cleanly'
);

-- 24-30: Credential Preview, Rate Limit, Password Rotation & Approval
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000022';
select is(
  (select name from public.preview_group_ride_by_credentials('coast_run_01', 'RidePass!234')),
  'Coastal QR & Cred Run',
  '24: valid group_username and group_password return safe ride preview'
);

select throws_ok(
  $$select * from public.preview_group_ride_by_credentials('coast_run_01', 'WrongPass!99')$$,
  '42501', null,
  '25: incorrect group password fails cleanly'
);

-- Rate limiting check on Rider 20 after 6 failed password previews
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000020';
do $$
declare
  v_attempt integer;
begin
  for v_attempt in 1..6 loop
    begin
      perform * from public.preview_group_ride_by_credentials('coast_run_01', 'WrongGuess');
    exception when sqlstate '42501' then
      null;
    end;
  end loop;
end;
$$;
select throws_ok(
  $$select * from public.preview_group_ride_by_credentials('coast_run_01', 'RidePass!234')$$,
  'P0429', null,
  '26: excessive failed credential attempts trigger rate limit protection (P0429)'
);

-- Rider 22 submits pending request with original password, then leader rotates password
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000022';
update grj_ctx
set req_cred = (
  select request_id
  from public.request_join_group_ride((select ride_id from grj_ctx), 'credentials', 'RidePass!234')
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
select is(
  (select invalidated_request_count from public.update_group_ride_credentials((select ride_id from grj_ctx), 'RotatedPass!567')),
  1,
  '27: changing group password invalidates stale pending credential join requests'
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000022';
select throws_ok(
  $$select * from public.preview_group_ride_by_credentials('coast_run_01', 'RidePass!234')$$,
  '42501', null,
  '28: old password fails after credential update'
);

-- Rider 22 submits new request with rotated password, leader lists and approves
update grj_ctx
set req_cred = (
  select request_id
  from public.request_join_group_ride((select ride_id from grj_ctx), 'credentials', 'RotatedPass!567')
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
select is(
  (select count(*)::integer from public.list_group_ride_join_requests((select ride_id from grj_ctx))),
  1,
  '29: leader sees pending join request in queue'
);

select is(
  (select status from public.respond_group_ride_join_request((select req_cred from grj_ctx), 'approve')),
  'approved',
  '30: leader approves credential join request'
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000022';
select is(
  public._group_ride_rls_is_active_participant((select ride_id from grj_ctx)),
  true,
  '31: approved requester becomes an active participant'
);

-- 32-38: Leader Friend Invitations & Explicit Friend Consent
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
select throws_ok(
  $$select * from public.invite_friends_to_group_ride((select ride_id from grj_ctx), array['71000000-0000-4000-8000-000000000021'::uuid])$$,
  '42501', null,
  '32: leader cannot invite non-friend user via friend invitations'
);

select is(
  (
    select count(*)::integer
    from public.invite_friends_to_group_ride(
      (select ride_id from grj_ctx),
      array['71000000-0000-4000-8000-000000000002'::uuid, '71000000-0000-4000-8000-000000000003'::uuid]
    )
  ),
  2,
  '33: leader invites two accepted ChaTrack friends cleanly'
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000002';
select is(
  public._group_ride_rls_is_active_participant((select ride_id from grj_ctx)),
  false,
  '34: invited friend is NOT auto-added before explicit consent'
);
update grj_ctx
set inv_2 = (select invitation_id from public.list_my_group_ride_invitations() where ride_id = (select ride_id from grj_ctx) limit 1);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000003';
update grj_ctx
set inv_3 = (select invitation_id from public.list_my_group_ride_invitations() where ride_id = (select ride_id from grj_ctx) limit 1);

select throws_ok(
  $$select * from public.respond_group_ride_friend_invitation((select inv_2 from grj_ctx), 'accept')$$,
  '42501', null,
  '35: another user cannot accept someone else''s friend invitation'
);

select is(
  (select status from public.respond_group_ride_friend_invitation((select inv_3 from grj_ctx), 'decline')),
  'declined',
  '36: invited friend can decline Group Ride invitation'
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000002';
select is(
  (select status from public.respond_group_ride_friend_invitation((select inv_2 from grj_ctx), 'accept')),
  'accepted',
  '37: invited friend explicitly accepts invitation and joins ride'
);
select is(
  public._group_ride_rls_is_active_participant((select ride_id from grj_ctx)),
  true,
  '38: accepting friend invitation activates participation'
);

-- Non-leader cannot invite friends
select throws_ok(
  $$select * from public.invite_friends_to_group_ride((select ride_id from grj_ctx), array['71000000-0000-4000-8000-000000000004'::uuid])$$,
  '42501', null,
  '39: non-leader rider cannot send Group Ride friend invitations'
);

-- 40-43: Leader QR Revocation & Participant Removal
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
select is(
  (select qr_active from public.revoke_group_ride_qr_token((select ride_id from grj_ctx))),
  false,
  '40: leader revokes QR token cleanly'
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000021';
select throws_ok(
  $$select * from public.preview_group_ride_by_qr((select qr_v2 from grj_ctx))$$,
  'P0002', null,
  '41: revoked QR token fails preview lookup'
);

-- Start ride -> publish sample -> remove Rider 2 -> confirm location privacy revoked immediately
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
perform * from public.start_group_ride((select ride_id from grj_ctx));

set local role postgres;
insert into public.group_ride_location_latest (ride_id, user_id, latitude, longitude, is_mock, captured_at)
values
  ((select ride_id from grj_ctx), '71000000-0000-4000-8000-000000000001', 37.90, -122.60, false, now()),
  ((select ride_id from grj_ctx), '71000000-0000-4000-8000-000000000002', 37.91, -122.61, false, now());

set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
select is(
  (select removed_user_id from public.remove_group_ride_participant((select ride_id from grj_ctx), '71000000-0000-4000-8000-000000000002')),
  '71000000-0000-4000-8000-000000000002'::uuid,
  '42: leader removes participant cleanly'
);

set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000002';
select is(
  public._group_ride_rls_can_read_locations((select ride_id from grj_ctx)),
  false,
  '43: removed participant loses live location access immediately'
);
select throws_ok(
  $$select * from public.request_join_group_ride((select ride_id from grj_ctx), 'credentials', 'RotatedPass!567')$$,
  '42501', null,
  '44: removed participant cannot rejoin via credentials'
);

set local role postgres;
select is(
  (select count(*)::integer from public.group_ride_location_latest where ride_id = (select ride_id from grj_ctx) and user_id = '71000000-0000-4000-8000-000000000002'),
  0,
  '45: removed participant location row is deleted'
);

-- 46-48: 20-Participant Cap Enforcement on Friend Invite & Request Approval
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
select throws_ok(
  $$select * from public.request_join_group_ride((select ride_id from grj_ctx), 'credentials', 'RotatedPass!567')$$,
  'P0001', null,
  '46: join request rejected when ride already reached 20 active participants'
);

-- Also verify 20-cap when friend invite was pending BEFORE saturation and friend accepts AFTER saturation
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
do $$
begin
  -- Remove Rider 21 temporarily so total becomes 19, invite Friend 3, then re-fill to 20
  null;
end $$;
set local role postgres;
update public.group_ride_participants
set status = 'left'
where ride_id = (select ride_id from grj_ctx)
  and user_id = '71000000-0000-4000-8000-000000000021';

set local role authenticated;
update grj_ctx
set inv_3 = (
  select invitation_id
  from public.invite_friends_to_group_ride((select ride_id from grj_ctx), array['71000000-0000-4000-8000-000000000003'::uuid])
  limit 1
);

set local role postgres;
insert into public.group_ride_participants (ride_id, user_id, role, transport_category, status, readiness)
values ((select ride_id from grj_ctx), '71000000-0000-4000-8000-000000000092', 'rider', 'motorcycle', 'active', 'ready')
on conflict do nothing;

-- Actually replace Slot 20 with Rider 19 already there; insert distinct profile for user 21 again with new row or re-activate 21:
update public.group_ride_participants
set status = 'active'
where ride_id = (select ride_id from grj_ctx)
  and user_id = '71000000-0000-4000-8000-000000000021';

-- Remove 0092 if inserted so exact 20 active remain
delete from public.group_ride_participants
where ride_id = (select ride_id from grj_ctx)
  and user_id = '71000000-0000-4000-8000-000000000092';

set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000003';
select throws_ok(
  $$select * from public.respond_group_ride_friend_invitation((select inv_3 from grj_ctx), 'accept')$$,
  'P0001', null,
  '47: accepting friend invite fails once ride reaches 20 active participants'
);

-- 48-51: End Ride Releases group_username While Preserving Historical Record
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000001';
select is(
  (select status from public.end_group_ride((select ride_id from grj_ctx))),
  'completed',
  '48: leader ends ride cleanly'
);

select is(
  public.check_group_username_availability('coast_run_01'),
  true,
  '49: ending ride automatically frees group_username for reuse'
);

set local role postgres;
select is(
  (select group_username from public.group_rides where id = (select ride_id from grj_ctx)),
  'coast_run_01',
  '50: historical group_rides record retains original group_username after release'
);
select is(
  (select count(*)::integer from public.group_ride_qr_secrets where ride_id = (select ride_id from grj_ctx)),
  0,
  '51: QR secret row is deleted when ride ends'
);

set local role authenticated;
set local request.jwt.claim.sub = '71000000-0000-4000-8000-000000000021';
select is(
  (select group_username from public.create_group_ride('Reused Username Ride', 'bicycle', null, null, 'coast_run_01', 'NewRidePass!1', true, true, true)),
  'coast_run_01',
  '52: new ride successfully reclaims released group_username'
);

-- 53-54: Function security hygiene invariants across all Group Ride functions
set local role postgres;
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
  '53: every Group Ride SECURITY DEFINER function pins search_path=""'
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
        or pg_catalog.pg_get_functiondef(p.oid) ilike '%qr_token%'
        or pg_catalog.pg_get_functiondef(p.oid) ilike '%password%'
        or pg_catalog.pg_get_functiondef(p.oid) ilike '%latitude%'
        or pg_catalog.pg_get_functiondef(p.oid) ilike '%longitude%'
      )
  ),
  0,
  '54: Group Ride realtime broadcast never leaks tokens, passwords, or coordinates'
);

select * from finish();
rollback;
