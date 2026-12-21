begin;

set local role postgres;
create extension if not exists pgtap with schema extensions;
set local search_path = extensions, public;

select plan(38);

-- Seed 5 verified users with profiles:
-- 1 = Leader A (Ride 1), 2 = Rider B (Ride 1), 3 = Sweep C (Ride 1),
-- 4 = Outsider / Leader of Ride 2, 5 = Departed Rider E (joins Ride 1 then leaves).
do $$
declare
  v_idx integer;
  v_uid uuid;
begin
  for v_idx in 1..5 loop
    v_uid := ('85000000-0000-4000-8000-' || lpad(v_idx::text, 12, '0'))::uuid;
    insert into auth.users (
      id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at
    )
    values (
      v_uid, 'authenticated', 'authenticated',
      'gr-alert-' || v_idx || '@example.test', '', now(),
      '{}'::jsonb, '{}'::jsonb, now(), now()
    );

    insert into public.profiles (user_id, username, display_name)
    values (v_uid, 'gr_alert_' || v_idx, 'Alert Rider ' || v_idx);
  end loop;
end;
$$;

-- Ride 1 starts as lobby; Ride 2 is a separate active ride for cross-ride isolation tests.
insert into public.group_rides (
  id, name, transport_category, status, owner_user_id, leader_user_id, sweep_user_id,
  group_username, allow_credential_joining, max_participants, started_at
)
values
  (
    '95000000-0000-4000-8000-000000000001',
    'Alert Convoy',
    'motorcycle',
    'lobby',
    '85000000-0000-4000-8000-000000000001',
    '85000000-0000-4000-8000-000000000001',
    '85000000-0000-4000-8000-000000000003',
    'alert_convoy_p5',
    true,
    20,
    null
  ),
  (
    '95000000-0000-4000-8000-000000000002',
    'Other Convoy',
    'car',
    'active',
    '85000000-0000-4000-8000-000000000004',
    '85000000-0000-4000-8000-000000000004',
    null,
    'other_convoy_p5',
    true,
    20,
    now()
  );

insert into public.group_ride_participants (ride_id, user_id, role, status, transport_category, left_at)
values
  ('95000000-0000-4000-8000-000000000001', '85000000-0000-4000-8000-000000000001', 'leader', 'active', 'motorcycle', null),
  ('95000000-0000-4000-8000-000000000001', '85000000-0000-4000-8000-000000000002', 'rider', 'active', 'motorcycle', null),
  ('95000000-0000-4000-8000-000000000001', '85000000-0000-4000-8000-000000000003', 'sweep', 'active', 'motorcycle', null),
  ('95000000-0000-4000-8000-000000000001', '85000000-0000-4000-8000-000000000005', 'rider', 'left', 'motorcycle', now()),
  ('95000000-0000-4000-8000-000000000002', '85000000-0000-4000-8000-000000000004', 'leader', 'active', 'car', null);

create temporary table gr_alert_ctx (
  fuel_id uuid,
  break_id uuid,
  help_id uuid,
  sos_id uuid
);
insert into gr_alert_ctx values (null, null, null, null);
grant select, update on gr_alert_ctx to authenticated;

-- 1-4: Privileges and RLS lock down direct table & anon RPC access.
select ok(
  not has_function_privilege(
    'anon',
    'public.send_group_ride_alert(uuid,text,uuid,double precision,double precision,double precision,timestamptz)',
    'execute'
  ),
  '1: anon cannot execute send_group_ride_alert'
);
select ok(
  not has_table_privilege('authenticated', 'public.group_ride_alerts', 'select'),
  '2: authenticated cannot select directly from group_ride_alerts'
);
select ok(
  not has_table_privilege('authenticated', 'public.group_ride_alerts', 'insert'),
  '3: authenticated cannot insert directly into group_ride_alerts'
);
select ok(
  not has_table_privilege('authenticated', 'public.group_ride_alert_acknowledgements', 'insert'),
  '4: authenticated cannot insert directly into group_ride_alert_acknowledgements'
);

