-- Fix PL/pgSQL RETURNS TABLE output-column ambiguity (ERROR 42702) in Group Ride RPCs
-- introduced by 20261219000000_group_ride_joining_qr_and_credentials.sql.
--
-- Affected functions where unqualified table column references conflict with RETURNS TABLE
-- output variable names (ride_id, status):
--   1. public.update_group_ride_credentials(uuid, text, text)  [ride_id in UPDATE group_ride_join_requests]
--   2. public.end_group_ride(uuid)                             [ride_id, status in UPDATE group_ride_join_requests & group_ride_friend_invitations]
--   3. public.leave_group_ride(uuid)                           [ride_id in UPDATE group_ride_join_requests & group_ride_friend_invitations]
--   4. public.remove_group_ride_participant(uuid, uuid)        [ride_id in DELETE group_ride_location_latest]
--
-- Forward-only migration: never modifies previously applied migration history.
-- Preserves exact signatures, return types, SECURITY DEFINER, SET search_path = '',
-- authorization checks, validation, password hashing, event logging, realtime invalidation,
-- and execute grants/revokes.

create or replace function public.update_group_ride_credentials(
  p_ride_id uuid,
  p_group_password text,
  p_group_username text default null
)
returns table (
  ride_id uuid,
  group_username text,
  has_password boolean,
  password_updated_at timestamptz,
  invalidated_request_count integer,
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
  v_next_username text;
  v_next_hash text;
  v_invalidated_count integer := 0;
  v_affected_requesters uuid[];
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

  if v_ride.leader_user_id <> v_caller_id or not public._group_ride_is_active_participant(v_ride.id, v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'Only the active ride leader can update Group Ride credentials.';
  end if;

  if v_ride.status not in ('lobby', 'active') then
    raise exception using
      errcode = 'P0001',
      message = 'Credentials cannot be modified after a ride ends.';
  end if;

  if nullif(pg_catalog.btrim(coalesce(p_group_username, '')), '') is not null then
    v_next_username := public._group_ride_normalize_username(p_group_username);
    if v_next_username is distinct from v_ride.group_username then
      perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('gr_uname:' || v_next_username));
      if exists (
        select 1
        from public.group_rides as gr
        where gr.group_username = v_next_username
          and gr.status in ('lobby', 'active')
          and gr.id <> v_ride.id
      ) then
        raise exception using
          errcode = '23505',
          message = 'That Group Username is already in use by another active ride.';
      end if;
    end if;
  else
    v_next_username := v_ride.group_username;
  end if;

  if v_next_username is null then
    raise exception using
      errcode = '23514',
      message = 'Set a Group Username before saving Group Ride credentials.';
  end if;

  v_next_hash := public._group_ride_hash_password(p_group_password);

  -- Changing the group password immediately invalidates stale pending credential join requests.
  select coalesce(pg_catalog.array_agg(jr.requester_user_id), array[]::uuid[])
  into v_affected_requesters
  from public.group_ride_join_requests as jr
  where jr.ride_id = v_ride.id
    and jr.status = 'pending'
    and jr.join_method = 'credentials';

  update public.group_ride_join_requests as jr
  set
    status = 'invalidated',
    reviewed_by = v_caller_id,
    reviewed_at = v_now,
    updated_at = v_now
  where jr.ride_id = v_ride.id
    and jr.status = 'pending'
    and jr.join_method = 'credentials';

  get diagnostics v_invalidated_count = row_count;

  update public.group_rides as gr
  set
    group_username = v_next_username,
    group_password_hash = v_next_hash,
    password_updated_at = v_now,
    allow_credential_joining = true,
    updated_at = v_now
  where gr.id = v_ride.id
  returning gr.* into v_ride;

  insert into public.group_ride_events (
    ride_id, actor_user_id, event_type, metadata, created_at
  )
  values (
    v_ride.id,
    v_caller_id,
    'password_changed',
    pg_catalog.jsonb_build_object('invalidated_requests', v_invalidated_count),
    v_now
  )
  returning id into v_event_id;

  perform public._group_ride_emit_invalidation('ride_updated', v_ride.id, v_affected_requesters);

  return query
  select
    v_ride.id,
    v_ride.group_username,
    true,
    v_ride.password_updated_at,
    v_invalidated_count,
    v_event_id;
end;
$$;

revoke all on function public.update_group_ride_credentials(uuid, text, text) from public, anon;
grant execute on function public.update_group_ride_credentials(uuid, text, text) to authenticated;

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
  v_notify_ids uuid[];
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

  select coalesce(pg_catalog.array_agg(uid), array[]::uuid[])
  into v_notify_ids
  from (
    select grp.user_id as uid
    from public.group_ride_participants as grp
    where grp.ride_id = v_ride.id and grp.status = 'active'
    union
    select jr.requester_user_id as uid
    from public.group_ride_join_requests as jr
    where jr.ride_id = v_ride.id and jr.status = 'pending'
    union
    select fi.invited_user_id as uid
    from public.group_ride_friend_invitations as fi
    where fi.ride_id = v_ride.id and fi.status = 'pending'
  ) as affected;

  update public.group_rides as gr
  set
    status = v_next_status,
    ended_at = v_now,
    updated_at = v_now
  where gr.id = v_ride.id
  returning gr.* into v_ride;

  update public.group_ride_join_requests as jr
  set status = 'invalidated', updated_at = v_now
  where jr.ride_id = v_ride.id and jr.status = 'pending';

  update public.group_ride_friend_invitations as fi
  set status = 'expired', responded_at = v_now, updated_at = v_now
  where fi.ride_id = v_ride.id and fi.status = 'pending';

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

  perform public._group_ride_emit_invalidation('ride_updated', v_ride.id, v_notify_ids);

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
  v_extra_notify uuid[];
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

  update public.group_ride_participants as grp
  set
    status = 'left',
    role = case when grp.role = 'sweep' then 'rider' else grp.role end,
    left_at = v_now,
    updated_at = v_now
  where grp.id = v_participant.id;

  if v_ride.sweep_user_id = v_caller_id then
    update public.group_rides as gr
    set
      sweep_user_id = null,
      updated_at = v_now
    where gr.id = v_ride.id
    returning gr.* into v_ride;

    insert into public.group_ride_events (
      ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
    )
    values (
      v_ride.id, v_caller_id, null, 'sweep_changed',
      pg_catalog.jsonb_build_object('previous_sweep_user_id', v_caller_id, 'reason', 'participant_left'),
      v_now
    );
  end if;

  insert into public.group_ride_events (
    ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
  )
  values (
    v_ride.id, v_caller_id, v_caller_id, 'participant_left', '{}'::jsonb, v_now
  )
  returning id into v_event_id;

  v_extra_notify := array[v_caller_id];

  if v_ride.leader_user_id = v_caller_id and v_other_active_count = 0 then
    select coalesce(pg_catalog.array_agg(uid), array[]::uuid[]) || array[v_caller_id]
    into v_extra_notify
    from (
      select jr.requester_user_id as uid
      from public.group_ride_join_requests as jr
      where jr.ride_id = v_ride.id and jr.status = 'pending'
      union
      select fi.invited_user_id as uid
      from public.group_ride_friend_invitations as fi
      where fi.ride_id = v_ride.id and fi.status = 'pending'
    ) as sub;

    update public.group_rides as gr
    set
      status = case when gr.status = 'active' then 'completed' else 'cancelled' end,
      ended_at = v_now,
      updated_at = v_now
    where gr.id = v_ride.id
    returning gr.* into v_ride;

    update public.group_ride_join_requests as jr
    set status = 'invalidated', updated_at = v_now
    where jr.ride_id = v_ride.id and jr.status = 'pending';

    update public.group_ride_friend_invitations as fi
    set status = 'expired', responded_at = v_now, updated_at = v_now
    where fi.ride_id = v_ride.id and fi.status = 'pending';

    insert into public.group_ride_events (
      ride_id, actor_user_id, event_type, metadata, created_at
    )
    values (
      v_ride.id,
      v_caller_id,
      case when v_ride.status = 'completed' then 'ride_ended' else 'ride_cancelled' end,
      pg_catalog.jsonb_build_object('reason', 'sole_leader_left'),
      v_now
    );
  end if;

  perform public._group_ride_emit_invalidation('participant_left', v_ride.id, v_extra_notify);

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

create or replace function public.remove_group_ride_participant(
  p_ride_id uuid,
  p_target_user_id uuid
)
returns table (
  ride_id uuid,
  removed_user_id uuid,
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
  v_target public.group_ride_participants%rowtype;
  v_event_id uuid;
begin
  v_caller_id := public._group_ride_assert_verified_user();
  if p_ride_id is null or p_target_user_id is null then
    raise exception using errcode = '23514', message = 'Ride ID and participant user ID are required.';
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
      message = 'Only the active ride leader can remove participants.';
  end if;

  if v_ride.status not in ('lobby', 'active') then
    raise exception using
      errcode = 'P0001',
      message = 'Participants cannot be removed after a ride ends.';
  end if;

  if p_target_user_id = v_ride.leader_user_id then
    raise exception using
      errcode = '23514',
      message = 'The ride leader cannot remove themselves. Transfer leadership first or end the ride.';
  end if;

  select * into v_target
  from public.group_ride_participants as grp
  where grp.ride_id = v_ride.id
    and grp.user_id = p_target_user_id
    and grp.status = 'active'
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'That rider is not currently an active participant in this Group Ride.';
  end if;

  update public.group_ride_participants as grp
  set
    status = 'removed',
    role = 'rider',
    left_at = v_now,
    updated_at = v_now
  where grp.id = v_target.id;

  if v_ride.sweep_user_id = p_target_user_id then
    update public.group_rides as gr
    set sweep_user_id = null, updated_at = v_now
    where gr.id = v_ride.id;
  end if;

  delete from public.group_ride_location_latest as grl
  where grl.ride_id = v_ride.id
    and grl.user_id = p_target_user_id;

  insert into public.group_ride_events (
    ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
  )
  values (
    v_ride.id, v_caller_id, p_target_user_id, 'participant_removed', '{}'::jsonb, v_now
  )
  returning id into v_event_id;

  perform public._group_ride_emit_invalidation('participant_left', v_ride.id, array[p_target_user_id]);

  return query select v_ride.id, p_target_user_id, v_event_id;
end;
$$;

revoke all on function public.remove_group_ride_participant(uuid, uuid) from public, anon;
grant execute on function public.remove_group_ride_participant(uuid, uuid) to authenticated;
