-- Phase 4: Live Group Ride Participant Location Synchronization
--
-- Implements the server-side RPCs, validation guards, monotonic ordering,
-- private Realtime fan-out, and lifecycle cleanup for active Group Rides.
--
-- Preserves all Phase 1-3 tables and RPCs. Direct table access to
-- public.group_ride_location_latest remains revoked from public/anon/authenticated.

-- Supporting index for ride-scoped reads sorted by freshness.
create index if not exists group_ride_location_latest_ride_received_idx
  on public.group_ride_location_latest (ride_id, received_at desc);

-- Automatically purge a participant's cached live location when they leave or
-- are removed from a ride.
create or replace function public._group_ride_cleanup_participant_location()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status = 'active' and new.status <> 'active' then
    delete from public.group_ride_location_latest as grl
    where grl.ride_id = new.ride_id
      and grl.user_id = new.user_id;
  end if;
  return new;
end;
$$;

revoke all on function public._group_ride_cleanup_participant_location()
  from public, anon, authenticated;

drop trigger if exists trg_group_ride_participant_cleanup_location
  on public.group_ride_participants;

create trigger trg_group_ride_participant_cleanup_location
  after update of status on public.group_ride_participants
  for each row
  execute function public._group_ride_cleanup_participant_location();

-- Automatically purge all cached live locations when a ride leaves 'active'.
create or replace function public._group_ride_cleanup_ride_locations()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status = 'active' and new.status <> 'active' then
    delete from public.group_ride_location_latest as grl
    where grl.ride_id = new.id;
  end if;
  return new;
end;
$$;

revoke all on function public._group_ride_cleanup_ride_locations()
  from public, anon, authenticated;

drop trigger if exists trg_group_ride_cleanup_locations
  on public.group_rides;

create trigger trg_group_ride_cleanup_locations
  after update of status on public.group_rides
  for each row
  execute function public._group_ride_cleanup_ride_locations();

