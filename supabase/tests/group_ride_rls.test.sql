begin;

set local role postgres;
create extension if not exists pgtap with schema extensions;
set local search_path = extensions, public;

select plan(62);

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

-- 1-6: RLS enabled on all 6 Group Ride tables
select ok((select relrowsecurity from pg_class where oid = 'public.group_rides'::regclass), '1: RLS enabled on group_rides');
select ok((select relrowsecurity from pg_class where oid = 'public.group_ride_invitations'::regclass), '2: RLS enabled on group_ride_invitations');
select ok((select relrowsecurity from pg_class where oid = 'public.group_ride_participants'::regclass), '3: RLS enabled on group_ride_participants');
select ok((select relrowsecurity from pg_class where oid = 'public.group_ride_invitation_redemptions'::regclass), '4: RLS enabled on group_ride_invitation_redemptions');
select ok((select relrowsecurity from pg_class where oid = 'public.group_ride_events'::regclass), '5: RLS enabled on group_ride_events');
select ok((select relrowsecurity from pg_class where oid = 'public.group_ride_location_latest'::regclass), '6: RLS enabled on group_ride_location_latest');

-- 7-13: Anon access blocked on tables & RPCs
set local role anon;
select throws_ok($$select * from public.group_rides$$, '42501', null, '7: anon cannot read group_rides');
select throws_ok($$select * from public.group_ride_invitations$$, '42501', null, '8: anon cannot read group_ride_invitations');
select throws_ok($$select * from public.group_ride_participants$$, '42501', null, '9: anon cannot read group_ride_participants');
select throws_ok($$select * from public.group_ride_location_latest$$, '42501', null, '10: anon cannot read group_ride_location_latest');
select throws_ok($$select * from public.create_group_ride('Anon Ride', 'motorcycle', null, null)$$, '42501', null, '11: anon cannot create_group_ride');
select throws_ok($$select * from public.redeem_group_ride_invitation('GRP-AAAA-BBBB-CCCC')$$, '42501', null, '12: anon cannot redeem invitation');
select throws_ok($$select * from public.list_my_group_rides()$$, '42501', null, '13: anon cannot list_my_group_rides');

-- 14-17: Unverified & profile-less authenticated users rejected
set local role authenticated;
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000092';
select throws_ok($$select * from public.create_group_ride('Unverified Ride', 'car', null, null)$$, '42501', null, '14: unverified user cannot create_group_ride');
select throws_ok($$select * from public.list_my_group_rides()$$, '42501', null, '15: unverified user cannot list_my_group_rides');

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000091';
select throws_ok($$select * from public.create_group_ride('No Profile Ride', 'car', null, null)$$, '42501', null, '16: profile-less user cannot create_group_ride');
select throws_ok($$select * from public.redeem_group_ride_invitation('GRP-AAAA-BBBB-CCCC')$$, '42501', null, '17: profile-less user cannot redeem invitation');

-- 18-21: Direct authenticated client table reads/writes denied
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';
select throws_ok($$select * from public.group_ride_invitations$$, '42501', null, '18: authenticated user cannot select group_ride_invitations directly');
select throws_ok($$select * from public.group_ride_location_latest$$, '42501', null, '19: authenticated user cannot select group_ride_location_latest directly');
select throws_ok($$insert into public.group_rides (name, transport_category, owner_user_id, leader_user_id) values ('Bypass', 'car', '70000000-0000-4000-8000-000000000001', '70000000-0000-4000-8000-000000000001')$$, '42501', null, '20: authenticated user cannot insert group_rides directly');
select throws_ok($$insert into public.group_ride_participants (ride_id, user_id, role, transport_category) values ('99999999-9999-4999-8999-999999999999', '70000000-0000-4000-8000-000000000001', 'rider', 'car')$$, '42501', null, '21: authenticated user cannot insert group_ride_participants directly');

-- Temp holder for generated IDs and secrets
set local role postgres;
create temp table gr_test_ctx (
  ride_id uuid,
  inv_id uuid,
  invite_token text,
  invite_code text,
  revoked_inv_id uuid,
  revoked_token text,
  expired_inv_id uuid,
  expired_token text
);
grant select, insert, update on table gr_test_ctx to authenticated;
insert into gr_test_ctx (ride_id) values (null);

