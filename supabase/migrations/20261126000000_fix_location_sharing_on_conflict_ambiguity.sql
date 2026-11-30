-- Fix PL/pgSQL parameter-to-column ambiguity (SQLSTATE 42702) in
-- public.publish_live_location and public.set_location_share_paused.
-- Both functions declare an IN parameter named `session_id`, which collides
-- with bare `on conflict (session_id, user_id)` under PL/pgSQL scoping.
-- Use `on conflict on constraint <pkey_name>` while keeping existing signatures,
-- SECURITY DEFINER isolation, and canonical pair advisory locking intact.

create or replace function public.publish_live_location(
  session_id uuid,
  latitude double precision,
  longitude double precision,
  accuracy_m double precision default null,
  heading double precision default null,
  speed double precision default null,
  captured_at timestamptz default null
)
returns timestamptz
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_pair record;
  v_session public.location_share_sessions%rowtype;
  v_now timestamptz;
  v_captured_at timestamptz;
begin
  v_caller_id := (select auth.uid());
  if v_caller_id is null
     or not (select public.is_verified_profile_owner())
     or not exists (
       select 1
       from public.profiles as caller_profile
       where caller_profile.user_id = v_caller_id
     ) then
    raise exception using
      errcode = '42501',
      message = 'A verified account with a completed profile is required to publish location.';
  end if;

  if session_id is null then
    raise exception using
      errcode = '22023',
      message = 'A valid session ID is required.';
  end if;

  if captured_at is null then
    raise exception using
      errcode = '22023',
      message = 'A valid captured_at timestamp is required and cannot be null.';
  end if;

  if latitude is null or not (latitude >= -90 and latitude <= 90) then
    raise exception using
      errcode = '23514',
      message = 'Latitude must be a finite number between -90 and 90.';
  end if;

  if longitude is null or not (longitude >= -180 and longitude <= 180) then
    raise exception using
      errcode = '23514',
      message = 'Longitude must be a finite number between -180 and 180.';
  end if;

  if accuracy_m is not null and not (accuracy_m >= 0 and accuracy_m <= 100000) then
    raise exception using
      errcode = '23514',
      message = 'Accuracy must be between 0 and 100000 meters.';
  end if;

  if heading is not null and not (heading >= 0 and heading <= 360) then
    raise exception using
      errcode = '23514',
      message = 'Heading must be between 0 and 360 degrees.';
  end if;

  if speed is not null and not (speed >= 0 and speed <= 1000) then
    raise exception using
      errcode = '23514',
      message = 'Speed must be between 0 and 1000 meters per second.';
  end if;

  select s.user_low, s.user_high
  into v_pair
  from public.location_share_sessions as s
  where s.id = publish_live_location.session_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Location-sharing session not found.';
  end if;

  if v_pair.user_low <> v_caller_id and v_pair.user_high <> v_caller_id then
    raise exception using
      errcode = '42501',
      message = 'You do not have permission to publish location for this session.';
  end if;

  -- Pair lock prevents racing with friendship removal or session termination.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_pair.user_low::text || ':' || v_pair.user_high::text, 0)
  );

  select s.*
  into v_session
  from public.location_share_sessions as s
  where s.id = publish_live_location.session_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Location-sharing session not found.';
  end if;

  if not exists (
    select 1
    from public.friendships as f
    where f.user_low = v_session.user_low
      and f.user_high = v_session.user_high
  ) then
    raise exception using
      errcode = '42501',
      message = 'You can only publish location in an active friendship.';
  end if;

  if v_session.status = 'pending' then
    raise exception using
      errcode = '42501',
      message = 'Cannot publish location before the sharing request is accepted.';
  end if;

  if v_session.status <> 'active' or v_session.accepted_at is null then
    raise exception using
      errcode = 'P0001',
      message = 'Cannot publish location to an inactive session.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  if v_session.expires_at <= v_now then
    raise exception using
      errcode = 'P0001',
      message = 'Cannot publish location to an expired session.';
  end if;

  if publish_live_location.captured_at < v_session.accepted_at then
    raise exception using
      errcode = '42501',
      message = 'Cannot publish coordinates captured before the location-sharing session was accepted.';
  end if;

  if publish_live_location.captured_at > v_now + interval '2 minutes' then
    raise exception using
      errcode = '22023',
      message = 'Coordinate captured_at timestamp cannot be more than 2 minutes in the future.';
  end if;

  v_captured_at := publish_live_location.captured_at;

  insert into public.live_locations (
    session_id,
    user_id,
    latitude,
    longitude,
    accuracy_m,
    heading,
    speed,
    captured_at,
    updated_at
  )
  values (
    v_session.id,
    v_caller_id,
    publish_live_location.latitude,
    publish_live_location.longitude,
    publish_live_location.accuracy_m,
    publish_live_location.heading,
    publish_live_location.speed,
    v_captured_at,
    v_now
  )
  on conflict on constraint live_locations_pkey do update
    set latitude = excluded.latitude,
        longitude = excluded.longitude,
        accuracy_m = excluded.accuracy_m,
        heading = excluded.heading,
        speed = excluded.speed,
        captured_at = excluded.captured_at,
        updated_at = excluded.updated_at
    where excluded.captured_at >= public.live_locations.captured_at;

  return v_now;