-- Act as Leader A while Ride 1 is still in lobby.
select set_config('request.jwt.claims', '{"sub":"85000000-0000-4000-8000-000000000001","role":"authenticated","email_verified":true}', true);
set local role authenticated;

-- 5-6: Lobby ride rejects both send and list.
select throws_ok(
  $$select public.send_group_ride_alert('95000000-0000-4000-8000-000000000001', 'fuel')$$,
  'P0001',
  null,
  '5: sending alert in a lobby ride is rejected'
);
select throws_ok(
  $$select public.list_group_ride_alerts('95000000-0000-4000-8000-000000000001')$$,
  'P0001',
  null,
  '6: listing alerts in a lobby ride is rejected'
);

-- Activate Ride 1.
set local role postgres;
update public.group_rides
set status = 'active', started_at = now()
where id = '95000000-0000-4000-8000-000000000001';

-- Act as Outsider (Ride 2 leader).
select set_config('request.jwt.claims', '{"sub":"85000000-0000-4000-8000-000000000004","role":"authenticated","email_verified":true}', true);
set local role authenticated;

-- 7-8: Non-participant / cross-ride caller denied on Ride 1.
select throws_ok(
  $$select public.send_group_ride_alert('95000000-0000-4000-8000-000000000001', 'sos')$$,
  '42501',
  null,
  '7: non-participant cannot send alerts to Ride 1'
);
select throws_ok(
  $$select public.list_group_ride_alerts('95000000-0000-4000-8000-000000000001')$$,
  '42501',
  null,
  '8: non-participant cannot read alerts from Ride 1'
);

-- Act as Departed Rider E.
select set_config('request.jwt.claims', '{"sub":"85000000-0000-4000-8000-000000000005","role":"authenticated","email_verified":true}', true);
select throws_ok(
  $$select public.send_group_ride_alert('95000000-0000-4000-8000-000000000001', 'fuel')$$,
  '42501',
  null,
  '9: departed participant cannot send alerts'
);
select throws_ok(
  $$select public.list_group_ride_alerts('95000000-0000-4000-8000-000000000001')$$,
  '42501',
  null,
  '10: departed participant cannot read alerts'
);

-- Act as Rider B (active participant).
select set_config('request.jwt.claims', '{"sub":"85000000-0000-4000-8000-000000000002","role":"authenticated","email_verified":true}', true);

-- 11-13: Input & coordinate validation.
select throws_ok(
  $$select public.send_group_ride_alert('95000000-0000-4000-8000-000000000001', 'invalid_kind')$$,
  '22023',
  null,
  '11: invalid alert kind is rejected'
);
select throws_ok(
  $$select public.send_group_ride_alert(
      '95000000-0000-4000-8000-000000000001', 'help', null,
      95.0, -122.4, 10.0, now()
    )$$,
  '23514',
  null,
  '12: out-of-range latitude is rejected'
);
select throws_ok(
  $$select public.send_group_ride_alert(
      '95000000-0000-4000-8000-000000000001', 'help', null,
      'NaN'::double precision, -122.4, 10.0, now()
    )$$,
  '23514',
  null,
  '13: NaN latitude is rejected'
);
select throws_ok(
  $$select public.send_group_ride_alert(
      '95000000-0000-4000-8000-000000000001', 'help', null,
      37.77, null, null, now()
    )$$,
  '23514',
  null,
  '14: partial coordinates are rejected'
);

-- 15: Fuel alert succeeds with no GPS coordinates (GPS unavailable).
do $$
declare
  v_res jsonb;
begin
  v_res := public.send_group_ride_alert(
    '95000000-0000-4000-8000-000000000001',
    'fuel',
    'a5000000-0000-4000-8000-000000000001'
  );
  update gr_alert_ctx set fuel_id = (v_res->>'id')::uuid;