-- Private Realtime broadcast helper for live Group Ride participant locations.
-- Sends only to verified active members of the same ride via their existing
-- authorized user:<uid> private topic (no new open channel policies needed).
create or replace function public._group_ride_emit_location_update(
  p_ride_id uuid,
  p_user_id uuid,
  p_latitude double precision,
  p_longitude double precision,
  p_accuracy_m double precision,
  p_heading double precision,
  p_speed double precision,
  p_captured_at timestamptz,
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
    'ride_id', p_ride_id::text,
    'user_id', p_user_id::text,
    'latitude', p_latitude,
    'longitude', p_longitude,
    'accuracy_m', p_accuracy_m,
    'heading', p_heading,
    'speed', p_speed,
    'captured_at', pg_catalog.to_char(p_captured_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updated_at', pg_catalog.to_char(p_updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'server_now', pg_catalog.to_char(p_updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );

  for v_recipient_id in
    select grp.user_id
    from public.group_ride_participants as grp
    where grp.ride_id = p_ride_id
      and grp.status = 'active'
  loop
    perform realtime.send(
      payload => v_payload,
      event => 'group_ride_location_updated',
      topic => 'user:' || v_recipient_id::text,
      private => true
    );
  end loop;
end;
$$;

revoke all on function public._group_ride_emit_location_update(
  uuid, uuid, double precision, double precision, double precision, double precision, double precision, timestamptz, timestamptz
) from public, anon, authenticated;

-- Publish the authenticated caller's live GPS fix for an active Group Ride.
-- Identity is strictly derived from auth.uid(); callers cannot spoof another rider.
create or replace function public.publish_group_ride_location(
  p_ride_id uuid,
  p_latitude double precision,
  p_longitude double precision,
  p_accuracy_m double precision default null,
  p_heading double precision default null,
  p_speed double precision default null,
  p_captured_at timestamptz default null
)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_ride public.group_rides%rowtype;
  v_now timestamptz;
  v_row_count integer := 0;
  v_now_iso text;
begin
  v_caller_id := public._group_ride_assert_verified_user();

  if p_ride_id is null then
    raise exception using
      errcode = '22023',
      message = 'A valid ride ID is required.';
  end if;

  if p_captured_at is null then
    raise exception using
      errcode = '22023',
      message = 'A valid captured_at timestamp is required.';
  end if;

  -- Explicit NaN/Infinity/range validation (PostgreSQL compares NaN > finite values).
  if p_latitude is null
     or p_latitude = 'NaN'::double precision
     or not (p_latitude >= -90 and p_latitude <= 90) then
    raise exception using
      errcode = '23514',
      message = 'Latitude must be a finite number between -90 and 90.';
  end if;

  if p_longitude is null
     or p_longitude = 'NaN'::double precision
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

  if p_heading is not null
     and (p_heading = 'NaN'::double precision or not (p_heading >= 0 and p_heading <= 360)) then
    raise exception using
      errcode = '23514',
      message = 'Heading must be a finite number between 0 and 360 degrees.';
  end if;

  -- Matches group_ride_location_speed_valid check constraint (<= 200 m/s).
  if p_speed is not null
     and (p_speed = 'NaN'::double precision or not (p_speed >= 0 and p_speed <= 200)) then
    raise exception using
      errcode = '23514',
      message = 'Speed must be a finite number between 0 and 200 meters per second.';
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
      message = 'Live locations can only be published while the Group Ride is active.';
  end if;

  if not public._group_ride_is_active_participant(v_ride.id, v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'Only active participants can publish locations to this Group Ride.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  if p_captured_at > v_now + interval '30 seconds' then
    raise exception using
      errcode = '22023',
      message = 'Location timestamp cannot be more than 30 seconds in the future.';
  end if;

  if p_captured_at < v_now - interval '120 seconds' then
    raise exception using
      errcode = '22023',
      message = 'Location timestamp is too old to publish as live.';
  end if;

  insert into public.group_ride_location_latest (
    ride_id,
    user_id,
    latitude,
    longitude,
    accuracy_m,
    speed_mps,
    heading_deg,
    source,
    is_mock,
    captured_at,
    received_at
  )
  values (
    v_ride.id,
    v_caller_id,
    p_latitude,
    p_longitude,
    p_accuracy_m,
    p_speed,
    p_heading,
    'gps',
    false,
    p_captured_at,
    v_now
  )
  on conflict on constraint group_ride_location_latest_pkey do update
    set latitude = excluded.latitude,
        longitude = excluded.longitude,
        accuracy_m = excluded.accuracy_m,
        speed_mps = excluded.speed_mps,
        heading_deg = excluded.heading_deg,
        source = excluded.source,
        is_mock = false,
        captured_at = excluded.captured_at,
        received_at = excluded.received_at
    where excluded.captured_at >= public.group_ride_location_latest.captured_at;

  get diagnostics v_row_count = row_count;

  if v_row_count = 0 then
    -- Out-of-order older fix ignored; do not emit stale Realtime broadcast.
    return 'ignored_stale';
  end if;

  perform public._group_ride_emit_location_update(
    v_ride.id,
    v_caller_id,
    p_latitude,
    p_longitude,
    p_accuracy_m,
    p_heading,
    p_speed,
    p_captured_at,
    v_now
  );

  v_now_iso := pg_catalog.to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  return v_now_iso;
end;
$$;

revoke all on function public.publish_group_ride_location(
  uuid, double precision, double precision, double precision, double precision, double precision, timestamptz
) from public, anon;
grant execute on function public.publish_group_ride_location(
  uuid, double precision, double precision, double precision, double precision, double precision, timestamptz
) to authenticated;

-- Fetch the latest live locations of all currently active participants in an
-- active Group Ride. Returns server_now so clients can adjust clock skew.
create or replace function public.get_group_ride_locations(
  p_ride_id uuid
)
returns table (
  user_id uuid,
  latitude double precision,
  longitude double precision,
  accuracy_m double precision,
  heading double precision,
  speed double precision,
  captured_at timestamptz,
  updated_at timestamptz,
  server_now timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_status text;
  v_server_now timestamptz;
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
      message = 'Live locations are only available while the Group Ride is active.';
  end if;

  if not public._group_ride_is_active_participant(p_ride_id, v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'Only active participants can read locations for this Group Ride.';
  end if;

  v_server_now := pg_catalog.clock_timestamp();

  return query
  select
    grl.user_id,
    grl.latitude,
    grl.longitude,
    grl.accuracy_m,
    grl.heading_deg as heading,
    grl.speed_mps as speed,
    grl.captured_at,
    grl.received_at as updated_at,
    v_server_now as server_now
  from public.group_ride_location_latest as grl
  inner join public.group_ride_participants as grp
    on grp.ride_id = grl.ride_id
   and grp.user_id = grl.user_id
   and grp.status = 'active'
  where grl.ride_id = p_ride_id
  order by grl.received_at desc;
end;
$$;

revoke all on function public.get_group_ride_locations(uuid) from public, anon;
grant execute on function public.get_group_ride_locations(uuid) to authenticated;
