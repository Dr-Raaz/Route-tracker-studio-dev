-- Phase 2D-1: Secure friend-to-friend live location sharing database foundation.
-- Keeps location sharing strictly opt-in between verified active friends, stores only
-- the latest coordinate per participant per active session, enforces server-authoritative
-- expiry, and cancels/purges location data atomically on friendship removal.

create table public.location_share_sessions (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  user_low uuid not null references public.profiles (user_id) on delete cascade,
  user_high uuid not null references public.profiles (user_id) on delete cascade,
  requester_id uuid not null references public.profiles (user_id) on delete cascade,
  recipient_id uuid not null references public.profiles (user_id) on delete cascade,
  status text not null default 'pending',
  requested_at timestamptz not null default pg_catalog.now(),
  accepted_at timestamptz,
  expires_at timestamptz not null,
  ended_at timestamptz,
  ended_by uuid references public.profiles (user_id) on delete set null,
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  constraint location_share_sessions_canonical_order
    check (user_low < user_high),
  constraint location_share_sessions_participants_match
    check (
      requester_id <> recipient_id
      and least(requester_id, recipient_id) = user_low
      and greatest(requester_id, recipient_id) = user_high
    ),
  constraint location_share_sessions_status_valid
    check (status in ('pending', 'active', 'ended', 'expired', 'declined', 'canceled')),
  constraint location_share_sessions_lifecycle_consistency
    check (
      (
        status = 'pending'
        and accepted_at is null
        and ended_at is null
        and ended_by is null
        and expires_at > requested_at
      )
      or (
        status = 'active'
        and accepted_at is not null
        and ended_at is null
        and ended_by is null
        and expires_at > accepted_at
      )
      or (
        status in ('ended', 'declined', 'canceled', 'expired')
      )
    ),
  constraint location_share_sessions_ended_by_member
    check (ended_by is null or ended_by = user_low or ended_by = user_high)
);

-- At most one open (pending or active) session per canonical friend pair.
create unique index location_share_sessions_one_open_per_pair
  on public.location_share_sessions (user_low, user_high)
  where status in ('pending', 'active');

create index location_share_sessions_user_low_status_idx
  on public.location_share_sessions (user_low, status, expires_at);

create index location_share_sessions_user_high_status_idx
  on public.location_share_sessions (user_high, status, expires_at);

create index location_share_sessions_open_expires_idx
  on public.location_share_sessions (expires_at)
  where status in ('pending', 'active');

alter table public.location_share_sessions enable row level security;

create policy location_share_sessions_select_participant_verified
  on public.location_share_sessions
  for select
  to authenticated
  using (
    (user_low = (select auth.uid()) or user_high = (select auth.uid()))
    and (select public.is_verified_profile_owner())
  );

revoke all on table public.location_share_sessions from public, anon, authenticated;
grant select on table public.location_share_sessions to authenticated;

create table public.live_locations (
  session_id uuid not null references public.location_share_sessions (id) on delete cascade,
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  latitude double precision not null,
  longitude double precision not null,
  accuracy_m double precision,
  heading double precision,
  speed double precision,
  captured_at timestamptz not null,
  updated_at timestamptz not null default pg_catalog.now(),
  primary key (session_id, user_id),
  constraint live_locations_latitude_valid
    check (latitude >= -90 and latitude <= 90),
  constraint live_locations_longitude_valid
    check (longitude >= -180 and longitude <= 180),
  constraint live_locations_accuracy_valid
    check (accuracy_m is null or (accuracy_m >= 0 and accuracy_m <= 100000)),
  constraint live_locations_heading_valid
    check (heading is null or (heading >= 0 and heading <= 360)),
  constraint live_locations_speed_valid
    check (speed is null or (speed >= 0 and speed <= 1000))
);

create index live_locations_user_idx
  on public.live_locations (user_id);

alter table public.live_locations enable row level security;

-- Deny all direct client table access to live_locations; clients must use
-- authorized SECURITY DEFINER RPCs (publish_live_location / get_live_locations).
revoke all on table public.live_locations from public, anon, authenticated;

