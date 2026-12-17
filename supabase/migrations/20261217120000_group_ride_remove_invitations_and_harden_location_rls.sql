-- ChaTrack Group Ride — Phase 2 Security Corrections & Invitation Removal
-- Forward hardening migration preserving committed schema history while:
--   1. Removing all invitation-link / token / code / QR database structures and RPCs.
--   2. Updating group_rides.joining_policy away from 'invitation-only' to 'restricted'.
--   3. Enforcing the 20-participant cap at the table/trigger level with per-ride advisory locks.
--   4. Hardening group_ride_location_latest SELECT RLS so coordinates are only readable
--      by verified active participants while the parent ride's status is 'active'.
-- Preserves Friends, Private Chat, Family Safety, and solo Route Tracker cleanly.

-- ============================================================================
-- 1. Drop Invitation RPCs & Helpers
-- ============================================================================

drop function if exists public.create_group_ride_invitation(uuid, integer, integer, text);
drop function if exists public.redeem_group_ride_invitation(text);
drop function if exists public.revoke_group_ride_invitation(uuid);
drop function if exists public.list_group_ride_invitations(uuid);

drop function if exists public._group_ride_sha256_hex(text);
drop function if exists public._group_ride_normalize_code(text);
drop function if exists public._group_ride_generate_manual_code();

-- ============================================================================
-- 2. Remove Invitation Columns, Tables, and Obsolete Event Types
-- ============================================================================

alter table public.group_ride_participants
  drop column if exists invitation_id;

drop policy if exists group_ride_redemptions_no_direct_select on public.group_ride_invitation_redemptions;
drop policy if exists group_ride_invitations_no_direct_select on public.group_ride_invitations;

drop table if exists public.group_ride_invitation_redemptions;
drop table if exists public.group_ride_invitations;

delete from public.group_ride_events
where event_type in ('invitation_created', 'invitation_revoked');

alter table public.group_ride_events
  drop constraint if exists group_ride_events_type_valid;

alter table public.group_ride_events
  add constraint group_ride_events_type_valid
  check (
    event_type in (
      'ride_created',
      'participant_joined',
      'participant_left',
      'participant_removed',
      'ride_started',
      'ride_ended',
      'ride_cancelled',
      'leader_changed',
      'sweep_changed',
      'fuel_requested',
      'break_requested',
      'help_requested',
      'sos_requested'
    )
  );

-- ============================================================================
-- 3. Update Joining Policy Away From Invitation-Link Mechanism
-- ============================================================================

alter table public.group_rides
  drop constraint if exists group_rides_joining_policy_valid;

update public.group_rides
set joining_policy = 'restricted'
where joining_policy is distinct from 'restricted';

alter table public.group_rides
  alter column joining_policy set default 'restricted';

alter table public.group_rides
  add constraint group_rides_joining_policy_valid
  check (joining_policy = 'restricted');

-- ============================================================================
-- 4. Database-Level 20-Participant Cap Trigger (Transactional & Race-Safe)
-- ============================================================================

create or replace function public._group_ride_enforce_participant_cap()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_max_participants integer;
  v_active_count integer;
begin
  if new.status <> 'active' then
    return new;
  end if;

  -- Skip recount if an already-active row stays active in the same ride.
  if tg_op = 'UPDATE'
     and old.status = 'active'
     and old.ride_id = new.ride_id then
    return new;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('group_ride:' || new.ride_id::text)
  );

  select gr.max_participants
  into v_max_participants
  from public.group_rides as gr
  where gr.id = new.ride_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Group Ride could not be found.';
  end if;

  select count(*)::integer
  into v_active_count
  from public.group_ride_participants as grp
  where grp.ride_id = new.ride_id
    and grp.status = 'active'
    and grp.id is distinct from new.id;

  if v_active_count >= least(coalesce(v_max_participants, 20), 20) then
    raise exception using
      errcode = 'P0001',
      message = 'This Group Ride is full (maximum 20 participants including the leader).';
  end if;

  return new;
end;
$$;

revoke all on function public._group_ride_enforce_participant_cap() from public, anon, authenticated;

drop trigger if exists group_ride_participants_enforce_cap on public.group_ride_participants;
create trigger group_ride_participants_enforce_cap
  before insert or update on public.group_ride_participants
  for each row
  execute function public._group_ride_enforce_participant_cap();