end;
$$;

revoke all on function public.publish_live_location(
  uuid, double precision, double precision, double precision, double precision, double precision, timestamptz
) from public, anon;
grant execute on function public.publish_live_location(
  uuid, double precision, double precision, double precision, double precision, double precision, timestamptz
) to authenticated;

create or replace function public.set_location_share_paused(
  session_id uuid,
  paused boolean
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := (select auth.uid());
  v_pair record;
  v_session public.location_share_sessions%rowtype;
  v_now timestamptz;
begin
  if v_user_id is null
     or not (select public.is_verified_profile_owner())
     or not exists (
       select 1
       from public.profiles as caller_profile
       where caller_profile.user_id = v_user_id
     ) then
    raise exception using errcode = '42501', message = 'A verified account is required.';
  end if;

  if set_location_share_paused.session_id is null or set_location_share_paused.paused is null then
    raise exception using errcode = '22023', message = 'A valid session ID and pause state are required.';
  end if;

  select s.user_low, s.user_high
  into v_pair
  from public.location_share_sessions as s
  where s.id = set_location_share_paused.session_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Location-sharing session not found.';
  end if;

  if v_pair.user_low <> v_user_id and v_pair.user_high <> v_user_id then
    raise exception using errcode = '42501', message = 'You cannot pause this location-sharing session.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_pair.user_low::text || ':' || v_pair.user_high::text, 0)
  );

  select s.* into v_session
  from public.location_share_sessions as s
  where s.id = set_location_share_paused.session_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Location-sharing session not found.';
  end if;

  if not exists (
    select 1
    from public.friendships as f
    where f.user_low = v_session.user_low
      and f.user_high = v_session.user_high
  ) then
    raise exception using errcode = '42501', message = 'You cannot pause this location-sharing session.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  if v_session.status <> 'active'
     or v_session.expires_at <= v_now then
    raise exception using errcode = '42501', message = 'You cannot pause this location-sharing session.';
  end if;

  insert into public.location_share_participant_state(session_id, user_id, is_paused, updated_at)
  values (v_session.id, v_user_id, set_location_share_paused.paused, v_now)
  on conflict on constraint location_share_participant_state_pkey do update
    set is_paused = excluded.is_paused,
        updated_at = excluded.updated_at;

  perform public.emit_location_share_invalidation(
    'location_share_pause_changed', v_session.id, v_session.user_low, v_session.user_high
  );
  return true;
end;
$$;

revoke all on function public.set_location_share_paused(uuid, boolean) from public, anon;
grant execute on function public.set_location_share_paused(uuid, boolean) to authenticated;