-- 22-26: Ride creation -> creator becomes leader, lobby state, 20 cap, invitation-only
set local role authenticated;
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';

update gr_test_ctx
set ride_id = (
  select ride_id from public.create_group_ride('Sunday Coastal Run', 'motorcycle', 'Half Moon Bay', 'Steady pace')
);

select is(
  (select status || ':' || joining_policy || ':' || max_participants::text from public.list_my_group_rides() where ride_id = (select ride_id from gr_test_ctx)),
  'lobby:invitation-only:20',
  '22: ride created in lobby status with invitation-only and cap 20'
);

select is(
  (select leader_user_id from public.list_my_group_rides() where ride_id = (select ride_id from gr_test_ctx)),
  '70000000-0000-4000-8000-000000000001'::uuid,
  '23: creator automatically becomes ride leader'
);

select is(
  (select pg_catalog.jsonb_array_length(participants) from public.list_my_group_rides() where ride_id = (select ride_id from gr_test_ctx)),
  1,
  '24: newly created lobby has exactly 1 active participant (leader)'
);

-- Create primary invitation and verify raw secrets are not stored in DB
with created_inv as (
  select * from public.create_group_ride_invitation((select ride_id from gr_test_ctx), 24, 20, 'Main Crew')
)
update gr_test_ctx
set
  inv_id = created_inv.invitation_id,
  invite_token = created_inv.invite_token,
  invite_code = created_inv.invite_code
from created_inv;

select ok(
  (select length(invite_token) > 32 and invite_code ~ '^GRP-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$' from gr_test_ctx),
  '25: invitation RPC issues high-entropy bearer token and formatted code'
);

set local role postgres;
select is(
  (
    select (token_hash <> ctx.invite_token and code_hash <> ctx.invite_code and length(token_hash) = 64 and length(code_hash) = 64)
    from public.group_ride_invitations inv, gr_test_ctx ctx
    where inv.id = ctx.inv_id
  ),
  true,
  '26: database stores SHA-256 hashes rather than plaintext invitation secrets'
);

-- 27-32: Non-leader blocked from leader actions, bare ride IDs rejected, invalid codes rejected
set local role authenticated;
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000090';

select throws_ok(
  $$select * from public.create_group_ride_invitation((select ride_id from gr_test_ctx), 24, 5, null)$$,
  '42501', null,
  '27: non-leader cannot create invitation'
);

select throws_ok(
  $$select * from public.list_group_ride_invitations((select ride_id from gr_test_ctx))$$,
  '42501', null,
  '28: non-leader cannot list invitations'
);

select throws_ok(
  $$select * from public.get_group_ride_details((select ride_id from gr_test_ctx))$$,
  '42501', null,
  '29: non-participant cannot inspect ride details'
);

select throws_ok(
  $$select * from public.redeem_group_ride_invitation((select ride_id::text from gr_test_ctx))$$,
  '42501', null,
  '30: bare ride UUID cannot be redeemed'
);

select throws_ok(
  $$select * from public.redeem_group_ride_invitation('123456')$$,
  '42501', null,
  '31: bare numeric ride ID cannot be redeemed'
);

select throws_ok(
  $$select * from public.redeem_group_ride_invitation('GRP-ZZZZ-ZZZZ-ZZZZ')$$,
  'P0002', null,
  '32: unknown invitation code is rejected'
);

-- 33-37: Valid token/code joins, duplicate membership rejection, expired & revoked invitations
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
select is(
  (select ride_id from public.redeem_group_ride_invitation((select invite_token from gr_test_ctx))),
  (select ride_id from gr_test_ctx),
  '33: Rider 2 joins using opaque invitation bearer token'
);

select throws_ok(
  $$select * from public.redeem_group_ride_invitation((select invite_token from gr_test_ctx))$$,
  '23505', null,
  '34: duplicate active membership join is rejected'
);

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000003';
select is(
  (select ride_id from public.redeem_group_ride_invitation((select lower(replace(invite_code, '-', '')) from gr_test_ctx))),
  (select ride_id from gr_test_ctx),
  '35: Rider 3 joins using case-insensitive hyphen-optional manual code'
);

