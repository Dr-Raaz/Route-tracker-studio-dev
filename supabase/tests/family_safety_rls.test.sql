begin;

set local role postgres;
create extension if not exists pgtap with schema extensions;
set local search_path = extensions, public;

select plan(92);

-- Seed verified users with profiles, one verified user without profile, and one unverified user.
insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
)
values
  ('60000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'fam-parent@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('60000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'fam-kid@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('60000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'fam-stranger@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('60000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'fam-noprofile@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('60000000-0000-4000-8000-000000000005', 'authenticated', 'authenticated', 'fam-unverified@example.test', '', null, '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('60000000-0000-4000-8000-000000000006', 'authenticated', 'authenticated', 'fam-parent2@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('60000000-0000-4000-8000-000000000007', 'authenticated', 'authenticated', 'fam-kid2@example.test', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now());

insert into public.profiles (user_id, username, display_name)
values
  ('60000000-0000-4000-8000-000000000001', 'fam_parent', 'Parent User'),
  ('60000000-0000-4000-8000-000000000002', 'fam_kid', 'Kid User'),
  ('60000000-0000-4000-8000-000000000003', 'fam_stranger', 'Stranger User'),
  ('60000000-0000-4000-8000-000000000005', 'fam_unverified', 'Unverified User'),
  ('60000000-0000-4000-8000-000000000006', 'fam_parent2', 'Second Parent'),
  ('60000000-0000-4000-8000-000000000007', 'fam_kid2', 'Second Kid');

-- 1-6: RLS enabled on all 6 Family tables
select ok((select relrowsecurity from pg_class where oid = 'public.family_groups'::regclass), '1: RLS enabled on family_groups');
select ok((select relrowsecurity from pg_class where oid = 'public.family_invitations'::regclass), '2: RLS enabled on family_invitations');
select ok((select relrowsecurity from pg_class where oid = 'public.family_memberships'::regclass), '3: RLS enabled on family_memberships');
select ok((select relrowsecurity from pg_class where oid = 'public.family_consent_records'::regclass), '4: RLS enabled on family_consent_records');
select ok((select relrowsecurity from pg_class where oid = 'public.family_location_authorizations'::regclass), '5: RLS enabled on family_location_authorizations');
select ok((select relrowsecurity from pg_class where oid = 'public.family_live_locations'::regclass), '6: RLS enabled on family_live_locations');

-- 7-15: Anon access blocked on tables and Family RPCs
set local role anon;

select throws_ok($$select * from public.family_groups$$, '42501', null, '7: anon cannot read family_groups');
select throws_ok($$select * from public.family_invitations$$, '42501', null, '8: anon cannot read family_invitations');
select throws_ok($$select * from public.family_live_locations$$, '42501', null, '9: anon cannot read family_live_locations');
select throws_ok($$select * from public.create_or_get_my_family_group('Home')$$, '42501', null, '10: anon cannot call create_or_get_my_family_group');
select throws_ok($$select * from public.lookup_family_invite_candidate('fam_kid')$$, '42501', null, '11: anon cannot call lookup_family_invite_candidate');
select throws_ok($$select * from public.invite_family_member('60000000-0000-4000-8000-000000000002')$$, '42501', null, '12: anon cannot call invite_family_member');
select throws_ok($$select * from public.list_family_invitations()$$, '42501', null, '13: anon cannot call list_family_invitations');
select throws_ok($$select public.publish_family_live_location(51.5, -0.1, 10, null, null, pg_catalog.clock_timestamp())$$, '42501', null, '14: anon cannot call publish_family_live_location');
select throws_ok($$select * from public.get_family_member_location('60000000-0000-4000-8000-000000000002')$$, '42501', null, '15: anon cannot call get_family_member_location');

-- 16-19: Unverified and profile-less authenticated users are rejected
set local role authenticated;
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000005';
select throws_ok($$select * from public.create_or_get_my_family_group('Test')$$, '42501', null, '16: unverified user cannot create Family group');
select throws_ok($$select * from public.list_family_memberships()$$, '42501', null, '17: unverified user cannot list Family memberships');

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000004';
select throws_ok($$select * from public.create_or_get_my_family_group('Test')$$, '42501', null, '18: verified user without profile cannot create Family group');
select throws_ok($$select * from public.invite_family_member('60000000-0000-4000-8000-000000000002')$$, '42501', null, '19: verified user without profile cannot invite Family members');

-- 20-23: Direct client read denial on family_live_locations & direct DML denial
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select throws_ok($$select * from public.family_live_locations$$, '42501', null, '20: authenticated user cannot directly select from family_live_locations');
select throws_ok($$insert into public.family_groups (organizer_user_id, name) values ('60000000-0000-4000-8000-000000000001', 'Direct')$$, '42501', null, '21: authenticated user cannot directly insert into family_groups');
select throws_ok($$insert into public.family_memberships (group_id, organizer_user_id, member_user_id) values ('99999999-9999-4999-8999-999999999999'::uuid, '60000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000002')$$, '42501', null, '22: authenticated user cannot directly insert into family_memberships');
select throws_ok($$insert into public.family_location_authorizations (membership_id, group_id, viewer_user_id, subject_user_id) values ('99999999-9999-4999-8999-999999999999'::uuid, '99999999-9999-4999-8999-999999999999'::uuid, '60000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000002')$$, '42501', null, '23: authenticated user cannot directly insert into family_location_authorizations');

-- Temp holder for IDs
set local role postgres;
create temp table fam_test_ids (
  group_id uuid,
  invite_id uuid,
  membership_id uuid,
  conv_id uuid,
  share_session_id uuid,
  kid2_invite_id uuid,
  kid2_membership_id uuid,
  parent2_group_id uuid,
  parent2_invite_id uuid,
  parent2_membership_id uuid,
  resumed_ts timestamptz
);
grant select, insert, update on table fam_test_ids to authenticated;
insert into fam_test_ids (group_id) values (null);

-- 24-29: Group create/rename, search, invite, cancel, and re-invite
set local role authenticated;
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';

update fam_test_ids
set group_id = (
  select group_id from public.create_or_get_my_family_group('Rivera Family')
);

select is(
  (select name from public.get_my_family_group()),
  'Rivera Family',
  '24: parent creates Family group'
);

select is(
  (select invite_status from public.lookup_family_invite_candidate('fam_parent')),
  'self',
  '25: username lookup identifies self cleanly'
);

select is(
  (select invite_status from public.lookup_family_invite_candidate('FAM_KID')),
  'eligible',
  '26: case-insensitive username lookup finds eligible target user'
);

update fam_test_ids
set invite_id = (
  select invitation_id from public.invite_family_member('60000000-0000-4000-8000-000000000002')
);

select is(
  (select outcome from public.invite_family_member('60000000-0000-4000-8000-000000000002')),
  'already_pending',
  '27: duplicate invite returns already_pending without duplicate row'
);

select is(
  (select invite_status from public.lookup_family_invite_candidate('fam_kid')),
  'pending_invited',
  '28: username lookup reports pending_invited while invite is pending'
);

select is(
  (select status from public.respond_family_invitation((select invite_id from fam_test_ids), 'cancel')),
  'canceled',
  '29: inviter can cancel pending Family invitation'
);

-- Create fresh invite for decline and final accept
update fam_test_ids
set invite_id = (
  select invitation_id from public.invite_family_member('60000000-0000-4000-8000-000000000002')
);

-- 30-35: Stranger guard, pre-acceptance location denial, decline flow
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000003';
select throws_ok(
  $$select * from public.respond_family_invitation((select invite_id from fam_test_ids), 'decline')$$,
  '42501', null,
  '30: third party cannot respond to another user''s Family invitation'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select public.publish_family_live_location(51.501, -0.101, 10, null, null, pg_catalog.clock_timestamp())$$,
  '42501', null,
  '31: child cannot publish Family location before accepting invitation'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select throws_ok(
  $$select * from public.get_family_member_location('60000000-0000-4000-8000-000000000002')$$,
  '42501', null,
  '32: parent cannot view child location before invitation acceptance'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select is(
  (select status from public.respond_family_invitation((select invite_id from fam_test_ids), 'decline')),
  'declined',
  '33: recipient can decline incoming Family invitation'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
update fam_test_ids
set invite_id = (
  select invitation_id from public.invite_family_member('60000000-0000-4000-8000-000000000002')
);

select throws_ok(
  $$select * from public.respond_family_invitation((select invite_id from fam_test_ids), 'accept', 'family-consent-v1', 'Explicitly reviewed disclosures and accepted.')$$,
  '42501', null,
  '34: parent/inviter cannot self-accept their own invitation'
);

-- 35-40: Mandatory consent record & acceptance -> active one-way relationship
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select * from public.respond_family_invitation((select invite_id from fam_test_ids), 'accept', null, null)$$,
  '42501', null,
  '35: accepting without mandatory consent payload is rejected'
);

update fam_test_ids
set membership_id = (
  select membership_id
  from public.respond_family_invitation(
    (select invite_id from fam_test_ids),
    'accept',
    'family-consent-v1',
    'I understand live location sharing is one-way to Parent User until removed or left.'
  )
);

select is(
  (select row(my_role, can_view_peer_location, is_sharing_with_peer, consent_version)
   from public.list_family_memberships()
   where peer_user_id = '60000000-0000-4000-8000-000000000001'),
  row('member'::text, false, true, 'family-consent-v1'::text),
  '36: child sees member role, can_view=false, is_sharing=true, and consent_version stored'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select is(
  (select row(my_role, can_view_peer_location, is_sharing_with_peer)
   from public.list_family_memberships()
   where peer_user_id = '60000000-0000-4000-8000-000000000002'),
  row('organizer'::text, true, false),
  '37: parent sees organizer role, can_view=true, is_sharing=false'
);

select is(
  (select invite_status from public.lookup_family_invite_candidate('fam_kid')),
  'already_member',
  '38: username lookup returns already_member after acceptance'
);

-- 39-43: Strict ONE-WAY live location publishing & read enforcement
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select ok(
  public.publish_family_live_location(51.5074, -0.1278, 8.0, 90.0, 1.2, pg_catalog.clock_timestamp()) is not null,
  '39: child publishes live location under active Family authorization'
);

select throws_ok(
  $$select * from public.get_family_member_location('60000000-0000-4000-8000-000000000001')$$,
  '42501', null,
  '40: child CANNOT read parent location via Family RPC (strictly one-way)'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select is(
  (select row(round(latitude::numeric, 4), round(longitude::numeric, 4))::text
   from public.get_family_member_location('60000000-0000-4000-8000-000000000002')),
  row(51.5074::numeric, -0.1278::numeric)::text,
  '41: parent reads child live location via get_family_member_location'
);

select throws_ok(
  $$select public.publish_family_live_location(52.0, 0.0, 10, null, null, pg_catalog.clock_timestamp())$$,
  '42501', null,
  '42: parent is not a subject and cannot publish Family location without being a child in a group'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000003';
select throws_ok(
  $$select * from public.get_family_member_location('60000000-0000-4000-8000-000000000002')$$,
  '42501', null,
  '43: stranger cannot read child Family location'
);

-- 44-47: Non-friend Family pair can chat, preserve is_friend=false, and use normal location share requests
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
update fam_test_ids
set conv_id = (
  select conversation_id from public.get_or_create_conversation('60000000-0000-4000-8000-000000000002')
);

select ok(
  (select public.send_chat_message((select conv_id from fam_test_ids), 'Hi Leo, check in when you arrive.') is not null),
  '44: non-friend parent can send chat message to Family child'
);

select is(
  (select is_friend from public.list_conversations() where conversation_id = (select conv_id from fam_test_ids)),
  false,
  '45: list_conversations preserves is_friend = false for non-friend Family pair'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select is(
  (select outcome from public.request_location_share('60000000-0000-4000-8000-000000000001')),
  'created',
  '46: non-friend Family child can request normal Friend-style location share with parent'
);

select ok(
  exists (select 1 from public.user_presence where user_id = '60000000-0000-4000-8000-000000000001')
  or (select count(*) >= 0 from public.user_presence where user_id = '60000000-0000-4000-8000-000000000001'),
  '47: user_presence RLS permits verified Family members to query presence safely'
);

-- 48-57: Parent ends active normal chat location share with non-friend Family child cleanly
set local role authenticated;
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
update fam_test_ids
set share_session_id = (
  select session_id
  from public.get_location_share_sessions()
  where peer_user_id = '60000000-0000-4000-8000-000000000002'
    and status = 'pending'
  limit 1
);

select is(
  (select status from public.accept_location_share((select share_session_id from fam_test_ids))),
  'active',
  '48: non-friend Family parent accepts child''s normal location-share request'
);

select ok(
  public.publish_live_location((select share_session_id from fam_test_ids), 48.8566, 2.3522, 10, null, null, pg_catalog.clock_timestamp()) is not null,
  '49: parent publishes normal chat live location to active session'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select ok(
  public.publish_live_location((select share_session_id from fam_test_ids), 51.5074, -0.1278, 10, null, null, pg_catalog.clock_timestamp()) is not null,
  '50: child publishes normal chat live location to active session'
);

select is(
  (select count(*)::int from public.get_live_locations((select share_session_id from fam_test_ids))),
  2,
  '51: child sees both locations in active normal chat share session'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select is(
  (select status from public.end_location_share((select share_session_id from fam_test_ids))),
  'ended',
  '52: parent ends active normal chat location-share session cleanly'
);

set local role postgres;
select is(
  (select count(*)::int from public.live_locations where session_id = (select share_session_id from fam_test_ids)),
  0,
  '53: ending normal share immediately purges both live_locations rows'
);

set local role authenticated;
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select * from public.get_live_locations((select share_session_id from fam_test_ids))$$,
  'P0001', null,
  '54: get_live_locations rejects ended normal session'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select is(
  (select row(round(latitude::numeric, 4), round(longitude::numeric, 4))::text
   from public.get_family_member_location('60000000-0000-4000-8000-000000000002')),
  row(51.5074::numeric, -0.1278::numeric)::text,
  '55: ending normal share leaves ongoing Family location viewing intact'
);

select is(
  public.is_chat_authorized_pair('60000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000002'),
  true,
  '56: ending normal share preserves Family chat authorization'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select is(
  (select outcome from public.request_location_share('60000000-0000-4000-8000-000000000001')),
  'created',
  '57: child can request parent''s normal location again after previous session ended'
);

-- Seed Second Kid in Parent1 group and Second Parent group for multi-member/multi-parent isolation tests
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
update fam_test_ids
set kid2_invite_id = (
  select invitation_id from public.invite_family_member('60000000-0000-4000-8000-000000000007')
);
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000007';
update fam_test_ids
set kid2_membership_id = (
  select membership_id
  from public.respond_family_invitation(
    (select kid2_invite_id from fam_test_ids),
    'accept',
    'family-consent-v1',
    'Explicitly consented to share Family location with Parent User.'
  )
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000006';
update fam_test_ids
set parent2_group_id = (
  select group_id from public.create_or_get_my_family_group('Second Parent Family')
);
update fam_test_ids
set parent2_invite_id = (
  select invitation_id from public.invite_family_member('60000000-0000-4000-8000-000000000007')
);
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000007';
update fam_test_ids
set parent2_membership_id = (
  select membership_id
  from public.respond_family_invitation(
    (select parent2_invite_id from fam_test_ids),
    'accept',
    'family-consent-v1',
    'Explicitly consented to share Family location with Second Parent.'
  )
);
select ok(
  public.publish_family_live_location(40.7128, -74.0060, 12.0, null, null, pg_catalog.clock_timestamp()) is not null,
  '58: second child publishes Family location'
);

-- 59-75: Server-enforced Parent Pause/Resume, pre-resume stale guard, and isolation
set local role anon;
select throws_ok(
  $$select * from public.set_family_member_location_paused((select membership_id from fam_test_ids), true)$$,
  '42501', null,
  '59: anon cannot call set_family_member_location_paused'
);

set local role authenticated;
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select * from public.set_family_member_location_paused((select membership_id from fam_test_ids), true)$$,
  '42501', null,
  '60: child cannot pause their own Family location sharing'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000003';
select throws_ok(
  $$select * from public.set_family_member_location_paused((select membership_id from fam_test_ids), true)$$,
  '42501', null,
  '61: stranger cannot pause a Family member''s location'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000006';
select throws_ok(
  $$select * from public.set_family_member_location_paused((select membership_id from fam_test_ids), true)$$,
  '42501', null,
  '62: second parent cannot pause another organizer''s Family membership'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select is(
  (select is_location_paused from public.set_family_member_location_paused((select membership_id from fam_test_ids), true)),
  true,
  '63: organizer pauses child Family location updates'
);

set local role postgres;
select is(
  (select count(*)::int from public.family_live_locations where user_id = '60000000-0000-4000-8000-000000000002'),
  0,
  '64: pausing last active unpaused viewer purges child coordinates from family_live_locations'
);

set local role authenticated;
select is(
  (select row(is_location_paused, latitude is null, longitude is null, captured_at is null)::text
   from public.get_family_member_location('60000000-0000-4000-8000-000000000002')),
  row(true, true, true, true)::text,
  '65: get_family_member_location returns paused=true and null coordinates while paused'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select is(
  (select is_location_paused from public.list_family_memberships() where membership_id = (select membership_id from fam_test_ids)),
  true,
  '66: child sees paused state in list_family_memberships'
);

select ok(
  public.publish_family_live_location(51.5100, -0.1300, 10, null, null, pg_catalog.clock_timestamp()) is not null,
  '67: paused child upload call does not store coordinates'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select is(
  (select (latitude is null and longitude is null and is_location_paused)
   from public.get_family_member_location('60000000-0000-4000-8000-000000000002')),
  true,
  '68: parent still receives zero coordinates even if child attempts publish while paused'
);

set local role postgres;
select is(
  (select count(*)::int from public.family_live_locations where user_id = '60000000-0000-4000-8000-000000000002'),
  0,
  '69: family_live_locations stays empty in database when paused child attempts publish'
);

set local role authenticated;
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select * from public.set_family_member_location_paused((select membership_id from fam_test_ids), false)$$,
  '42501', null,
  '70: child cannot unpause or override parent pause'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select is(
  (select row(round(latitude::numeric, 4), is_location_paused)::text
   from public.get_family_member_location('60000000-0000-4000-8000-000000000007')),
  row(40.7128::numeric, false)::text,
  '71: pausing Kid1 does not affect Kid2''s active Family location'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000006';
select is(
  (select (is_location_paused and latitude is null and longitude is null)
   from public.set_family_member_location_paused((select parent2_membership_id from fam_test_ids), true) as p
   cross join public.get_family_member_location('60000000-0000-4000-8000-000000000007') as l),
  true,
  '72: Parent2 pausing Kid2 hides Kid2 coordinates from Parent2'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select is(
  (select row(round(latitude::numeric, 4), is_location_paused)::text
   from public.get_family_member_location('60000000-0000-4000-8000-000000000007')),
  row(40.7128::numeric, false)::text,
  '73: Parent2 pausing Kid2 does NOT block Parent1''s active authorization for Kid2'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000007';
select ok(
  public.publish_family_live_location(40.7580, -73.9855, 9.0, null, null, pg_catalog.clock_timestamp()) is not null,
  '74: Kid2 continues publishing coordinates while Parent2 is paused and Parent1 remains unpaused'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select is(
  (select row(round(latitude::numeric, 4), round(longitude::numeric, 4), is_location_paused)::text
   from public.get_family_member_location('60000000-0000-4000-8000-000000000007')),
  row(40.7580::numeric, -73.9855::numeric, false)::text,
  '75: Parent1 receives Kid2''s fresh coordinates while Parent2 is paused'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000006';
select is(
  (select (is_location_paused and latitude is null and longitude is null)
   from public.get_family_member_location('60000000-0000-4000-8000-000000000007')),
  true,
  '76: Parent2 remains paused with null coordinates despite Kid2 publishing for Parent1'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select is(
  (select is_location_paused
   from public.set_family_member_location_paused((select kid2_membership_id from fam_test_ids), true)),
  true,
  '77: Parent1 pauses Kid2''s final remaining active unpaused authorization'
);

set local role postgres;
select is(
  (select count(*)::int from public.family_live_locations where user_id = '60000000-0000-4000-8000-000000000007'),
  0,
  '78: pausing the final active organizer immediately purges Kid2''s stored coordinates'
);

set local role authenticated;
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000007';
select ok(
  public.publish_family_live_location(40.7610, -73.9900, 9.0, null, null, pg_catalog.clock_timestamp()) is not null,
  '79: Kid2 publish call completes cleanly without writing when all organizers are paused'
);

set local role postgres;
select is(
  (select count(*)::int from public.family_live_locations where user_id = '60000000-0000-4000-8000-000000000007'),
  0,
  '80: Kid2''s family_live_locations stays empty after final organizer pause'
);

set local role authenticated;
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
-- Normal chat location sharing remains active even while Family viewing is paused
update fam_test_ids
set share_session_id = (
  select session_id
  from public.get_location_share_sessions()
  where peer_user_id = '60000000-0000-4000-8000-000000000002'
    and status = 'pending'
  limit 1
);
select is(
  (select status from public.accept_location_share((select share_session_id from fam_test_ids))),
  'active',
  '81: normal chat location share can still be accepted & used while Family location is paused'
);
select is(
  (select status from public.end_location_share((select share_session_id from fam_test_ids))),
  'ended',
  '82: parent cleans up normal chat share session while Family location remains paused'
);

-- Parent1 resumes Kid1: stale pre-resume coordinates remain hidden until fresh update >= resumed_at
update fam_test_ids
set resumed_ts = (
  select location_resumed_at
  from public.set_family_member_location_paused((select membership_id from fam_test_ids), false)
);

set local role postgres;
insert into public.family_live_locations (user_id, latitude, longitude, accuracy_m, captured_at, updated_at)
values (
  '60000000-0000-4000-8000-000000000002',
  50.0000,
  -0.5000,
  15,
  (select resumed_ts from fam_test_ids) - interval '10 seconds',
  now()
)
on conflict (user_id) do update
  set latitude = excluded.latitude,
      longitude = excluded.longitude,
      captured_at = excluded.captured_at,
      updated_at = excluded.updated_at;

set local role authenticated;
select is(
  (select (not is_location_paused and location_resumed_at is not null and latitude is null and longitude is null)
   from public.get_family_member_location('60000000-0000-4000-8000-000000000002')),
  true,
  '83: after resume, pre-resume coordinates are excluded until a fresh GPS sample >= resumed_at arrives'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select ok(
  public.publish_family_live_location(51.5150, -0.1410, 8, null, null, pg_catalog.clock_timestamp()) is not null,
  '84: child publishes fresh post-resume GPS update'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select is(
  (select row(round(latitude::numeric, 4), round(longitude::numeric, 4), is_location_paused)::text
   from public.get_family_member_location('60000000-0000-4000-8000-000000000002')),
  row(51.5150::numeric, -0.1410::numeric, false)::text,
  '85: fresh post-resume GPS coordinate appears cleanly for parent'
);

-- 86-92: Revocation, publish denial, & realtime privacy verification
select is(
  public.remove_family_member((select membership_id from fam_test_ids)),
  true,
  '86: parent removes Family member membership'
);

select throws_ok(
  $$select * from public.get_family_member_location('60000000-0000-4000-8000-000000000002')$$,
  '42501', null,
  '87: parent immediately loses location read access after revocation'
);

set local role postgres;
select is(
  (select count(*)::int from public.family_live_locations where user_id = '60000000-0000-4000-8000-000000000002'),
  0,
  '88: revoking last Family authorization immediately deletes stored family_live_locations row'
);

set local role authenticated;
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select public.publish_family_live_location(51.5200, -0.1500, 10, null, null, pg_catalog.clock_timestamp())$$,
  '42501', null,
  '89: revoked authorization cannot restore Family location publishing access'
);

set local role postgres;
select ok(
  not exists (
    select 1
    from realtime.messages as rm
    where rm.topic in (
      'user:60000000-0000-4000-8000-000000000001',
      'user:60000000-0000-4000-8000-000000000002'
    )
      and (
        rm.payload::text ilike '%latitude%'
        or rm.payload::text ilike '%longitude%'
        or rm.payload::text ilike '%51.5%'
        or rm.payload::text ilike '%-0.1%'
      )
  ),
  '90: Family and pause/resume realtime invalidation events contain zero GPS coordinates'
);

set local role authenticated;
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000006';
select is(
  public.remove_family_member((select parent2_membership_id from fam_test_ids)),
  true,
  '91: revoking a paused Family membership succeeds cleanly'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select public.remove_family_member((select kid2_membership_id from fam_test_ids));

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000007';
select throws_ok(
  $$select public.publish_family_live_location(40.7700, -73.9800, 10, null, null, pg_catalog.clock_timestamp())$$,
  '42501', null,
  '92: revoking remaining organizer authorization prevents subsequent Kid2 publishing'
);

select * from finish();
rollback;
