-- Phase 5: Group Ride Communication and Alert System (Fuel, Break, Help, SOS)
--
-- Implements persistent Group Ride alerts, recipient acknowledgements, explicit
-- SOS resolution, server-side authorization & anti-spoofing, duplicate-submission
-- protection & rate limiting, validated optional recent coordinates, and
-- metadata-only private Realtime invalidations over the existing user:<uid> topic.
--
-- Preserves all Phase 1-4 tables, policies, triggers, and RPCs. Direct table
-- access to alert tables is revoked from public/anon/authenticated; all access
-- flows through hardened SECURITY DEFINER RPCs with pinned search_path = ''.

create table if not exists public.group_ride_alerts (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  ride_id uuid not null references public.group_rides (id) on delete cascade,
  sender_user_id uuid not null references public.profiles (user_id) on delete cascade,
  alert_kind text not null,
  status text not null default 'active',
  client_request_id uuid,
  latitude double precision,
  longitude double precision,
  accuracy_m double precision,
  location_captured_at timestamptz,
  resolved_by_user_id uuid references public.profiles (user_id) on delete set null,
  resolved_at timestamptz,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  constraint group_ride_alerts_kind_valid
    check (alert_kind in ('fuel', 'break', 'help', 'sos')),
  constraint group_ride_alerts_status_valid
    check (status in ('active', 'resolved', 'cancelled')),
  constraint group_ride_alerts_coords_consistent
    check (
      (
        latitude is null
        and longitude is null
        and accuracy_m is null
        and location_captured_at is null
      )
      or (
        latitude is not null
        and longitude is not null
        and location_captured_at is not null
      )
    ),
  constraint group_ride_alerts_lat_valid
    check (
      latitude is null
      or (latitude <> 'NaN'::double precision and latitude >= -90 and latitude <= 90)
    ),
  constraint group_ride_alerts_lng_valid
    check (
      longitude is null
      or (longitude <> 'NaN'::double precision and longitude >= -180 and longitude <= 180)
    ),
  constraint group_ride_alerts_accuracy_valid
    check (
      accuracy_m is null
      or (accuracy_m <> 'NaN'::double precision and accuracy_m >= 0 and accuracy_m <= 5000)
    ),
  constraint group_ride_alerts_resolution_consistent
    check (
      (status = 'resolved' and resolved_at is not null)
      or (status <> 'resolved' and resolved_by_user_id is null and resolved_at is null)
    )
);

create index if not exists group_ride_alerts_ride_created_idx
  on public.group_ride_alerts (ride_id, created_at desc);

create index if not exists group_ride_alerts_rate_limit_idx
  on public.group_ride_alerts (ride_id, sender_user_id, alert_kind, created_at desc);

create unique index if not exists group_ride_alerts_idempotency_uidx
  on public.group_ride_alerts (ride_id, sender_user_id, client_request_id)
  where client_request_id is not null;

alter table public.group_ride_alerts enable row level security;
revoke all on table public.group_ride_alerts from public, anon, authenticated;

create table if not exists public.group_ride_alert_acknowledgements (
  alert_id uuid not null references public.group_ride_alerts (id) on delete cascade,
  ride_id uuid not null references public.group_rides (id) on delete cascade,
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  acknowledged_at timestamptz not null default pg_catalog.clock_timestamp(),
  primary key (alert_id, user_id)
);

create index if not exists group_ride_alert_acks_ride_user_idx
  on public.group_ride_alert_acknowledgements (ride_id, user_id, acknowledged_at desc);

alter table public.group_ride_alert_acknowledgements enable row level security;
revoke all on table public.group_ride_alert_acknowledgements from public, anon, authenticated;

-- Close active alerts when a ride leaves 'active' (completed or cancelled).
-- Previously resolved SOS records remain preserved as 'resolved'.
create or replace function public._group_ride_close_alerts_on_ride_end()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status = 'active' and new.status <> 'active' then
    update public.group_ride_alerts as gra
    set status = 'cancelled',
        updated_at = pg_catalog.clock_timestamp()
    where gra.ride_id = new.id
      and gra.status = 'active';
  end if;
  return new;