-- Internal helper: emit metadata-only invalidation events onto both participants'
-- private user:<uid> topics. Never contains coordinates or profile PII.
create or replace function public.emit_location_share_invalidation(
  p_event_kind text,
  p_session_id uuid,
  p_user_low uuid,
  p_user_high uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_payload jsonb;
begin
  v_payload := pg_catalog.jsonb_build_object(
    'kind', p_event_kind,
    'session_id', p_session_id::text
  );

  perform realtime.send(
    payload => v_payload,
    event => 'location_share_invalidation',
    topic => 'user:' || p_user_low::text,
    private => true
  );

  perform realtime.send(
    payload => v_payload,
    event => 'location_share_invalidation',
    topic => 'user:' || p_user_high::text,
    private => true
  );
end;
$$;

revoke all on function public.emit_location_share_invalidation(text, uuid, uuid, uuid)
  from public, anon, authenticated;

-- 1. Request live location sharing with an active verified friend.
create or replace function public.request_location_share(target_user_id uuid)
returns table (
  session_id uuid,
  outcome text,
  status text,
  requester_id uuid,
  recipient_id uuid,
  requested_at timestamptz,
  accepted_at timestamptz,
  expires_at timestamptz
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_low uuid;
  v_high uuid;
  v_now timestamptz;
  v_expired public.location_share_sessions%rowtype;
  v_existing public.location_share_sessions%rowtype;
  v_inserted public.location_share_sessions%rowtype;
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
      message = 'A verified account with a completed profile is required for location sharing.';
  end if;

  if target_user_id is null then
    raise exception using
      errcode = '22023',
      message = 'Target user is required.';
  end if;

  if target_user_id = v_caller_id then
    raise exception using
      errcode = '22023',
      message = 'You cannot share your location with yourself.';
  end if;

  if not exists (
    select 1
    from public.profiles as target_profile
    where target_profile.user_id = target_user_id
  ) then
    raise exception using
      errcode = 'P0002',
      message = 'Target user profile not found.';
  end if;

  v_low := least(v_caller_id, target_user_id);
  v_high := greatest(v_caller_id, target_user_id);

  -- Canonical pair lock shared with remove_friend() and all session lifecycle RPCs.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_low::text || ':' || v_high::text, 0)
  );

  if not exists (
    select 1
    from public.friendships as f
    where f.user_low = v_low
      and f.user_high = v_high
  ) then
    raise exception using
      errcode = '42501',
      message = 'You can only request location sharing with active friends.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  -- Close any expired open session for this pair before creating or inspecting a new one.
  for v_expired in
    update public.location_share_sessions as s
    set status = 'expired',
        ended_at = COALESCE(s.ended_at, s.expires_at),
        updated_at = v_now
    where s.user_low = v_low
      and s.user_high = v_high
      and s.status in ('pending', 'active')
      and s.expires_at <= v_now
    returning *
  loop
    delete from public.live_locations as l
    where l.session_id = v_expired.id;

    perform public.emit_location_share_invalidation(
      'location_share_expired',
      v_expired.id,
      v_low,
      v_high
    );
  end loop;

  select s.*
  into v_existing
  from public.location_share_sessions as s
  where s.user_low = v_low
    and s.user_high = v_high
    and s.status in ('pending', 'active')
    and s.expires_at > v_now
  for update;

  if found then
    return query
    select
      v_existing.id,
      case
        when v_existing.status = 'active' then 'already_active'::text
        when v_existing.requester_id = v_caller_id then 'already_pending'::text
        else 'crossed_incoming'::text
      end,
      v_existing.status,
      v_existing.requester_id,
      v_existing.recipient_id,
      v_existing.requested_at,
      v_existing.accepted_at,
      v_existing.expires_at;
    return;
  end if;

  insert into public.location_share_sessions (
    user_low,
    user_high,
    requester_id,
    recipient_id,
    status,
    requested_at,
    expires_at,
    created_at,
    updated_at
  )
  values (
    v_low,
    v_high,
    v_caller_id,
    target_user_id,
    'pending',
    v_now,
    v_now + interval '10 minutes',
    v_now,
    v_now
  )
  returning * into v_inserted;

  perform public.emit_location_share_invalidation(
    'location_share_requested',
    v_inserted.id,
    v_low,
    v_high
  );

  return query
  select
    v_inserted.id,
    'created'::text,
    v_inserted.status,
    v_inserted.requester_id,
    v_inserted.recipient_id,
    v_inserted.requested_at,
    v_inserted.accepted_at,
    v_inserted.expires_at;