end;
$$;
select is(
  (
    select (item->>'status')
      || ':' || (item->>'alert_kind')
      || ':' || (item->'latitude' = 'null'::jsonb)::text
      || ':' || (item->'longitude' = 'null'::jsonb)::text
    from jsonb_array_elements(public.list_group_ride_alerts('95000000-0000-4000-8000-000000000001')) as item
    where (item->>'id')::uuid = (select fuel_id from gr_alert_ctx)
  ),
  'active:fuel:true:true',
  '15: fuel alert succeeds without GPS coordinates'
);

-- 16: Duplicate client_request_id returns existing alert with deduplicated=true.
select is(
  (
    select (public.send_group_ride_alert(
      '95000000-0000-4000-8000-000000000001',
      'fuel',
      'a5000000-0000-4000-8000-000000000001'
    )->>'deduplicated')::boolean
  ),
  true,
  '16: duplicate client_request_id is idempotently deduplicated'
);

-- 17: Different client_request_id for same kind inside cooldown triggers P0429.
select throws_ok(
  $$select public.send_group_ride_alert(
      '95000000-0000-4000-8000-000000000001',
      'fuel',
      'a5000000-0000-4000-8000-000000000002'
    )$$,
  'P0429',
  null,
  '17: duplicate fuel alert within cooldown is rate-limited'
);

-- 18: Break alert with stale location succeeds while stripping stale coordinates.
do $$
declare
  v_res jsonb;
begin
  v_res := public.send_group_ride_alert(
    '95000000-0000-4000-8000-000000000001',
    'break',
    'a5000000-0000-4000-8000-000000000003',
    37.7749,
    -122.4194,
    8.0,
    now() - interval '10 minutes'
  );
  update gr_alert_ctx set break_id = (v_res->>'id')::uuid;
end;
$$;
select ok(
  coalesce(
    (
      select (item->'latitude' = 'null'::jsonb)
        and (item->'longitude' = 'null'::jsonb)
        and (item->'accuracy_m' = 'null'::jsonb)
        and (item->'location_captured_at' = 'null'::jsonb)
      from jsonb_array_elements(public.list_group_ride_alerts('95000000-0000-4000-8000-000000000001')) as item
      where (item->>'id')::uuid = (select break_id from gr_alert_ctx)
    ),
    false
  ),
  '18: stale coordinates are stripped without failing alert submission'
);

-- 19: Help alert with fresh valid location stores coordinates accurately.
do $$
declare
  v_res jsonb;
begin
  v_res := public.send_group_ride_alert(
    '95000000-0000-4000-8000-000000000001',
    'help',
    'a5000000-0000-4000-8000-000000000004',
    37.7749,
    -122.4194,
    6.5,
    now()
  );
  update gr_alert_ctx set help_id = (v_res->>'id')::uuid;
end;
$$;
select ok(
  coalesce(
    (
      select (item->>'latitude')::double precision = 37.7749
        and (item->>'longitude')::double precision = -122.4194
        and (item->>'accuracy_m')::double precision = 6.5
        and (item->>'location_captured_at') is not null
        and (item->'location_captured_at' <> 'null'::jsonb)
      from jsonb_array_elements(public.list_group_ride_alerts('95000000-0000-4000-8000-000000000001')) as item
      where (item->>'id')::uuid = (select help_id from gr_alert_ctx)
    ),
    false
  ),
  '19: fresh valid coordinates are attached to help alert'
);

-- 20: SOS alert succeeds for active participant.
do $$
declare
  v_res jsonb;
begin
  v_res := public.send_group_ride_alert(
    '95000000-0000-4000-8000-000000000001',
    'sos',
    'a5000000-0000-4000-8000-000000000005',
    37.7751,
    -122.4180,
    5.0,
    now()
  );
  update gr_alert_ctx set sos_id = (v_res->>'id')::uuid;
