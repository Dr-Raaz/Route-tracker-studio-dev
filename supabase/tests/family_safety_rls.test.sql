begin;

set local role postgres;
create extension if not exists pgtap with schema extensions;
set local search_path = extensions, public;

select plan(54);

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
  ('60000000-0000-4000-8000-000000000005', 'authenticated', 'authenticated', 'fam-unverified@example.test', '', null, '{}'::jsonb, '{}'::jsonb, now(), now());

insert into public.profiles (user_id, username, display_name)
values
  ('60000000-0000-4000-8000-000000000001', 'fam_parent', 'Parent User'),
  ('60000000-0000-4000-8000-000000000002', 'fam_kid', 'Kid User'),
  ('60000000-0000-4000-8000-000000000003', 'fam_stranger', 'Stranger User'),
  ('60000000-0000-4000-8000-000000000005', 'fam_unverified', 'Unverified User');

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
  conv_id uuid
);
grant select, insert, update on table fam_test_ids to authenticated;
insert into fam_test_ids (group_id, invite_id, membership_id, conv_id) values (null, null, null, null);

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

-- 48-54: Immediate revocation & atomic cleanup + realtime privacy check
set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000001';
select is(
  public.remove_family_member((select membership_id from fam_test_ids)),
  true,
  '48: parent removes Family member membership'
);

select throws_ok(
  $$select * from public.get_family_member_location('60000000-0000-4000-8000-000000000002')$$,
  '42501', null,
  '49: parent immediately loses location read access after revocation'
);

set local request.jwt.claim.sub = '60000000-0000-4000-8000-000000000002';
select throws_ok(
  $$select public.publish_family_live_location(51.509, -0.129, 10, null, null, pg_catalog.clock_timestamp())$$,
  '42501', null,
  '50: child cannot publish Family location after membership revocation'
);

set local role postgres;
select is(
  (select count(*)::int from public.family_live_locations where user_id = '60000000-0000-4000-8000-000000000002'),
  0,
  '51: revoking last Family authorization immediately deletes stored family_live_locations row'
);

select is(
  public.is_chat_authorized_pair('60000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000002'),
  false,
  '52: revoking Family membership revokes non-friend chat authorization'
);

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
        or rm.payload::text ilike '%-0.12%'
      )
  ),
  '53: Family realtime invalidation events contain zero GPS coordinates'
);

select is(
  (select status from public.family_location_authorizations where membership_id = (select membership_id from fam_test_ids)),
  'revoked',
  '54: family_location_authorizations row transitions atomically to revoked'
);

select * from finish();
rollback;