end;
$$;

revoke all on function public.request_location_share(uuid) from public, anon;
grant execute on function public.request_location_share(uuid) to authenticated;

-- 2. Accept a pending, unexpired location-sharing request (recipient only).
create or replace function public.accept_location_share(session_id uuid)
returns table (
  id uuid,
  status text,
  requester_id uuid,
  recipient_id uuid,
  accepted_at timestamptz,
  expires_at timestamptz
)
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
  v_updated public.location_share_sessions%rowtype;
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
      message = 'A verified account with a completed profile is required for location sharing.';
  end if;

  if session_id is null then
    raise exception using
      errcode = '22023',
      message = 'A valid session ID is required.';
  end if;

  select s.user_low, s.user_high
  into v_pair
  from public.location_share_sessions as s
  where s.id = accept_location_share.session_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Location-sharing session not found.';
  end if;

  if v_pair.user_low <> v_caller_id and v_pair.user_high <> v_caller_id then
    raise exception using
      errcode = '42501',
      message = 'You do not have permission to accept this location-sharing request.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_pair.user_low::text || ':' || v_pair.user_high::text, 0)
  );

  select s.*
  into v_session
  from public.location_share_sessions as s
  where s.id = accept_location_share.session_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Location-sharing session not found.';
  end if;

  if v_session.recipient_id <> v_caller_id then
    raise exception using
      errcode = '42501',
      message = 'Only the designated recipient can accept this location-sharing request.';
  end if;

  if not exists (
    select 1
    from public.friendships as f
    where f.user_low = v_session.user_low
      and f.user_high = v_session.user_high
  ) then
    raise exception using
      errcode = '42501',
      message = 'You can only accept location sharing from active friends.';
  end if;

  if v_session.status <> 'pending' then
    raise exception using
      errcode = 'P0001',
      message = 'This location-sharing request is no longer pending.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  if v_session.expires_at <= v_now then
    raise exception using
      errcode = 'P0001',
      message = 'This location-sharing request has expired.';
  end if;

  -- Defense-in-depth: ensure zero pre-acceptance coordinate rows exist for this session.
  delete from public.live_locations as l
  where l.session_id = v_session.id;

  update public.location_share_sessions as s
  set status = 'active',
      accepted_at = v_now,
      expires_at = v_now + interval '1 hour',
      updated_at = v_now
  where s.id = v_session.id
  returning * into v_updated;

  perform public.emit_location_share_invalidation(
    'location_share_accepted',
    v_updated.id,
    v_updated.user_low,
    v_updated.user_high
  );

  return query
  select
    v_updated.id,
    v_updated.status,
    v_updated.requester_id,
    v_updated.recipient_id,
    v_updated.accepted_at,
    v_updated.expires_at;
end;
$$;

revoke all on function public.accept_location_share(uuid) from public, anon;
grant execute on function public.accept_location_share(uuid) to authenticated;