end;
$$;
select is(
  (
    select (item->>'alert_kind') || ':' || (item->>'status')
    from jsonb_array_elements(public.list_group_ride_alerts('95000000-0000-4000-8000-000000000001')) as item
    where (item->>'id')::uuid = (select sos_id from gr_alert_ctx)
  ),
  'sos:active',
  '20: SOS alert is persisted as active'
);

-- 21: Sender cannot acknowledge their own alert.
select throws_ok(
  $$select public.acknowledge_group_ride_alert((select sos_id from gr_alert_ctx))$$,
  '42501',
  null,
  '21: sender cannot acknowledge their own alert'
);

-- 22: Non-SOS alert cannot be resolved via resolve_group_ride_sos.
select throws_ok(
  $$select public.resolve_group_ride_sos((select fuel_id from gr_alert_ctx))$$,
  '22023',
  null,
  '22: non-SOS alert cannot be resolved as SOS'
);

-- 23-24: Inspect Realtime broadcasts — sender & departed rider & Ride 2 leader excluded; payload metadata-only.
set local role postgres;
select is(
  (
    select count(*)::integer
    from realtime.messages rm
    where rm.event = 'group_ride_alert_updated'
      and rm.payload->>'alert_id' = (select sos_id::text from gr_alert_ctx)
      and rm.topic in ('user:85000000-0000-4000-8000-000000000002', 'user:85000000-0000-4000-8000-000000000004', 'user:85000000-0000-4000-8000-000000000005')
  ),
  0,
  '23: SOS broadcast excludes sender, departed rider, and other-ride leader'
);
select is(
  (
    select count(*)::integer
    from realtime.messages rm
    where rm.event = 'group_ride_alert_updated'
      and rm.payload->>'alert_id' = (select sos_id::text from gr_alert_ctx)
      and rm.topic in ('user:85000000-0000-4000-8000-000000000001', 'user:85000000-0000-4000-8000-000000000003')
      and rm.private = true
  ),
  2,
  '24: SOS broadcast delivered privately to active leader and sweep'
);
select is(
  (
    select count(*)::integer
    from realtime.messages rm
    where rm.event = 'group_ride_alert_updated'
      and (
        rm.payload ? 'latitude'
        or rm.payload ? 'longitude'
        or rm.payload ? 'invite_token'
        or rm.payload ? 'password'
      )
  ),
  0,
  '25: alert broadcast payloads remain strictly metadata-only without coordinates or secrets'
);

-- 26: Corresponding group_ride_events rows created for all 4 alert kinds.
select is(
  (
    select count(distinct event_type)::integer
    from public.group_ride_events
    where ride_id = '95000000-0000-4000-8000-000000000001'
      and event_type in ('fuel_requested', 'break_requested', 'help_requested', 'sos_requested')
  ),
  4,
  '26: structured group_ride_events recorded for fuel, break, help, and sos'
);

-- Act as Leader A to acknowledge SOS.
select set_config('request.jwt.claims', '{"sub":"85000000-0000-4000-8000-000000000001","role":"authenticated","email_verified":true}', true);
set local role authenticated;

-- 27-28: Recipient acknowledgement succeeds, is idempotent, and does NOT resolve SOS.
select is(
  (
    select (public.acknowledge_group_ride_alert((select sos_id from gr_alert_ctx))->>'status')
      || ':' || (public.acknowledge_group_ride_alert((select sos_id from gr_alert_ctx))->>'already_acknowledged')
  ),
  'active:true',
  '27: acknowledging SOS is idempotent and keeps status active'
);
select is(
  (select acknowledgement_count from jsonb_to_record(
    (select item from jsonb_array_elements(public.list_group_ride_alerts('95000000-0000-4000-8000-000000000001')) item where (item->>'id')::uuid = (select sos_id from gr_alert_ctx))
  ) as x(acknowledgement_count integer)),
  1,
  '28: leader sees acknowledgement count = 1 via list_group_ride_alerts'
);

-- 29: Unauthorized non-sender/non-leader/non-sweep active rider cannot resolve SOS.
set local role postgres;
update public.group_ride_participants
set status = 'active', role = 'rider', left_at = null
where ride_id = '95000000-0000-4000-8000-000000000001'
  and user_id = '85000000-0000-4000-8000-000000000005';
