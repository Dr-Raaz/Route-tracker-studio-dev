begin;

set local role postgres;
create extension if not exists pgtap with schema extensions;
set local search_path = extensions, public;

select plan(27);

-- Seed 4 verified users with profiles (leader A, rider B, rider C, outsider)
-- and 1 unverified user.
do $$
declare
  v_idx integer;
  v_uid uuid;
begin
  for v_idx in 1..4 loop
    v_uid := ('80000000-0000-4000-8000-' || lpad(v_idx::text, 12, '0'))::uuid;
    insert into auth.users (
      id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at
    )
    values (
      v_uid, 'authenticated', 'authenticated',
      'gr-live-' || v_idx || '@example.test', '', now(),
      '{}'::jsonb, '{}'::jsonb, now(), now()
    );

    insert into public.profiles (user_id, username, display_name)
    values (v_uid, 'gr_live_' || v_idx, 'Live Rider ' || v_idx);
  end loop;
end;
$$;

-- Create Ride 1 (lobby initially) and Ride 2 (separate active ride for isolation tests).
insert into public.group_rides (
  id, name, transport_category, status, owner_user_id, leader_user_id,
  group_username, allow_credential_joining, max_participants, started_at
)
values
  (
    '90000000-0000-4000-8000-000000000001',
    'Coastal Convoy',
    'motorcycle',
    'lobby',
    '80000000-0000-4000-8000-000000000001',
    '80000000-0000-4000-8000-000000000001',
    'coastal_convoy_p4',
    true,
    20,
    null
  ),
  (
    '90000000-0000-4000-8000-000000000002',
    'Mountain Loop',
    'car',
    'active',
    '80000000-0000-4000-8000-000000000003',
    '80000000-0000-4000-8000-000000000003',
    'mountain_loop_p4',
    true,
    20,
    now()
  );

insert into public.group_ride_participants (ride_id, user_id, role, status, transport_category)
values
  ('90000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000001', 'leader', 'active', 'motorcycle'),
  ('90000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000002', 'rider', 'active', 'motorcycle'),
  ('90000000-0000-4000-8000-000000000002', '80000000-0000-4000-8000-000000000003', 'leader', 'active', 'car');

-- 1-2: Function privileges (anon cannot execute, direct table stays locked).
select ok(
  not has_function_privilege(
    'anon',
    'public.publish_group_ride_location(uuid,double precision,double precision,double precision,double precision,double precision,timestamptz)',
    'execute'
  ),
  '1: anon cannot execute publish_group_ride_location'
);
select ok(
  not has_table_privilege('authenticated', 'public.group_ride_location_latest', 'insert'),
  '2: authenticated cannot insert directly into group_ride_location_latest'
);

-- Act as Leader A
select set_config('request.jwt.claims', '{"sub":"80000000-0000-4000-8000-000000000001","role":"authenticated","email_verified":true}', true);
set local role authenticated;

-- 3-4: Lobby ride blocks both publish and read.
select throws_ok(
  $$select public.publish_group_ride_location(
      '90000000-0000-4000-8000-000000000001',
      37.7749, -122.4194, 8.5, 90, 12.0, now()
    )$$,
  'P0001',
  null,
  '3: publishing to a lobby ride is rejected'
);
select throws_ok(
  $$select * from public.get_group_ride_locations('90000000-0000-4000-8000-000000000001')$$,
  'P0001',
  null,
  '4: reading locations from a lobby ride is rejected'
);

-- Activate Ride 1 as postgres.
reset role;
update public.group_rides
set status = 'active', started_at = now()
where id = '90000000-0000-4000-8000-000000000001';

-- Back to Leader A
select set_config('request.jwt.claims', '{"sub":"80000000-0000-4000-8000-000000000001","role":"authenticated","email_verified":true}', true);
set local role authenticated;