-- 3. Decline a pending location-sharing request (recipient only).
create or replace function public.decline_location_share(session_id uuid)
returns table (
  id uuid,
  status text,
  ended_at timestamptz,
  ended_by uuid
)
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
  v_updated public.location_share_sessions%rowtype;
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
      message = 'A verified account with a completed profile is required for location sharing.';
  end if;

  if session_id is null then
    raise exception using
      errcode = '22023',
      message = 'A valid session ID is required.';
  end if;

  select s.user_low, s.user_high
  into v_pair
  from public.location_share_sessions as s
  where s.id = decline_location_share.session_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Location-sharing session not found.';
  end if;

  if v_pair.user_low <> v_caller_id and v_pair.user_high <> v_caller_id then
    raise exception using
      errcode = '42501',
      message = 'You do not have permission to decline this location-sharing request.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_pair.user_low::text || ':' || v_pair.user_high::text, 0)
  );

  select s.*
  into v_session
  from public.location_share_sessions as s
  where s.id = decline_location_share.session_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Location-sharing session not found.';
  end if;

  if v_session.recipient_id <> v_caller_id then
    raise exception using
      errcode = '42501',
      message = 'Only the designated recipient can decline this location-sharing request.';
  end if;

  if v_session.status <> 'pending' then
    raise exception using
      errcode = 'P0001',
      message = 'This location-sharing request is no longer pending.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  update public.location_share_sessions as s
  set status = 'declined',
      ended_at = v_now,
      ended_by = v_caller_id,
      updated_at = v_now
  where s.id = v_session.id
  returning * into v_updated;

  delete from public.live_locations as l
  where l.session_id = v_updated.id;

  perform public.emit_location_share_invalidation(
    'location_share_declined',
    v_updated.id,
    v_updated.user_low,
    v_updated.user_high
  );

  return query
  select
    v_updated.id,
    v_updated.status,
    v_updated.ended_at,
    v_updated.ended_by;
end;
$$;

revoke all on function public.decline_location_share(uuid) from public, anon;
grant execute on function public.decline_location_share(uuid) to authenticated;

-- 4. End/disconnect an active session (either participant) or cancel a pending one.
create or replace function public.end_location_share(session_id uuid)
returns table (
  id uuid,
  status text,
  ended_at timestamptz,
  ended_by uuid
)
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
  v_next_status text;
  v_event_kind text;
  v_updated public.location_share_sessions%rowtype;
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
      message = 'A verified account with a completed profile is required for location sharing.';
  end if;

  if session_id is null then
    raise exception using
      errcode = '22023',
      message = 'A valid session ID is required.';
  end if;

  select s.user_low, s.user_high
  into v_pair
  from public.location_share_sessions as s
  where s.id = end_location_share.session_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Location-sharing session not found.';
  end if;

  if v_pair.user_low <> v_caller_id and v_pair.user_high <> v_caller_id then
    raise exception using
      errcode = '42501',
      message = 'You do not have permission to end this location-sharing session.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_pair.user_low::text || ':' || v_pair.user_high::text, 0)
  );

  select s.*
  into v_session
  from public.location_share_sessions as s
  where s.id = end_location_share.session_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Location-sharing session not found.';
  end if;

  if v_session.status not in ('pending', 'active') then
    raise exception using
      errcode = 'P0001',
      message = 'This location-sharing session has already closed.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  if v_session.status = 'active' then
    v_next_status := 'ended';
    v_event_kind := 'location_share_ended';
  elsif v_session.requester_id = v_caller_id then
    v_next_status := 'canceled';
    v_event_kind := 'location_share_canceled';
  else
    v_next_status := 'declined';
    v_event_kind := 'location_share_declined';
  end if;

  update public.location_share_sessions as s
  set status = v_next_status,
      ended_at = v_now,
      ended_by = v_caller_id,
      updated_at = v_now
  where s.id = v_session.id
  returning * into v_updated;

  delete from public.live_locations as l
  where l.session_id = v_updated.id;

  perform public.emit_location_share_invalidation(
    v_event_kind,
    v_updated.id,
    v_updated.user_low,
    v_updated.user_high
  );

  return query
  select
    v_updated.id,
    v_updated.status,
    v_updated.ended_at,
    v_updated.ended_by;
end;
$$;

revoke all on function public.end_location_share(uuid) from public, anon;
grant execute on function public.end_location_share(uuid) to authenticated;