select set_config('request.jwt.claims', '{"sub":"85000000-0000-4000-8000-000000000005","role":"authenticated","email_verified":true}', true);
set local role authenticated;

select throws_ok(
  $$select public.resolve_group_ride_sos((select sos_id from gr_alert_ctx))$$,
  '42501',
  null,
  '29: unrelated active rider cannot resolve another rider SOS'
);

-- 30: Cross-ride caller cannot acknowledge or resolve Ride 1 SOS.
select set_config('request.jwt.claims', '{"sub":"85000000-0000-4000-8000-000000000004","role":"authenticated","email_verified":true}', true);
select throws_ok(
  $$select public.acknowledge_group_ride_alert((select sos_id from gr_alert_ctx))$$,
  '42501',
  null,
  '30: cross-ride caller cannot acknowledge Ride 1 SOS'
);
select throws_ok(
  $$select public.resolve_group_ride_sos((select sos_id from gr_alert_ctx))$$,
  '42501',
  null,
  '31: cross-ride caller cannot resolve Ride 1 SOS'
);

-- 32-33: Sweep rider can explicitly resolve active SOS; second resolve fails.
select set_config('request.jwt.claims', '{"sub":"85000000-0000-4000-8000-000000000003","role":"authenticated","email_verified":true}', true);
select is(
  (
    select (public.resolve_group_ride_sos((select sos_id from gr_alert_ctx))->>'status')
  ),
  'resolved',
  '32: sweep rider can explicitly resolve active SOS'
);
select throws_ok(
  $$select public.resolve_group_ride_sos((select sos_id from gr_alert_ctx))$$,
  'P0001',
  null,
  '33: resolving an already-resolved SOS is rejected'
);

-- 34-36: Ending ride closes remaining active alerts as cancelled, preserves resolved SOS, and blocks new alerts.
set local role postgres;
update public.group_rides
set status = 'completed', ended_at = now()
where id = '95000000-0000-4000-8000-000000000001';

select is(
  (select status from public.group_ride_alerts where id = (select sos_id from gr_alert_ctx)),
  'resolved',
  '34: resolved SOS remains resolved after ride ends'
);
select is(
  (select count(*)::integer from public.group_ride_alerts where ride_id = '95000000-0000-4000-8000-000000000001' and status = 'cancelled'),
  3,
  '35: active fuel/break/help alerts transition to cancelled when ride ends'
);

select set_config('request.jwt.claims', '{"sub":"85000000-0000-4000-8000-000000000001","role":"authenticated","email_verified":true}', true);
set local role authenticated;
select throws_ok(
  $$select public.send_group_ride_alert('95000000-0000-4000-8000-000000000001', 'sos')$$,
  'P0001',
  null,
  '36: ended ride rejects new alerts'
);

-- 37-38: Security hygiene — search_path="" and no direct execute on internal helpers.
set local role postgres;
select is(
  (
    select count(*)::integer
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        '_group_ride_close_alerts_on_ride_end',
        '_group_ride_emit_alert_invalidation',
        '_group_ride_alert_json',
        'send_group_ride_alert',
        'list_group_ride_alerts',
        'acknowledge_group_ride_alert',
        'resolve_group_ride_sos'
      )
      and p.prosecdef = true
      and not ('search_path=""' = any(coalesce(p.proconfig, array[]::text[])))
  ),
  0,
  '37: every Phase 5 SECURITY DEFINER function pins search_path=""'
);
select is(
  (
    select count(*)::integer
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        '_group_ride_close_alerts_on_ride_end',
        '_group_ride_emit_alert_invalidation',
        '_group_ride_alert_json'
      )
      and (
        pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
        or pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE')
      )
  ),
  0,
  '38: internal Phase 5 helper functions are revoked from anon and authenticated'
);

select * from finish();

rollback;