-- 5-9: Coordinate/timestamp validation guards
select throws_ok(
  $$select public.publish_group_ride_location('90000000-0000-4000-8000-000000000001', 'NaN'::float8, -122.4, 5, 0, 0, now())$$,
  '23514',
  null,
  '5: NaN latitude is rejected'
);
select throws_ok(
  $$select public.publish_group_ride_location('90000000-0000-4000-8000-000000000001', 91.0, -122.4, 5, 0, 0, now())$$,
  '23514',
  null,
  '6: out-of-range latitude is rejected'
);
select throws_ok(
  $$select public.publish_group_ride_location('90000000-0000-4000-8000-000000000001', 37.7, -122.4, 5001, 0, 0, now())$$,
  '23514',
  null,
  '7: excessive accuracy (>5000m) is rejected'
);
select throws_ok(
  $$select public.publish_group_ride_location('90000000-0000-4000-8000-000000000001', 37.7, -122.4, 5, 0, 0, now() + interval '45 seconds')$$,
  '22023',
  null,
  '8: future timestamp (>30s) is rejected'
);
select throws_ok(
  $$select public.publish_group_ride_location('90000000-0000-4000-8000-000000000001', 37.7, -122.4, 5, 0, 0, now() - interval '150 seconds')$$,
  '22023',
  null,
  '9: stale timestamp (>120s) is rejected'
);

-- 10: Valid publish succeeds for Leader A.
select isnt(
  public.publish_group_ride_location(
    '90000000-0000-4000-8000-000000000001',
    37.7750, -122.4190, 6.0, 120.0, 15.0, now() - interval '2 seconds'
  ),
  'ignored_stale',
  '10: valid location publish succeeds for active participant'
);

-- 11: Out-of-order older fix is ignored and does not overwrite newer fix.
select is(
  public.publish_group_ride_location(
    '90000000-0000-4000-8000-000000000001',
    37.0000, -122.0000, 10.0, 0.0, 1.0, now() - interval '20 seconds'
  ),
  'ignored_stale',
  '11: older out-of-order timestamp is ignored'
);

select is(
  (select latitude from public.get_group_ride_locations('90000000-0000-4000-8000-000000000001') where user_id = '80000000-0000-4000-8000-000000000001'),
  37.7750::double precision,
  '12: newer coordinate preserved after out-of-order publish attempt'
);

-- 13: Cross-ride isolation — Leader A cannot read or publish to Ride 2.
select throws_ok(
  $$select * from public.get_group_ride_locations('90000000-0000-4000-8000-000000000002')$$,
  '42501',
  null,
  '13: participant of Ride 1 cannot read Ride 2 locations'
);
select throws_ok(
  $$select public.publish_group_ride_location('90000000-0000-4000-8000-000000000002', 38.0, -121.0, 5, 0, 5, now())$$,
  '42501',
  null,
  '14: participant of Ride 1 cannot publish to Ride 2'
);

-- Switch to Rider B (active participant in Ride 1).
select set_config('request.jwt.claims', '{"sub":"80000000-0000-4000-8000-000000000002","role":"authenticated","email_verified":true}', true);

select isnt(
  public.publish_group_ride_location(
    '90000000-0000-4000-8000-000000000001',
    37.7760, -122.4180, 9.0, 125.0, 14.0, now()
  ),
  'ignored_stale',
  '15: Rider B publishes valid location'
);

select is(
  (select count(*)::integer from public.get_group_ride_locations('90000000-0000-4000-8000-000000000001')),
  2,
  '16: active member sees both Leader A and Rider B locations'
);

-- Switch to Outsider (not in Ride 1).
select set_config('request.jwt.claims', '{"sub":"80000000-0000-4000-8000-000000000004","role":"authenticated","email_verified":true}', true);

select throws_ok(
  $$select * from public.get_group_ride_locations('90000000-0000-4000-8000-000000000001')$$,
  '42501',
  null,
  '17: non-member cannot read Ride 1 locations'
);

-- Verify private realtime broadcast fan-out, payload hygiene, and helper revocation before Rider B leaves.
reset role;

select ok(
  exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = '_group_ride_emit_location_update'
      and not pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
      and not pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE')
      and not exists (
        select 1
        from pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))) as acl
        where acl.grantee = 0
          and acl.privilege_type = 'EXECUTE'
      )
  ),
  '21: _group_ride_emit_location_update is revoked from public, anon, and authenticated'
);

select is(
  (
    select
      count(*) filter (where rm.topic = 'user:80000000-0000-4000-8000-000000000001')::text || ':' ||
      count(*) filter (where rm.topic = 'user:80000000-0000-4000-8000-000000000002')::text
    from realtime.messages as rm
    where rm.event = 'group_ride_location_updated'
      and rm.extension = 'broadcast'
      and rm.private = true
      and rm.payload->>'ride_id' = '90000000-0000-4000-8000-000000000001'
  ),
  '2:2',
  '22: only accepted non-stale publishes emit private broadcasts to active participants (2 each)'
);