end;
$$;

revoke all on function public._group_ride_close_alerts_on_ride_end()
  from public, anon, authenticated;

drop trigger if exists trg_group_ride_close_alerts
  on public.group_rides;

create trigger trg_group_ride_close_alerts
  after update of status on public.group_rides
  for each row
  execute function public._group_ride_close_alerts_on_ride_end();

-- Metadata-only private Realtime invalidation helper for Group Ride alerts.
-- Strictly excludes coordinates, credentials, and profile PII; clients hydrate
-- full authorized alert state through list_group_ride_alerts().
create or replace function public._group_ride_emit_alert_invalidation(
  p_event_kind text,
  p_ride_id uuid,
  p_alert_id uuid,
  p_alert_kind text,
  p_status text,
  p_sender_user_id uuid,
  p_actor_user_id uuid,
  p_exclude_user_id uuid,
  p_updated_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_recipient_id uuid;
  v_payload jsonb;
begin
  v_payload := pg_catalog.jsonb_build_object(
    'kind', p_event_kind,
    'ride_id', p_ride_id::text,
    'alert_id', p_alert_id::text,
    'alert_kind', p_alert_kind,
    'status', p_status,
    'sender_user_id', p_sender_user_id::text,
    'actor_user_id', p_actor_user_id::text,
    'updated_at', pg_catalog.to_char(p_updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );

  for v_recipient_id in
    select grp.user_id
    from public.group_ride_participants as grp
    where grp.ride_id = p_ride_id
      and grp.status = 'active'
      and (p_exclude_user_id is null or grp.user_id <> p_exclude_user_id)
  loop
    perform realtime.send(
      payload => v_payload,
      event => 'group_ride_alert_updated',
      topic => 'user:' || v_recipient_id::text,
      private => true
    );
  end loop;
end;
$$;

revoke all on function public._group_ride_emit_alert_invalidation(
  text, uuid, uuid, text, text, uuid, uuid, uuid, timestamptz
) from public, anon, authenticated;

-- Serialize a single alert row with sender identity, acknowledgement list, and
-- server_now for skew-safe relative timestamp formatting.
create or replace function public._group_ride_alert_json(
  p_alert_id uuid,
  p_caller_id uuid,
  p_server_now timestamptz
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select pg_catalog.jsonb_build_object(
    'id', gra.id::text,
    'ride_id', gra.ride_id::text,
    'sender_user_id', gra.sender_user_id::text,
    'sender_display_name', coalesce(nullif(pg_catalog.btrim(sp.display_name), ''), nullif(sp.username, ''), 'Rider'),
    'sender_username', sp.username,
    'sender_role', coalesce(sgrp.role, 'rider'),
    'alert_kind', gra.alert_kind,
    'status', gra.status,
    'latitude', gra.latitude,
    'longitude', gra.longitude,
    'accuracy_m', gra.accuracy_m,
    'location_captured_at', case
      when gra.location_captured_at is null then null
      else pg_catalog.to_char(gra.location_captured_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    end,
    'resolved_by_user_id', case
      when gra.resolved_by_user_id is null then null
      else gra.resolved_by_user_id::text
    end,
    'resolved_by_display_name', case
      when gra.resolved_by_user_id is null then null
      else coalesce(nullif(pg_catalog.btrim(rp.display_name), ''), nullif(rp.username, ''), 'Rider')
    end,
    'resolved_at', case
      when gra.resolved_at is null then null
      else pg_catalog.to_char(gra.resolved_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    end,
    'acknowledgement_count', coalesce(ack_agg.ack_count, 0),
    'acknowledged_by_me', coalesce(ack_agg.acked_by_me, false),
    'acknowledgements', coalesce(ack_agg.acks_json, '[]'::jsonb),
    'created_at', pg_catalog.to_char(gra.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updated_at', pg_catalog.to_char(gra.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'server_now', pg_catalog.to_char(p_server_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  )
  from public.group_ride_alerts as gra
  left join public.profiles as sp
    on sp.user_id = gra.sender_user_id
  left join public.group_ride_participants as sgrp
    on sgrp.ride_id = gra.ride_id
   and sgrp.user_id = gra.sender_user_id
  left join public.profiles as rp
    on rp.user_id = gra.resolved_by_user_id
  left join lateral (
    select
      count(*)::integer as ack_count,
      bool_or(a.user_id = p_caller_id) as acked_by_me,
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'user_id', a.user_id::text,
          'display_name', coalesce(nullif(pg_catalog.btrim(ap.display_name), ''), nullif(ap.username, ''), 'Rider'),
          'acknowledged_at', pg_catalog.to_char(a.acknowledged_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        )
        order by a.acknowledged_at asc
      ) as acks_json
    from public.group_ride_alert_acknowledgements as a
    left join public.profiles as ap
      on ap.user_id = a.user_id
    where a.alert_id = gra.id
  ) as ack_agg on true
  where gra.id = p_alert_id;
$$;

revoke all on function public._group_ride_alert_json(uuid, uuid, timestamptz)
  from public, anon, authenticated;

-- Send a Fuel, Break, Help, or SOS alert to an active Group Ride.
-- Sender identity is strictly derived from auth.uid().
-- Valid recent coordinates are attached when provided; stale timestamps are
-- safely dropped to null so alert delivery never fails due to an aged GPS fix.
create or replace function public.send_group_ride_alert(
  p_ride_id uuid,
  p_alert_kind text,
  p_client_request_id uuid default null,
  p_latitude double precision default null,
  p_longitude double precision default null,
  p_accuracy_m double precision default null,
  p_location_captured_at timestamptz default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_ride public.group_rides%rowtype;
  v_now timestamptz;
  v_kind text;
  v_existing_id uuid;
  v_cooldown interval;
  v_recent_same_kind integer;
  v_recent_total integer;
  v_lat double precision := null;
  v_lng double precision := null;
  v_acc double precision := null;
  v_loc_at timestamptz := null;
  v_event_type text;
  v_alert_id uuid;
begin
  v_caller_id := public._group_ride_assert_verified_user();

  if p_ride_id is null then
    raise exception using
      errcode = '22023',
      message = 'A valid ride ID is required.';
  end if;

  v_kind := pg_catalog.lower(pg_catalog.btrim(coalesce(p_alert_kind, '')));
  if v_kind not in ('fuel', 'break', 'help', 'sos') then
    raise exception using
      errcode = '22023',
      message = 'Alert type must be fuel, break, help, or sos.';
  end if;

  -- Reject malformed or partial coordinates explicitly; allow all-null when GPS is unavailable.
  if (p_latitude is not null and p_longitude is null)
     or (p_latitude is null and p_longitude is not null) then
    raise exception using
      errcode = '23514',
      message = 'Latitude and longitude must both be provided or both be omitted.';
  end if;

  if p_latitude is not null then
    if p_latitude = 'NaN'::double precision
       or not (p_latitude >= -90 and p_latitude <= 90) then
      raise exception using
        errcode = '23514',
        message = 'Latitude must be a finite number between -90 and 90.';
    end if;

    if p_longitude = 'NaN'::double precision
       or not (p_longitude >= -180 and p_longitude <= 180) then
      raise exception using
        errcode = '23514',
        message = 'Longitude must be a finite number between -180 and 180.';
    end if;

    if p_accuracy_m is not null
       and (p_accuracy_m = 'NaN'::double precision or not (p_accuracy_m >= 0 and p_accuracy_m <= 5000)) then
      raise exception using
        errcode = '23514',
        message = 'Accuracy must be a finite number between 0 and 5000 meters.';
    end if;
  elsif p_accuracy_m is not null then
    raise exception using
      errcode = '23514',
      message = 'Accuracy cannot be provided without coordinates.';
  end if;

  -- Serialize with ride end/leave/remove mutations for this ride.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('group_ride:' || p_ride_id::text));

  select gr.*
  into v_ride
  from public.group_rides as gr
  where gr.id = p_ride_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Group Ride could not be found.';
  end if;

  if v_ride.status <> 'active' then
    raise exception using
      errcode = 'P0001',
      message = 'Alerts can only be sent while the Group Ride is active.';
  end if;

  if not public._group_ride_is_active_participant(v_ride.id, v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'Only active participants can send alerts in this Group Ride.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  -- Idempotent retry check for duplicate submissions carrying the same client_request_id.
  if p_client_request_id is not null then
    select gra.id
    into v_existing_id
    from public.group_ride_alerts as gra
    where gra.ride_id = v_ride.id
      and gra.sender_user_id = v_caller_id
      and gra.client_request_id = p_client_request_id;

    if found then
      return public._group_ride_alert_json(v_existing_id, v_caller_id, v_now)
        || pg_catalog.jsonb_build_object('deduplicated', true);
    end if;
  end if;

  -- Per-sender duplicate cooldown and burst rate limit.
  v_cooldown := case
    when v_kind in ('help', 'sos') then interval '5 seconds'
    else interval '10 seconds'
  end;

  select count(*)::integer
  into v_recent_same_kind
  from public.group_ride_alerts as gra
  where gra.ride_id = v_ride.id
    and gra.sender_user_id = v_caller_id
    and gra.alert_kind = v_kind
    and gra.created_at >= v_now - v_cooldown;

  if v_recent_same_kind > 0 then
    raise exception using
      errcode = 'P0429',
      message = 'Please wait a moment before sending the same alert again.';
  end if;

  select count(*)::integer
  into v_recent_total
  from public.group_ride_alerts as gra
  where gra.ride_id = v_ride.id
    and gra.sender_user_id = v_caller_id
    and gra.created_at >= v_now - interval '60 seconds';

  if v_recent_total >= 10 then
    raise exception using
      errcode = 'P0429',
      message = 'Too many alerts sent recently. Please wait before sending another.';
  end if;

  -- Attach coordinates only when timestamp is present and sufficiently recent.
  if p_latitude is not null
     and p_longitude is not null
     and p_location_captured_at is not null
     and p_location_captured_at >= v_now - interval '120 seconds'
     and p_location_captured_at <= v_now + interval '30 seconds' then
    v_lat := p_latitude;
    v_lng := p_longitude;
    v_acc := p_accuracy_m;
    v_loc_at := p_location_captured_at;
  end if;

  insert into public.group_ride_alerts (
    ride_id,
    sender_user_id,
    alert_kind,
    status,
    client_request_id,
    latitude,
    longitude,
    accuracy_m,
    location_captured_at,
    created_at,
    updated_at
  )
  values (
    v_ride.id,
    v_caller_id,
    v_kind,
    'active',
    p_client_request_id,
    v_lat,
    v_lng,
    v_acc,
    v_loc_at,
    v_now,
    v_now
  )
  returning id into v_alert_id;

  v_event_type := case v_kind
    when 'fuel' then 'fuel_requested'
    when 'break' then 'break_requested'
    when 'help' then 'help_requested'
    when 'sos' then 'sos_requested'
  end;

  insert into public.group_ride_events (
    ride_id,
    actor_user_id,
    event_type,
    metadata,
    created_at
  )
  values (
    v_ride.id,
    v_caller_id,
    v_event_type,
    pg_catalog.jsonb_build_object(
      'alert_id', v_alert_id::text,
      'alert_kind', v_kind
    ),
    v_now
  );

  -- Broadcast metadata-only invalidation strictly to other active participants.
  -- The sender receives the server-accepted alert directly as the RPC response.
  perform public._group_ride_emit_alert_invalidation(
    'alert_created',
    v_ride.id,
    v_alert_id,
    v_kind,
    'active',
    v_caller_id,
    v_caller_id,
    v_caller_id,
    v_now
  );

  return public._group_ride_alert_json(v_alert_id, v_caller_id, v_now)
    || pg_catalog.jsonb_build_object('deduplicated', false);
end;
$$;

revoke all on function public.send_group_ride_alert(
  uuid, text, uuid, double precision, double precision, double precision, timestamptz
) from public, anon;
grant execute on function public.send_group_ride_alert(
  uuid, text, uuid, double precision, double precision, double precision, timestamptz
) to authenticated;

-- List alerts for an active Group Ride (newest first).
-- Strictly limited to currently active participants of that exact active ride.
create or replace function public.list_group_ride_alerts(
  p_ride_id uuid,
  p_limit integer default 50
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_status text;
  v_limit integer;
  v_now timestamptz;
  v_result jsonb;
begin
  v_caller_id := public._group_ride_assert_verified_user();

  if p_ride_id is null then
    raise exception using
      errcode = '22023',
      message = 'A valid ride ID is required.';
  end if;

  select gr.status
  into v_status
  from public.group_rides as gr
  where gr.id = p_ride_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Group Ride could not be found.';
  end if;

  if v_status <> 'active' then
    raise exception using
      errcode = 'P0001',
      message = 'Group Ride alerts are only available while the ride is active.';
  end if;

  if not public._group_ride_is_active_participant(p_ride_id, v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'Only active participants can view alerts for this Group Ride.';
  end if;

  v_limit := greatest(1, least(coalesce(p_limit, 50), 100));
  v_now := pg_catalog.clock_timestamp();

  select coalesce(
    pg_catalog.jsonb_agg(item order by created_at desc, id desc),
    '[]'::jsonb
  )
  into v_result
  from (
    select
      gra.id,
      gra.created_at,
      public._group_ride_alert_json(gra.id, v_caller_id, v_now) as item
    from public.group_ride_alerts as gra
    where gra.ride_id = p_ride_id
    order by gra.created_at desc, gra.id desc
    limit v_limit
  ) as rows;

  return v_result;
end;
$$;

revoke all on function public.list_group_ride_alerts(uuid, integer) from public, anon;
grant execute on function public.list_group_ride_alerts(uuid, integer) to authenticated;

-- Recipient acknowledgement for an active Group Ride alert.
-- Distinct from SOS resolution: acknowledging NEVER changes alert status.
-- Senders cannot acknowledge their own alert.
create or replace function public.acknowledge_group_ride_alert(
  p_alert_id uuid
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_alert public.group_ride_alerts%rowtype;
  v_ride public.group_rides%rowtype;
  v_now timestamptz;
  v_inserted integer := 0;
begin
  v_caller_id := public._group_ride_assert_verified_user();

  if p_alert_id is null then
    raise exception using
      errcode = '22023',
      message = 'A valid alert ID is required.';
  end if;

  select gra.*
  into v_alert
  from public.group_ride_alerts as gra
  where gra.id = p_alert_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Alert could not be found.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('group_ride:' || v_alert.ride_id::text));

  select gr.*
  into v_ride
  from public.group_rides as gr
  where gr.id = v_alert.ride_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Group Ride could not be found.';
  end if;

  if v_ride.status <> 'active' then
    raise exception using
      errcode = 'P0001',
      message = 'Alerts can only be acknowledged while the Group Ride is active.';
  end if;

  if not public._group_ride_is_active_participant(v_ride.id, v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'Only active participants can acknowledge alerts in this Group Ride.';
  end if;

  if v_alert.status <> 'active' then
    raise exception using
      errcode = 'P0001',
      message = 'This alert is no longer active.';
  end if;

  if v_alert.sender_user_id = v_caller_id then
    raise exception using
      errcode = '42501',
      message = 'You cannot acknowledge your own alert.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  insert into public.group_ride_alert_acknowledgements (
    alert_id,
    ride_id,
    user_id,
    acknowledged_at
  )
  values (
    v_alert.id,
    v_ride.id,
    v_caller_id,
    v_now
  )
  on conflict (alert_id, user_id) do nothing;

  get diagnostics v_inserted = row_count;

  if v_inserted > 0 then
    update public.group_ride_alerts as gra
    set updated_at = v_now
    where gra.id = v_alert.id;

    perform public._group_ride_emit_alert_invalidation(
      'alert_acknowledged',
      v_ride.id,
      v_alert.id,
      v_alert.alert_kind,
      v_alert.status,
      v_alert.sender_user_id,
      v_caller_id,
      v_caller_id,
      v_now
    );
  end if;

  return public._group_ride_alert_json(v_alert.id, v_caller_id, v_now)
    || pg_catalog.jsonb_build_object('already_acknowledged', v_inserted = 0);
end;
$$;

revoke all on function public.acknowledge_group_ride_alert(uuid) from public, anon;
grant execute on function public.acknowledge_group_ride_alert(uuid) to authenticated;

-- Explicit SOS resolution.
-- Strictly separate from acknowledgement. Allowed only for active SOS alerts,
-- only while the ride is active, and only by the alert sender, ride leader, or
-- ride sweep.
create or replace function public.resolve_group_ride_sos(
  p_alert_id uuid
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_alert public.group_ride_alerts%rowtype;
  v_ride public.group_rides%rowtype;
  v_now timestamptz;
begin
  v_caller_id := public._group_ride_assert_verified_user();

  if p_alert_id is null then
    raise exception using
      errcode = '22023',
      message = 'A valid alert ID is required.';
  end if;

  select gra.*
  into v_alert
  from public.group_ride_alerts as gra
  where gra.id = p_alert_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Alert could not be found.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('group_ride:' || v_alert.ride_id::text));

  select gr.*
  into v_ride
  from public.group_rides as gr
  where gr.id = v_alert.ride_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Group Ride could not be found.';
  end if;

  if v_ride.status <> 'active' then
    raise exception using
      errcode = 'P0001',
      message = 'SOS alerts can only be resolved while the Group Ride is active.';
  end if;

  if not public._group_ride_is_active_participant(v_ride.id, v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'Only active participants can resolve an SOS alert in this Group Ride.';
  end if;

  -- Re-lock the alert row to serialize concurrent resolution attempts.
  select gra.*
  into v_alert
  from public.group_ride_alerts as gra
  where gra.id = p_alert_id
  for update;

  if v_alert.alert_kind <> 'sos' then
    raise exception using
      errcode = '22023',
      message = 'Only SOS alerts can be resolved.';
  end if;

  if v_alert.status = 'resolved' then
    raise exception using
      errcode = 'P0001',
      message = 'This SOS alert has already been resolved.';
  end if;

  if v_alert.status <> 'active' then
    raise exception using
      errcode = 'P0001',
      message = 'This SOS alert is no longer active.';
  end if;

  if v_caller_id <> v_alert.sender_user_id
     and v_caller_id <> v_ride.leader_user_id
     and (v_ride.sweep_user_id is null or v_caller_id <> v_ride.sweep_user_id) then
    raise exception using
      errcode = '42501',
      message = 'Only the SOS sender, ride leader, or sweep can resolve this SOS alert.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  update public.group_ride_alerts as gra
  set status = 'resolved',
      resolved_by_user_id = v_caller_id,
      resolved_at = v_now,
      updated_at = v_now
  where gra.id = v_alert.id;

  perform public._group_ride_emit_alert_invalidation(
    'sos_resolved',
    v_ride.id,
    v_alert.id,
    v_alert.alert_kind,
    'resolved',
    v_alert.sender_user_id,
    v_caller_id,
    v_caller_id,
    v_now
  );

  return public._group_ride_alert_json(v_alert.id, v_caller_id, v_now);
end;
$$;

revoke all on function public.resolve_group_ride_sos(uuid) from public, anon;
grant execute on function public.resolve_group_ride_sos(uuid) to authenticated;