-- Leader creates two more invites: one revoked, one backdated to expired
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';
with rev_inv as (
  select * from public.create_group_ride_invitation((select ride_id from gr_test_ctx), 24, 5, 'Revoked test')
)
update gr_test_ctx
set revoked_inv_id = rev_inv.invitation_id, revoked_token = rev_inv.invite_token
from rev_inv;

with exp_inv as (
  select * from public.create_group_ride_invitation((select ride_id from gr_test_ctx), 24, 5, 'Expired test')
)
update gr_test_ctx
set expired_inv_id = exp_inv.invitation_id, expired_token = exp_inv.invite_token
from exp_inv;

-- Non-leader cannot revoke
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select public.revoke_group_ride_invitation((select revoked_inv_id from gr_test_ctx))$$,
  '42501', null,
  '36: non-leader cannot revoke invitation'
);

-- Leader revokes and postgres expires the test invite
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';
select ok(
  public.revoke_group_ride_invitation((select revoked_inv_id from gr_test_ctx)),
  '37: leader revokes invitation'
);

set local role postgres;
update public.group_ride_invitations
set expires_at = pg_catalog.clock_timestamp() - interval '5 minutes'
where id = (select expired_inv_id from gr_test_ctx);

set local role authenticated;
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000004';
select throws_ok(
  $$select * from public.redeem_group_ride_invitation((select revoked_token from gr_test_ctx))$$,
  'P0001', null,
  '38: revoked invitation is rejected'
);
select throws_ok(
  $$select * from public.redeem_group_ride_invitation((select expired_token from gr_test_ctx))$$,
  'P0001', null,
  '39: expired invitation is rejected'
);