-- 5. Extend an active, unexpired session to database time + 1 hour (either participant).
create or replace function public.extend_location_share(session_id uuid)
returns table (
  id uuid,
  status text,
  accepted_at timestamptz,
  expires_at timestamptz
)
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
  v_updated public.location_share_sessions%rowtype;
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
      message = 'A verified account with a completed profile is required for location sharing.';
  end if;

  if session_id is null then
    raise exception using
      errcode = '22023',
      message = 'A valid session ID is required.';
  end if;

  select s.user_low, s.user_high
  into v_pair
  from public.location_share_sessions as s
  where s.id = extend_location_share.session_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Location-sharing session not found.';
  end if;

  if v_pair.user_low <> v_caller_id and v_pair.user_high <> v_caller_id then
    raise exception using
      errcode = '42501',
      message = 'You do not have permission to extend this location-sharing session.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_pair.user_low::text || ':' || v_pair.user_high::text, 0)
  );

  select s.*
  into v_session
  from public.location_share_sessions as s
  where s.id = extend_location_share.session_id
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
      message = 'You can only extend location sharing with active friends.';
  end if;

  if v_session.status <> 'active' then
    raise exception using
      errcode = 'P0001',
      message = 'Only active location-sharing sessions can be extended.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  if v_session.expires_at <= v_now then
    raise exception using
      errcode = 'P0001',
      message = 'Cannot extend an expired location-sharing session.';
  end if;

  update public.location_share_sessions as s
  set expires_at = v_now + interval '1 hour',
      updated_at = v_now
  where s.id = v_session.id
  returning * into v_updated;

  perform public.emit_location_share_invalidation(
    'location_share_extended',
    v_updated.id,
    v_updated.user_low,
    v_updated.user_high
  );

  return query
  select
    v_updated.id,
    v_updated.status,
    v_updated.accepted_at,
    v_updated.expires_at;
end;
$$;

revoke all on function public.extend_location_share(uuid) from public, anon;
grant execute on function public.extend_location_share(uuid) to authenticated;

-- 6. Publish the authenticated caller's latest coordinate into an active, unexpired session.
-- Never broadcasts raw coordinates through Realtime and never creates coordinate history.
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
  on conflict (session_id, user_id) do update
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