-- ============================================================================
-- 5. Update Lifecycle RPCs to Remove References to group_ride_invitations
-- ============================================================================

create or replace function public.create_group_ride(
  p_name text,
  p_transport_category text,
  p_destination text default null,
  p_description text default null
)
returns table (
  ride_id uuid,
  name text,
  destination text,
  description text,
  transport_category text,
  status text,
  joining_policy text,
  max_participants integer,
  owner_user_id uuid,
  leader_user_id uuid,
  sweep_user_id uuid,
  created_at timestamptz,
  started_at timestamptz,
  ended_at timestamptz,
  updated_at timestamptz,
  participants jsonb,
  events jsonb
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_name text;
  v_destination text;
  v_description text;
  v_ride public.group_rides%rowtype;
begin
  v_caller_id := public._group_ride_assert_verified_user();

  v_name := pg_catalog.btrim(coalesce(p_name, ''), E' \t\r\n');
  if pg_catalog.char_length(v_name) < 3 or pg_catalog.char_length(v_name) > 80 then
    raise exception using
      errcode = '23514',
      message = 'Ride name must be between 3 and 80 characters.';
  end if;

  if p_transport_category is null or p_transport_category not in ('motorcycle', 'car', 'bicycle', 'walking') then
    raise exception using
      errcode = '23514',
      message = 'Select a supported transport category (motorcycle, car, bicycle, or walking).';
  end if;

  v_destination := nullif(pg_catalog.btrim(coalesce(p_destination, ''), E' \t\r\n'), '');
  if v_destination is not null and pg_catalog.char_length(v_destination) > 120 then
    raise exception using
      errcode = '23514',
      message = 'Destination must be 120 characters or fewer.';
  end if;

  v_description := nullif(pg_catalog.btrim(coalesce(p_description, ''), E' \t\r\n'), '');
  if v_description is not null and pg_catalog.char_length(v_description) > 280 then
    raise exception using
      errcode = '23514',
      message = 'Description must be 280 characters or fewer.';
  end if;

  insert into public.group_rides (
    name,
    destination,
    description,
    transport_category,
    owner_user_id,
    leader_user_id,
    sweep_user_id,
    max_participants,
    joining_policy,
    status,
    created_at,
    updated_at
  )
  values (
    v_name,
    v_destination,
    v_description,
    p_transport_category,
    v_caller_id,
    v_caller_id,
    null,
    20,
    'restricted',
    'lobby',
    v_now,
    v_now
  )
  returning * into v_ride;

  insert into public.group_ride_participants (
    ride_id,
    user_id,
    role,
    transport_category,
    status,
    readiness,
    joined_at,
    last_active_at,
    created_at,
    updated_at
  )
  values (
    v_ride.id,
    v_caller_id,
    'leader',
    v_ride.transport_category,
    'active',
    'ready',
    v_now,
    v_now,
    v_now,
    v_now
  );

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
    'ride_created',
    pg_catalog.jsonb_build_object('transport_category', v_ride.transport_category),
    v_now
  );

  perform public._group_ride_emit_invalidation('ride_updated', v_ride.id);

  return query
  select
    v_ride.id,
    v_ride.name,
    v_ride.destination,
    v_ride.description,
    v_ride.transport_category,
    v_ride.status,
    v_ride.joining_policy,
    v_ride.max_participants,
    v_ride.owner_user_id,
    v_ride.leader_user_id,
    v_ride.sweep_user_id,
    v_ride.created_at,
    v_ride.started_at,
    v_ride.ended_at,
    v_ride.updated_at,
    public._group_ride_participants_json(v_ride.id),
    public._group_ride_events_json(v_ride.id, 20);
end;
$$;

revoke all on function public.create_group_ride(text, text, text, text) from public, anon;
grant execute on function public.create_group_ride(text, text, text, text) to authenticated;

