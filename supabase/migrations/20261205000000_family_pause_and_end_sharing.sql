-- ============================================================================
-- ChaTrack Family Safety Improvements: Parent-Controlled Pause/Resume & Audit
-- Companion additive migration (preserves 20261204000000_family_safety.sql)
-- ============================================================================

-- 1. Extend existing family_location_authorizations table with pause metadata.
alter table public.family_location_authorizations
  add column if not exists is_paused boolean not null default false,
  add column if not exists paused_at timestamptz,
  add column if not exists resumed_at timestamptz,
  add column if not exists paused_by uuid references public.profiles (user_id) on delete set null;

alter table public.family_location_authorizations
  drop constraint if exists family_location_auth_pause_consistency;

alter table public.family_location_authorizations
  add constraint family_location_auth_pause_consistency
  check (
    (not is_paused and paused_at is null)
    or (is_paused and paused_at is not null)
  );

create index if not exists idx_family_auth_subject_active_unpaused
  on public.family_location_authorizations (subject_user_id, status, is_paused);

-- 2. Parent/organizer-only RPC to pause or resume receiving a child's Family
--    location updates without altering Family membership, consent, Family chat,
--    normal chat location sharing, or native route recording.
create or replace function public.set_family_member_location_paused(
  p_membership_id uuid,
  p_paused boolean
)
returns table (
  membership_id uuid,
  is_location_paused boolean,
  location_paused_at timestamptz,
  location_resumed_at timestamptz
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
  v_now timestamptz;
  v_membership public.family_memberships%rowtype;
  v_auth public.family_location_authorizations%rowtype;
  v_locked_auth public.family_location_authorizations%rowtype;
  v_found_auth boolean := false;
begin
  if v_caller_id is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'A verified account with a completed profile is required to manage Family location sharing.';
  end if;

  if p_membership_id is null or p_paused is null then
    raise exception using
      errcode = '22023',
      message = 'A valid Family membership ID and pause flag are required.';
  end if;

  select m.*
  into v_membership
  from public.family_memberships as m
  where m.id = p_membership_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Family membership not found.';
  end if;

  -- Strict server-side organizer ownership check: child/member or third party cannot pause/resume.
  if v_membership.organizer_user_id <> v_caller_id then
    raise exception using
      errcode = '42501',
      message = 'Only the Family organizer can pause or resume a member''s Family location.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('family_membership:' || v_membership.id::text, 0)
  );

  select m.*
  into v_membership
  from public.family_memberships as m
  where m.id = p_membership_id
  for update;

  if not found or v_membership.status <> 'active' then
    raise exception using
      errcode = 'P0001',
      message = 'This Family membership is no longer active.';
  end if;

  -- Lock all active Family authorization rows for this subject in ascending a.id order
  -- (matching publish_family_live_location and remove_family_member) before changing
  -- pause state or conditionally purging coordinates.
  for v_locked_auth in
    select a.*
    from public.family_location_authorizations as a
    where a.subject_user_id = v_membership.member_user_id
      and a.status = 'active'
    order by a.id asc
    for update of a
  loop
    if v_locked_auth.membership_id = v_membership.id
       and v_locked_auth.viewer_user_id = v_caller_id then
      v_auth := v_locked_auth;
      v_found_auth := true;
    end if;
  end loop;

  if not v_found_auth then
    raise exception using
      errcode = '42501',
      message = 'No active Family location authorization found for this member.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  if p_paused then
    update public.family_location_authorizations as a
    set is_paused = true,
        paused_at = coalesce(a.paused_at, v_now),
        paused_by = v_caller_id
    where a.id = v_auth.id
    returning * into v_auth;

    -- Purge stored coordinates if the member now has zero active unpaused Family viewers.
    if not exists (
      select 1
      from public.family_location_authorizations as remaining
      join public.family_memberships as rm on rm.id = remaining.membership_id
      where remaining.subject_user_id = v_membership.member_user_id
        and remaining.status = 'active'
        and rm.status = 'active'
        and not remaining.is_paused
    ) then
      delete from public.family_live_locations as l
      where l.user_id = v_membership.member_user_id;
    end if;
  else
    -- On resume, anchor resumed_at = v_now after locks so any pre-resume sample is excluded
    -- server-side until the member's device publishes a fresh GPS update >= v_now.
    update public.family_location_authorizations as a
    set is_paused = false,
        paused_at = null,
        paused_by = null,
        resumed_at = case
          when a.is_paused then v_now
          else coalesce(a.resumed_at, v_now)
        end
    where a.id = v_auth.id
    returning * into v_auth;
  end if;

  perform public.emit_family_invalidation(
    'family_location_pause_changed',
    v_membership.invitation_id,
    v_membership.organizer_user_id,
    v_membership.member_user_id
  );

  return query
  select
    v_membership.id as membership_id,
    v_auth.is_paused as is_location_paused,
    v_auth.paused_at as location_paused_at,
    v_auth.resumed_at as location_resumed_at;