-- 7. Return the authenticated caller's session metadata without any GPS coordinates.
create or replace function public.get_location_share_sessions()
returns table (
  session_id uuid,
  peer_user_id uuid,
  peer_username text,
  peer_display_name text,
  is_friend boolean,
  requester_id uuid,
  recipient_id uuid,
  status text,
  requested_at timestamptz,
  accepted_at timestamptz,
  expires_at timestamptz,
  ended_at timestamptz,
  ended_by uuid,
  can_accept boolean,
  can_decline boolean,
  is_active boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_now timestamptz;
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
      message = 'A verified account with a completed profile is required to list location-sharing sessions.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  return query
  select
    s.id as session_id,
    p.user_id as peer_user_id,
    p.username as peer_username,
    p.display_name as peer_display_name,
    (f.id is not null) as is_friend,
    s.requester_id,
    s.recipient_id,
    case
      when s.status in ('pending', 'active') and s.expires_at <= v_now then 'expired'::text
      else s.status
    end as status,
    s.requested_at,
    s.accepted_at,
    s.expires_at,
    s.ended_at,
    s.ended_by,
    (
      s.status = 'pending'
      and s.expires_at > v_now
      and s.recipient_id = v_caller_id
      and f.id is not null
    ) as can_accept,
    (
      s.status = 'pending'
      and s.expires_at > v_now
      and s.recipient_id = v_caller_id
      and f.id is not null
    ) as can_decline,
    (
      s.status = 'active'
      and s.expires_at > v_now
      and f.id is not null
    ) as is_active
  from public.location_share_sessions as s
  join public.profiles as p
    on p.user_id = case
      when s.user_low = v_caller_id then s.user_high
      else s.user_low
    end
  left join public.friendships as f
    on f.user_low = s.user_low
   and f.user_high = s.user_high
  where s.user_low = v_caller_id or s.user_high = v_caller_id
  order by
    (s.status = 'active' and s.expires_at > v_now and f.id is not null) desc,
    (s.status = 'pending' and s.expires_at > v_now and f.id is not null) desc,
    s.requested_at desc,
    s.id desc;
end;
$$;

revoke all on function public.get_location_share_sessions() from public, anon;
grant execute on function public.get_location_share_sessions() to authenticated;

-- 8. Read latest coordinates for one active, unexpired session belonging to active friends.
create or replace function public.get_live_locations(session_id uuid)
returns table (
  user_id uuid,
  latitude double precision,
  longitude double precision,
  accuracy_m double precision,
  heading double precision,
  speed double precision,
  captured_at timestamptz,
  updated_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_session public.location_share_sessions%rowtype;
  v_now timestamptz;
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
      message = 'A verified account with a completed profile is required to read live locations.';
  end if;

  if session_id is null then
    raise exception using
      errcode = '22023',
      message = 'A valid session ID is required.';
  end if;

  select s.*
  into v_session
  from public.location_share_sessions as s
  where s.id = get_live_locations.session_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Location-sharing session not found.';
  end if;

  if v_session.user_low <> v_caller_id and v_session.user_high <> v_caller_id then
    raise exception using
      errcode = '42501',
      message = 'You do not have permission to read locations for this session.';
  end if;

  if not exists (
    select 1
    from public.friendships as f
    where f.user_low = v_session.user_low
      and f.user_high = v_session.user_high
  ) then
    raise exception using
      errcode = '42501',
      message = 'Locations are unavailable because this friendship is no longer active.';
  end if;

  if v_session.status = 'pending' then
    raise exception using
      errcode = '42501',
      message = 'Locations cannot be read before the session is accepted.';
  end if;

  if v_session.status <> 'active' or v_session.accepted_at is null then
    raise exception using
      errcode = 'P0001',
      message = 'Locations are unavailable because this session is not active.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  if v_session.expires_at <= v_now then
    raise exception using
      errcode = 'P0001',
      message = 'Locations are unavailable because this session has expired.';
  end if;

  return query
  select
    l.user_id,
    l.latitude,
    l.longitude,
    l.accuracy_m,
    l.heading,
    l.speed,
    l.captured_at,
    l.updated_at
  from public.live_locations as l
  where l.session_id = v_session.id
    and l.captured_at >= v_session.accepted_at
  order by l.captured_at desc, l.updated_at desc, l.user_id asc;
end;
$$;

revoke all on function public.get_live_locations(uuid) from public, anon;
grant execute on function public.get_live_locations(uuid) to authenticated;

-- 9. Authorized server-side cleanup: transitions expired open sessions and purges locations.
-- Authenticated callers can only trigger cleanup for their own expired sessions;
-- postgres / service_role (and scheduled jobs) clean up all expired sessions.
create or replace function public.cleanup_expired_location_shares()
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_is_admin boolean;
  v_now timestamptz;
  v_candidate record;
  v_expired public.location_share_sessions%rowtype;
  v_cleaned_count integer := 0;
begin
  v_caller_id := (select auth.uid());
  v_is_admin := ((select auth.role()) = 'service_role')
    or (
      v_caller_id is null
      and session_user in ('postgres', 'supabase_admin')
      and coalesce(pg_catalog.current_setting('role', true), '') in ('', 'none', 'postgres', 'supabase_admin')
    );

  if not v_is_admin then
    if v_caller_id is null
       or not (select public.is_verified_profile_owner())
       or not exists (
         select 1
         from public.profiles as caller_profile
         where caller_profile.user_id = v_caller_id
       ) then
      raise exception using
        errcode = '42501',
        message = 'A verified account with a completed profile is required to clean up expired location shares.';
    end if;
  end if;

  v_now := pg_catalog.clock_timestamp();

  for v_candidate in
    select s.id, s.user_low, s.user_high
    from public.location_share_sessions as s
    where s.status in ('pending', 'active')
      and s.expires_at <= v_now
      and (
        v_is_admin
        or s.user_low = v_caller_id
        or s.user_high = v_caller_id
      )
    order by s.user_low asc, s.user_high asc, s.id asc
  loop
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'friend_pair:' || v_candidate.user_low::text || ':' || v_candidate.user_high::text,
        0
      )
    );

    update public.location_share_sessions as s
    set status = 'expired',
        ended_at = COALESCE(s.ended_at, s.expires_at),
        updated_at = v_now
    where s.id = v_candidate.id
      and s.status in ('pending', 'active')
      and s.expires_at <= v_now
    returning * into v_expired;

    if found then
      delete from public.live_locations as l
      where l.session_id = v_expired.id;

      perform public.emit_location_share_invalidation(
        'location_share_expired',
        v_expired.id,
        v_expired.user_low,
        v_expired.user_high
      );

      v_cleaned_count := v_cleaned_count + 1;
    end if;
  end loop;

  return v_cleaned_count;