create or replace function public.end_group_ride(
  p_ride_id uuid
)
returns table (
  ride_id uuid,
  status text,
  ended_at timestamptz,
  updated_at timestamptz,
  event_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_ride public.group_rides%rowtype;
  v_next_status text;
  v_event_type text;
  v_event_id uuid;
  v_member_ids uuid[];
begin
  v_caller_id := public._group_ride_assert_verified_user();
  if p_ride_id is null then
    raise exception using errcode = '23514', message = 'Ride ID is required.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('group_ride:' || p_ride_id::text));

  select * into v_ride
  from public.group_rides as gr
  where gr.id = p_ride_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Group Ride could not be found.';
  end if;

  if v_ride.leader_user_id <> v_caller_id or not public._group_ride_is_active_participant(v_ride.id, v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'Only the active ride leader can end the Group Ride.';
  end if;

  if v_ride.status not in ('lobby', 'active') then
    raise exception using
      errcode = 'P0001',
      message = 'This Group Ride is already completed or cancelled.';
  end if;

  v_next_status := case when v_ride.status = 'active' then 'completed' else 'cancelled' end;
  v_event_type := case when v_ride.status = 'active' then 'ride_ended' else 'ride_cancelled' end;

  select coalesce(pg_catalog.array_agg(grp.user_id), array[]::uuid[])
  into v_member_ids
  from public.group_ride_participants as grp
  where grp.ride_id = v_ride.id
    and grp.status = 'active';

  update public.group_rides
  set
    status = v_next_status,
    ended_at = v_now,
    updated_at = v_now
  where id = v_ride.id
  returning * into v_ride;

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
    '{}'::jsonb,
    v_now
  )
  returning id into v_event_id;

  perform public._group_ride_emit_invalidation('ride_updated', v_ride.id, v_member_ids);

  return query
  select
    v_ride.id,
    v_ride.status,
    v_ride.ended_at,
    v_ride.updated_at,
    v_event_id;
end;
$$;

revoke all on function public.end_group_ride(uuid) from public, anon;
grant execute on function public.end_group_ride(uuid) to authenticated;

create or replace function public.leave_group_ride(
  p_ride_id uuid
)
returns table (
  ride_id uuid,
  ride_status text,
  left_at timestamptz,
  event_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_ride public.group_rides%rowtype;
  v_participant public.group_ride_participants%rowtype;
  v_other_active_count integer;
  v_event_id uuid;
begin
  v_caller_id := public._group_ride_assert_verified_user();
  if p_ride_id is null then
    raise exception using errcode = '23514', message = 'Ride ID is required.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('group_ride:' || p_ride_id::text));

  select * into v_ride
  from public.group_rides as gr
  where gr.id = p_ride_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Group Ride could not be found.';
  end if;

  select * into v_participant
  from public.group_ride_participants as grp
  where grp.ride_id = v_ride.id
    and grp.user_id = v_caller_id
    and grp.status = 'active'
  for update;

  if not found then
    raise exception using
      errcode = '42501',
      message = 'You are not an active participant in this Group Ride.';
  end if;

  if v_ride.status not in ('lobby', 'active') then
    raise exception using
      errcode = 'P0001',
      message = 'This Group Ride has already ended.';
  end if;

  select count(*)::integer into v_other_active_count
  from public.group_ride_participants as grp
  where grp.ride_id = v_ride.id
    and grp.status = 'active'
    and grp.user_id <> v_caller_id;

  if v_ride.leader_user_id = v_caller_id and v_other_active_count > 0 then
    raise exception using
      errcode = 'P0001',
      message = 'Transfer ride leadership to another participant before leaving, or end the ride for everyone.';
  end if;

  update public.group_ride_participants
  set
    status = 'left',
    role = case when role = 'sweep' then 'rider' else role end,
    left_at = v_now,
    updated_at = v_now
  where id = v_participant.id;

  if v_ride.sweep_user_id = v_caller_id then
    update public.group_rides
    set
      sweep_user_id = null,
      updated_at = v_now
    where id = v_ride.id
    returning * into v_ride;

    insert into public.group_ride_events (
      ride_id,
      actor_user_id,
      target_user_id,
      event_type,
      metadata,
      created_at
    )
    values (
      v_ride.id,
      v_caller_id,
      null,
      'sweep_changed',
      pg_catalog.jsonb_build_object('previous_sweep_user_id', v_caller_id, 'reason', 'participant_left'),
      v_now
    );
  end if;

  insert into public.group_ride_events (
    ride_id,
    actor_user_id,
    target_user_id,
    event_type,
    metadata,
    created_at
  )
  values (
    v_ride.id,
    v_caller_id,
    v_caller_id,
    'participant_left',
    '{}'::jsonb,
    v_now
  )
  returning id into v_event_id;

  if v_ride.leader_user_id = v_caller_id and v_other_active_count = 0 then
    update public.group_rides
    set
      status = case when status = 'active' then 'completed' else 'cancelled' end,
      ended_at = v_now,
      updated_at = v_now
    where id = v_ride.id
    returning * into v_ride;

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
      case when v_ride.status = 'completed' then 'ride_ended' else 'ride_cancelled' end,
      pg_catalog.jsonb_build_object('reason', 'sole_leader_left'),
      v_now
    );
  end if;

  perform public._group_ride_emit_invalidation('participant_left', v_ride.id, array[v_caller_id]);

  return query
  select
    v_ride.id,
    v_ride.status,
    v_now,
    v_event_id;
end;
$$;

revoke all on function public.leave_group_ride(uuid) from public, anon;
grant execute on function public.leave_group_ride(uuid) to authenticated;

-- ============================================================================
-- 6. Safe RLS Policy Helpers & Group Ride Policy Corrections
-- ============================================================================

-- Keep the existing private two-argument membership helper strictly inaccessible
-- to ordinary clients; only trusted SECURITY DEFINER RPCs may call it internally.
revoke all on function public._group_ride_is_active_participant(uuid, uuid) from public, anon, authenticated;

-- Dedicated single-argument RLS policy helper: derives caller exclusively from
-- auth.uid(), verifies ChaTrack account verification + profile existence, and
-- confirms active participation in the target ride.
create or replace function public._group_ride_rls_is_active_participant(
  p_ride_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    p_ride_id is not null
    and (select auth.uid()) is not null
    and (select public.is_verified_profile_owner())
    and exists (
      select 1
      from public.profiles as p
      where p.user_id = (select auth.uid())
    )
    and exists (
      select 1
      from public.group_ride_participants as grp
      where grp.ride_id = p_ride_id
        and grp.user_id = (select auth.uid())
        and grp.status = 'active'
    );
$$;

revoke all on function public._group_ride_rls_is_active_participant(uuid) from public, anon;
grant execute on function public._group_ride_rls_is_active_participant(uuid) to authenticated;

-- Dedicated live-location RLS policy helper: enforces verified profile + active
-- participation AND requires the parent ride to currently be in 'active' status.
create or replace function public._group_ride_rls_can_read_locations(
  p_ride_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    p_ride_id is not null
    and (select auth.uid()) is not null
    and (select public.is_verified_profile_owner())
    and exists (
      select 1
      from public.profiles as p
      where p.user_id = (select auth.uid())
    )
    and exists (
      select 1
      from public.group_rides as gr
      where gr.id = p_ride_id
        and gr.status = 'active'
    )
    and exists (
      select 1
      from public.group_ride_participants as grp
      where grp.ride_id = p_ride_id
        and grp.user_id = (select auth.uid())
        and grp.status = 'active'
    );
$$;

revoke all on function public._group_ride_rls_can_read_locations(uuid) from public, anon;
grant execute on function public._group_ride_rls_can_read_locations(uuid) to authenticated;

-- Update all Group Ride RLS policies to use the safe dedicated policy helpers
-- (never exposing the two-argument helper or relaxing direct table grants).
drop policy if exists group_rides_participant_select on public.group_rides;
create policy group_rides_participant_select
  on public.group_rides
  for select
  to authenticated
  using (
    public._group_ride_rls_is_active_participant(id)
  );

drop policy if exists group_ride_participants_member_select on public.group_ride_participants;
create policy group_ride_participants_member_select
  on public.group_ride_participants
  for select
  to authenticated
  using (
    public._group_ride_rls_is_active_participant(ride_id)
  );

drop policy if exists group_ride_events_member_select on public.group_ride_events;
create policy group_ride_events_member_select
  on public.group_ride_events
  for select
  to authenticated
  using (
    public._group_ride_rls_is_active_participant(ride_id)
  );

drop policy if exists group_ride_location_latest_member_select on public.group_ride_location_latest;
create policy group_ride_location_latest_member_select
  on public.group_ride_location_latest
  for select
  to authenticated
  using (
    public._group_ride_rls_can_read_locations(ride_id)
  );