end;
$$;

revoke all on function public.set_family_member_location_paused(uuid, boolean) from public, anon;
grant execute on function public.set_family_member_location_paused(uuid, boolean) to authenticated;

-- 3. Update list_family_memberships to expose pause metadata to participants.
drop function if exists public.list_family_memberships();

create or replace function public.list_family_memberships()
returns table (
  membership_id uuid,
  group_id uuid,
  group_name text,
  my_role text,
  peer_user_id uuid,
  peer_username text,
  peer_display_name text,
  can_view_peer_location boolean,
  is_sharing_with_peer boolean,
  joined_at timestamptz,
  consent_version text,
  consent_accepted_at timestamptz,
  is_location_paused boolean,
  location_paused_at timestamptz,
  location_resumed_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
begin
  if v_caller_id is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'A verified account with a completed profile is required to list Family memberships.';
  end if;

  return query
  select
    m.id as membership_id,
    m.group_id,
    g.name as group_name,
    case when m.organizer_user_id = v_caller_id then 'organizer'::text else 'member'::text end as my_role,
    peer_profile.user_id as peer_user_id,
    peer_profile.username as peer_username,
    peer_profile.display_name as peer_display_name,
    (
      a.id is not null
      and a.status = 'active'
      and a.viewer_user_id = v_caller_id
      and a.subject_user_id = peer_profile.user_id
    ) as can_view_peer_location,
    (
      a.id is not null
      and a.status = 'active'
      and a.viewer_user_id = peer_profile.user_id
      and a.subject_user_id = v_caller_id
    ) as is_sharing_with_peer,
    m.joined_at,
    c.consent_version,
    c.accepted_at as consent_accepted_at,
    coalesce(a.is_paused, false) as is_location_paused,
    a.paused_at as location_paused_at,
    a.resumed_at as location_resumed_at
  from public.family_memberships as m
  join public.family_groups as g on g.id = m.group_id
  join public.profiles as peer_profile
    on peer_profile.user_id = case
      when m.organizer_user_id = v_caller_id then m.member_user_id
      else m.organizer_user_id
    end
  left join public.family_location_authorizations as a
    on a.membership_id = m.id
   and a.status = 'active'
  left join public.family_consent_records as c
    on c.membership_id = m.id
  where m.status = 'active'
    and (m.organizer_user_id = v_caller_id or m.member_user_id = v_caller_id)
  order by m.joined_at desc, m.id desc;
end;
$$;

revoke all on function public.list_family_memberships() from public, anon;
grant execute on function public.list_family_memberships() to authenticated;

-- 4. Update remove_family_member cleanup condition to ignore paused authorizations
--    when deciding whether to purge stored Family coordinates.
create or replace function public.remove_family_member(p_membership_id uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
  v_now timestamptz;
  v_membership public.family_memberships%rowtype;
  v_locked_auth record;
begin
  if v_caller_id is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'A verified account with a completed profile is required to revoke Family access.';
  end if;

  if p_membership_id is null then
    raise exception using errcode = '22023', message = 'A valid membership ID is required.';
  end if;

  select m.*
  into v_membership
  from public.family_memberships as m
  where m.id = p_membership_id;

  if not found then
    return false;
  end if;

  if v_membership.organizer_user_id <> v_caller_id and v_membership.member_user_id <> v_caller_id then
    raise exception using errcode = '42501', message = 'You do not have permission to revoke this Family membership.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('family_membership:' || v_membership.id::text, 0)
  );

  select m.*
  into v_membership
  from public.family_memberships as m
  where m.id = p_membership_id
  for update;

  if not found or v_membership.status <> 'active' then
    return false;
  end if;

  -- Lock all active Family authorization rows for this subject in ascending a.id order
  -- so revocation, pause/resume, and GPS publishing serialize without deadlocks.
  for v_locked_auth in
    select a.id
    from public.family_location_authorizations as a
    where a.subject_user_id = v_membership.member_user_id
      and a.status = 'active'
    order by a.id asc
    for update of a
  loop
    null;
  end loop;

  v_now := pg_catalog.clock_timestamp();

  update public.family_memberships as m
  set status = 'revoked',
      revoked_at = v_now,
      revoked_by = v_caller_id,
      updated_at = v_now
  where m.id = v_membership.id;

  update public.family_location_authorizations as a
  set status = 'revoked',
      revoked_at = v_now,
      revoked_by = v_caller_id
  where a.membership_id = v_membership.id
    and a.status = 'active';

  if not exists (
    select 1
    from public.family_location_authorizations as remaining
    join public.family_memberships as rm on rm.id = remaining.membership_id
    where remaining.subject_user_id = v_membership.member_user_id
      and remaining.status = 'active'
      and rm.status = 'active'
      and not remaining.is_paused
  ) then
    delete from public.family_live_locations as l
    where l.user_id = v_membership.member_user_id;
  end if;

  perform public.emit_family_invalidation(
    'family_membership_revoked',
    v_membership.invitation_id,
    v_membership.organizer_user_id,
    v_membership.member_user_id
  );

  return true;
end;
$$;

revoke all on function public.remove_family_member(uuid) from public, anon;
grant execute on function public.remove_family_member(uuid) to authenticated;

-- 5. Update publish_family_live_location so paused-only Family subjects never
--    write coordinates to family_live_locations while avoiding spurious errors
--    if an upload races with a parent pause action.
create or replace function public.publish_family_live_location(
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
  v_caller_id uuid := (select auth.uid());
  v_now timestamptz;
  v_captured_at timestamptz;
  v_auth record;
  v_has_active_auth boolean := false;
  v_has_unpaused_auth boolean := false;
begin
  if v_caller_id is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'A verified account with a completed profile is required to publish Family location.';
  end if;

  if captured_at is null then
    raise exception using errcode = '22023', message = 'A valid captured_at timestamp is required.';
  end if;

  if latitude is null or not (latitude >= -90 and latitude <= 90) then
    raise exception using errcode = '23514', message = 'Latitude must be between -90 and 90.';
  end if;

  if longitude is null or not (longitude >= -180 and longitude <= 180) then
    raise exception using errcode = '23514', message = 'Longitude must be between -180 and 180.';
  end if;

  if accuracy_m is not null and not (accuracy_m >= 0 and accuracy_m <= 100000) then
    raise exception using errcode = '23514', message = 'Accuracy must be between 0 and 100000 meters.';
  end if;

  if heading is not null and not (heading >= 0 and heading <= 360) then
    raise exception using errcode = '23514', message = 'Heading must be between 0 and 360 degrees.';
  end if;

  if speed is not null and not (speed >= 0 and speed <= 1000) then
    raise exception using errcode = '23514', message = 'Speed must be between 0 and 1000 meters per second.';
  end if;

  -- Lock all active Family authorization rows for this subject in ascending a.id order
  -- BEFORE checking authorization/pause state or inserting coordinates. The row locks
  -- remain held until transaction commit/rollback, serializing against concurrent
  -- set_family_member_location_paused and remove_family_member transactions.
  for v_auth in
    select
      a.id,
      a.is_paused,
      (m.status = 'active') as membership_active
    from public.family_location_authorizations as a
    join public.family_memberships as m on m.id = a.membership_id
    where a.subject_user_id = v_caller_id
      and a.status = 'active'
    order by a.id asc
    for update of a
  loop
    if v_auth.membership_active then
      v_has_active_auth := true;
      if not v_auth.is_paused then
        v_has_unpaused_auth := true;
      end if;
    end if;
  end loop;

  if not v_has_active_auth then
    raise exception using
      errcode = '42501',
      message = 'No active Family sharing authorization found.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  if publish_family_live_location.captured_at > v_now + interval '2 minutes' then
    raise exception using
      errcode = '22023',
      message = 'Coordinate captured_at timestamp cannot be more than 2 minutes in the future.';
  end if;

  -- If every active organizer authorization for this member is currently paused,
  -- do not store or expose coordinates.
  if not v_has_unpaused_auth then
    return v_now;
  end if;

  v_captured_at := publish_family_live_location.captured_at;

  insert into public.family_live_locations (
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
    v_caller_id,
    publish_family_live_location.latitude,
    publish_family_live_location.longitude,
    publish_family_live_location.accuracy_m,
    publish_family_live_location.heading,
    publish_family_live_location.speed,
    v_captured_at,
    v_now
  )
  on conflict on constraint family_live_locations_pkey do update
    set latitude = excluded.latitude,
        longitude = excluded.longitude,
        accuracy_m = excluded.accuracy_m,
        heading = excluded.heading,
        speed = excluded.speed,
        captured_at = excluded.captured_at,
        updated_at = excluded.updated_at
    where excluded.captured_at >= public.family_live_locations.captured_at;

  return v_now;
end;
$$;

revoke all on function public.publish_family_live_location(
  double precision, double precision, double precision, double precision, double precision, timestamptz
) from public, anon;
grant execute on function public.publish_family_live_location(
  double precision, double precision, double precision, double precision, double precision, timestamptz
) to authenticated;

-- 6. Update get_family_member_location to enforce pause state & post-resume
--    freshness strictly inside PostgreSQL.
drop function if exists public.get_family_member_location(uuid);

create or replace function public.get_family_member_location(p_subject_user_id uuid)
returns table (
  subject_user_id uuid,
  subject_username text,
  subject_display_name text,
  latitude double precision,
  longitude double precision,
  accuracy_m double precision,
  heading double precision,
  speed double precision,
  captured_at timestamptz,
  updated_at timestamptz,
  peer_last_seen_at timestamptz,
  server_now timestamptz,
  is_location_paused boolean,
  location_paused_at timestamptz,
  location_resumed_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_auth record;
begin
  if v_caller_id is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'A verified account with a completed profile is required to view Family locations.';
  end if;

  if p_subject_user_id is null then
    raise exception using errcode = '22023', message = 'Target Family member user ID is required.';
  end if;

  -- Strict ONE-WAY server-side authorization lookup with pause & resume window metadata.
  select
    a.is_paused,
    a.paused_at,
    a.resumed_at,
    m.joined_at
  into v_auth
  from public.family_location_authorizations as a
  join public.family_memberships as m on m.id = a.membership_id
  where a.viewer_user_id = v_caller_id
    and a.subject_user_id = p_subject_user_id
    and a.status = 'active'
    and m.status = 'active'
  order by m.joined_at desc, m.id desc
  limit 1;

  if not found then
    raise exception using
      errcode = '42501',
      message = 'You are not authorized to view this Family member''s location.';
  end if;

  return query
  select
    p.user_id as subject_user_id,
    p.username as subject_username,
    p.display_name as subject_display_name,
    case
      when not v_auth.is_paused
       and l.captured_at is not null
       and l.captured_at >= coalesce(v_auth.resumed_at, v_auth.joined_at)
      then l.latitude
      else null::double precision
    end as latitude,
    case
      when not v_auth.is_paused
       and l.captured_at is not null
       and l.captured_at >= coalesce(v_auth.resumed_at, v_auth.joined_at)
      then l.longitude
      else null::double precision
    end as longitude,
    case
      when not v_auth.is_paused
       and l.captured_at is not null
       and l.captured_at >= coalesce(v_auth.resumed_at, v_auth.joined_at)
      then l.accuracy_m
      else null::double precision
    end as accuracy_m,
    case
      when not v_auth.is_paused
       and l.captured_at is not null
       and l.captured_at >= coalesce(v_auth.resumed_at, v_auth.joined_at)
      then l.heading
      else null::double precision
    end as heading,
    case
      when not v_auth.is_paused
       and l.captured_at is not null
       and l.captured_at >= coalesce(v_auth.resumed_at, v_auth.joined_at)
      then l.speed
      else null::double precision
    end as speed,
    case
      when not v_auth.is_paused
       and l.captured_at is not null
       and l.captured_at >= coalesce(v_auth.resumed_at, v_auth.joined_at)
      then l.captured_at
      else null::timestamptz
    end as captured_at,
    case
      when not v_auth.is_paused
       and l.captured_at is not null
       and l.captured_at >= coalesce(v_auth.resumed_at, v_auth.joined_at)
      then l.updated_at
      else null::timestamptz
    end as updated_at,
    up.last_seen_at as peer_last_seen_at,
    v_now as server_now,
    v_auth.is_paused as is_location_paused,
    v_auth.paused_at as location_paused_at,
    v_auth.resumed_at as location_resumed_at
  from public.profiles as p
  left join public.family_live_locations as l
    on l.user_id = p.user_id
   and not v_auth.is_paused
   and l.captured_at >= coalesce(v_auth.resumed_at, v_auth.joined_at)
  left join public.user_presence as up
    on up.user_id = p.user_id
  where p.user_id = p_subject_user_id;
end;
$$;

revoke all on function public.get_family_member_location(uuid) from public, anon;
grant execute on function public.get_family_member_location(uuid) to authenticated;