-- 40-46: Leader-only Sweep assignment, role transfer, and orphan-leader prevention
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select * from public.update_group_ride_roles((select ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000003', null, false)$$,
  '42501', null,
  '40: non-leader cannot assign sweep'
);
select throws_ok(
  $$select * from public.start_group_ride((select ride_id from gr_test_ctx))$$,
  '42501', null,
  '41: non-leader cannot start ride'
);

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000001';
select throws_ok(
  $$select * from public.update_group_ride_roles((select ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000090', null, false)$$,
  '23514', null,
  '42: non-participant cannot be assigned as sweep'
);

select is(
  (select sweep_user_id from public.update_group_ride_roles((select ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000002', null, false)),
  '70000000-0000-4000-8000-000000000002'::uuid,
  '43: leader assigns Rider 2 as sweep'
);

-- Leader cannot leave while other active participants remain
select throws_ok(
  $$select * from public.leave_group_ride((select ride_id from gr_test_ctx))$$,
  'P0001', null,
  '44: leader with other active riders must transfer leadership before leaving'
);

-- Transfer leadership to Rider 3, then Rider 1 leaves cleanly
select is(
  (select leader_user_id from public.update_group_ride_roles((select ride_id from gr_test_ctx), null, '70000000-0000-4000-8000-000000000003', false)),
  '70000000-0000-4000-8000-000000000003'::uuid,
  '45: leader transfers leadership to Rider 3'
);

select is(
  (select ride_status from public.leave_group_ride((select ride_id from gr_test_ctx))),
  'lobby',
  '46: former leader leaves without orphaning lobby'
);

-- Rider 1 rejoins via invitation so pool is ready for 20-cap saturation test
select is(
  (select ride_id from public.redeem_group_ride_invitation((select invite_token from gr_test_ctx))),
  (select ride_id from gr_test_ctx),
  '47: former participant who left can rejoin via valid invitation'
);

-- 48-50: Fill lobby to 20 participants and verify 21st rider is blocked
do $$
declare
  v_idx integer;
  v_uid text;
  v_token text;
begin
  select invite_token into v_token from gr_test_ctx;
  for v_idx in 4..20 loop
    v_uid := '70000000-0000-4000-8000-' || lpad(v_idx::text, 12, '0');
    perform set_config('request.jwt.claim.sub', v_uid, true);
    perform * from public.redeem_group_ride_invitation(v_token);
  end loop;
end;
$$;

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000003';
select is(
  (select pg_catalog.jsonb_array_length(participants) from public.get_group_ride_details((select ride_id from gr_test_ctx))),
  20,
  '48: ride holds exactly 20 active participants including leader'
);

update gr_test_ctx
set invite_token = (
  select invite_token from public.create_group_ride_invitation((select ride_id from gr_test_ctx), 24, 20, 'Cap Verification')
);

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000021';
select throws_ok(
  $$select * from public.redeem_group_ride_invitation((select invite_token from gr_test_ctx))$$,
  'P0001',
  'This Group Ride is full (maximum 20 participants including the leader).',
  '49: 21st participant join is strictly rejected by 20-rider cap'
);

-- 50-56: Lifecycle transitions (lobby -> active -> completed) & post-completion locks
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000003';
select is(
  (select status from public.start_group_ride((select ride_id from gr_test_ctx))),
  'active',
  '50: new leader starts ride (lobby -> active)'
);

select throws_ok(
  $$select * from public.start_group_ride((select ride_id from gr_test_ctx))$$,
  'P0001', null,
  '51: cannot start ride that is already active'
);

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select * from public.end_group_ride((select ride_id from gr_test_ctx))$$,
  '42501', null,
  '52: non-leader cannot end active ride'
);

set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000003';
select is(
  (select status from public.end_group_ride((select ride_id from gr_test_ctx))),
  'completed',
  '53: leader ends active ride (active -> completed)'
);

select throws_ok(
  $$select * from public.end_group_ride((select ride_id from gr_test_ctx))$$,
  'P0001', null,
  '54: cannot end ride twice'
);

select throws_ok(
  $$select * from public.create_group_ride_invitation((select ride_id from gr_test_ctx), 24, 5, null)$$,
  'P0001', null,
  '55: cannot create invitation after ride completed'
);

-- 56-59: Participants/events preserved, post-completion join rejected, mock coordinates blocked
set local role postgres;
select ok(
  (select count(*) = 20 from public.group_ride_participants where ride_id = (select ride_id from gr_test_ctx) and status = 'active'),
  '56: participant records preserved after ride completion'
);
select ok(
  (select count(*) >= 4 from public.group_ride_events where ride_id = (select ride_id from gr_test_ctx)),
  '57: structured ride events preserved after ride completion'
);
select throws_ok(
  $$insert into public.group_ride_location_latest (ride_id, user_id, latitude, longitude, is_mock, captured_at) values ((select ride_id from gr_test_ctx), '70000000-0000-4000-8000-000000000003', 37.77, -122.41, true, now())$$,
  '23514', null,
  '58: group_ride_location_latest rejects mock coordinates'
);

-- Verify list_group_ride_invitations masks code_hint and hides hashes
set local role authenticated;
set local request.jwt.claim.sub = '70000000-0000-4000-8000-000000000003';
select ok(
  (
    select count(*) >= 1 and bool_and(code_hint like 'GRP-••••-%')
    from public.list_group_ride_invitations((select ride_id from gr_test_ctx))
  ),
  '59: leader invitation metadata list masks secret codes safely'
);

-- 60-62: Sole leader leaving closes lobby ride cleanly; security hygiene verification
with solo_ride as (
  select ride_id from public.create_group_ride('Solo Test Ride', 'walking', null, null)
)
select is(
  (select ride_status from public.leave_group_ride((select ride_id from solo_ride))),
  'cancelled',
  '60: sole leader leaving lobby transitions ride cleanly to cancelled'
);

set local role postgres;
select is(
  (
    select count(*)::integer
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and (p.proname like '%group_ride%')
      and p.prosecdef = true
      and not ('search_path=' = any(coalesce(p.proconfig, array[]::text[])))
  ),
  0,
  '61: every Group Ride SECURITY DEFINER function pins empty search_path'
);

select is(
  (
    select count(*)::integer
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname like '%group_ride%'
      and pg_catalog.pg_get_functiondef(p.oid) ilike '%realtime.send%'
      and pg_catalog.pg_get_functiondef(p.oid) ilike '%invite_token%'
  ),
  0,
  '62: Group Ride realtime broadcast helper never serializes invite_token'
);

select * from finish();
rollback;