select is(
  (
    select count(*)::integer
    from realtime.messages as rm
    where rm.event = 'group_ride_location_updated'
      and rm.payload->>'ride_id' = '90000000-0000-4000-8000-000000000001'
      and rm.topic in (
        'user:80000000-0000-4000-8000-000000000003',
        'user:80000000-0000-4000-8000-000000000004'
      )
  ),
  0,
  '23: Ride 1 location broadcasts are never sent to other-ride members or outsiders'
);

select is(
  (
    select coalesce(
      pg_catalog.string_agg(distinct key_sig, ' | ' order by key_sig),
      '<no_rows>'
    )
    from (
      select
        case
          when rm.payload ? 'id'
           and coalesce(rm.payload->>'id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then 'non_uuid_id:'
          else ''
        end ||
        (
          select count(*)::text || ':' || pg_catalog.string_agg(k, ',' order by k)
          from pg_catalog.jsonb_object_keys(rm.payload) as k
        ) as key_sig
      from realtime.messages as rm
      where rm.event = 'group_ride_location_updated'
        and rm.extension = 'broadcast'
        and rm.private = true
        and rm.payload->>'ride_id' = '90000000-0000-4000-8000-000000000001'
    ) as t
  ),
  '11:accuracy_m,captured_at,heading,id,latitude,longitude,ride_id,server_now,speed,updated_at,user_id',
  '24: location broadcast payloads contain strictly the 10 expected GPS fields plus Realtime UUID id (no tokens, passwords, or profile PII)'
);

-- Trigger cleanup: Rider B leaves Ride 1 -> Rider B row purged automatically.
update public.group_ride_participants
set status = 'left', left_at = now()
where ride_id = '90000000-0000-4000-8000-000000000001'
  and user_id = '80000000-0000-4000-8000-000000000002';

select is(
  (select count(*)::integer from public.group_ride_location_latest where ride_id = '90000000-0000-4000-8000-000000000001' and user_id = '80000000-0000-4000-8000-000000000002'),
  0,
  '18: leaving participant location row is deleted by trigger'
);

-- Leader A publishes after Rider B leaves; Rider B must not receive the new broadcast.
select set_config('request.jwt.claims', '{"sub":"80000000-0000-4000-8000-000000000001","role":"authenticated","email_verified":true}', true);
set local role authenticated;
select isnt(
  public.publish_group_ride_location(
    '90000000-0000-4000-8000-000000000001',
    37.7770, -122.4170, 5.0, 130.0, 13.0, pg_catalog.clock_timestamp()
  ),
  'ignored_stale',
  '25: Leader A continues publishing after Rider B leaves'
);

reset role;
select is(
  (
    select
      count(*) filter (where rm.topic = 'user:80000000-0000-4000-8000-000000000001')::text || ':' ||
      count(*) filter (where rm.topic = 'user:80000000-0000-4000-8000-000000000002')::text
    from realtime.messages as rm
    where rm.event = 'group_ride_location_updated'
      and rm.extension = 'broadcast'
      and rm.private = true
      and rm.payload->>'ride_id' = '90000000-0000-4000-8000-000000000001'
  ),
  '3:2',
  '26: departed participant receives zero new location broadcasts after leaving'
);

-- Ending ride purges all remaining location rows.
update public.group_rides
set status = 'completed', ended_at = now()
where id = '90000000-0000-4000-8000-000000000001';

select is(
  (select count(*)::integer from public.group_ride_location_latest where ride_id = '90000000-0000-4000-8000-000000000001'),
  0,
  '19: ending ride deletes all cached location rows for that ride'
);

-- Rider A cannot read ended ride locations.
select set_config('request.jwt.claims', '{"sub":"80000000-0000-4000-8000-000000000001","role":"authenticated","email_verified":true}', true);
set local role authenticated;
select throws_ok(
  $$select * from public.get_group_ride_locations('90000000-0000-4000-8000-000000000001')$$,
  'P0001',
  null,
  '20: completed ride rejects location reads'
);

select throws_ok(
  $$insert into realtime.messages (topic, extension, event, payload, private) values ('user:80000000-0000-4000-8000-000000000002', 'broadcast', 'group_ride_location_updated', '{"ride_id":"90000000-0000-4000-8000-000000000001"}'::jsonb, true)$$,
  '42501',
  null,
  '27: authenticated client cannot forge group_ride_location_updated broadcasts directly'
);

select * from finish();
rollback;