end;
$$;

revoke all on function public.cleanup_expired_location_shares() from public, anon;
grant execute on function public.cleanup_expired_location_shares() to authenticated, service_role;

-- 10. Friendship removal integration: under the same canonical pair advisory lock,
-- cancel pending/active location-sharing sessions, purge live coordinates, emit
-- metadata-only invalidations, and remove the friendship in one atomic transaction.
create or replace function public.remove_friend(target_user_id uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_low uuid;
  v_high uuid;
  v_now timestamptz;
  v_canceled public.location_share_sessions%rowtype;
  v_deleted_id uuid;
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
      message = 'A verified account with a completed profile is required to remove friends.';
  end if;

  if target_user_id is null or target_user_id = v_caller_id then
    raise exception using
      errcode = '22023',
      message = 'A valid friend user ID is required.';
  end if;

  v_low := least(v_caller_id, target_user_id);
  v_high := greatest(v_caller_id, target_user_id);

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_low::text || ':' || v_high::text, 0)
  );

  v_now := pg_catalog.clock_timestamp();

  for v_canceled in
    update public.location_share_sessions as s
    set status = 'canceled',
        ended_at = v_now,
        ended_by = v_caller_id,
        updated_at = v_now
    where s.user_low = v_low
      and s.user_high = v_high
      and s.status in ('pending', 'active')
    returning *
  loop
    delete from public.live_locations as l
    where l.session_id = v_canceled.id;

    perform public.emit_location_share_invalidation(
      'location_share_canceled',
      v_canceled.id,
      v_low,
      v_high
    );
  end loop;

  -- Belt-and-suspenders purge of any live location rows tied to this pair.
  delete from public.live_locations as l
  using public.location_share_sessions as s
  where l.session_id = s.id
    and s.user_low = v_low
    and s.user_high = v_high;

  delete from public.friendships as f
  where f.user_low = v_low
    and f.user_high = v_high
  returning f.id into v_deleted_id;

  return v_deleted_id is not null;
end;
$$;

revoke all on function public.remove_friend(uuid) from public, anon;
grant execute on function public.remove_friend(uuid) to authenticated;

-- 11. Best-effort scheduled cleanup only if pg_cron is already installed and available.
do $$
begin
  if exists (
    select 1
    from pg_catalog.pg_extension
    where extname = 'pg_cron'
  ) and exists (
    select 1
    from pg_catalog.pg_proc as p
    join pg_catalog.pg_namespace as n on n.oid = p.pronamespace
    where n.nspname = 'cron'
      and p.proname = 'schedule'
  ) then
    if not exists (
      select 1
      from cron.job
      where jobname = 'cleanup-expired-location-shares'
    ) then
      perform cron.schedule(
        'cleanup-expired-location-shares',
        '* * * * *',
        'select public.cleanup_expired_location_shares();'
      );
    end if;
  end if;
exception
  when others then
    null;
end;
$$;
