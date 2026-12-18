-- Fix PL/pgSQL output-column ambiguity in update_group_ride_roles.
-- The RETURNS TABLE output parameter ride_id conflicts with unqualified
-- group_ride_participants.ride_id references inside this function.

create or replace function public.update_group_ride_roles(
  p_ride_id uuid,
  p_sweep_user_id uuid default null,
  p_new_leader_user_id uuid default null,
  p_clear_sweep boolean default false
)
returns table (
  ride_id uuid,
  leader_user_id uuid,
  sweep_user_id uuid,
  updated_at timestamptz,
  participants jsonb,
  events jsonb,
  latest_event_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_ride public.group_rides%rowtype;
  v_effective_leader uuid;
  v_effective_sweep uuid;
  v_latest_event_id uuid;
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
      message = 'Only the active ride leader can manage ride roles.';
  end if;

  if v_ride.status not in ('lobby', 'active') then
    raise exception using
      errcode = 'P0001',
      message = 'Ride roles cannot be modified after a ride ends.';
  end if;

  v_effective_leader := coalesce(p_new_leader_user_id, v_ride.leader_user_id);

  if p_new_leader_user_id is not null and p_new_leader_user_id <> v_ride.leader_user_id then
    if not public._group_ride_is_active_participant(v_ride.id, p_new_leader_user_id) then
      raise exception using
        errcode = '23514',
        message = 'Selected new leader must be an active participant in this ride.';
    end if;

    update public.group_ride_participants as grp
    set role = 'rider', updated_at = v_now
    where grp.ride_id = v_ride.id
      and grp.user_id = v_ride.leader_user_id
      and grp.status = 'active';

    if v_ride.sweep_user_id = p_new_leader_user_id then
      update public.group_rides as gr
      set sweep_user_id = null, updated_at = v_now
      where gr.id = v_ride.id
      returning gr.* into v_ride;
    end if;

    update public.group_ride_participants as grp
    set role = 'leader', updated_at = v_now
    where grp.ride_id = v_ride.id
      and grp.user_id = p_new_leader_user_id
      and grp.status = 'active';

    update public.group_rides as gr
    set leader_user_id = p_new_leader_user_id, updated_at = v_now
    where gr.id = v_ride.id
    returning gr.* into v_ride;

    insert into public.group_ride_events (
      ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
    )
    values (
      v_ride.id, v_caller_id, p_new_leader_user_id, 'leader_changed',
      pg_catalog.jsonb_build_object('previous_leader_user_id', v_caller_id), v_now
    )
    returning id into v_latest_event_id;
  end if;

  if coalesce(p_clear_sweep, false) then
    if v_ride.sweep_user_id is not null then
      update public.group_ride_participants as grp
      set role = 'rider', updated_at = v_now
      where grp.ride_id = v_ride.id
        and grp.status = 'active'
        and grp.role = 'sweep';

      update public.group_rides as gr
      set sweep_user_id = null, updated_at = v_now
      where gr.id = v_ride.id
      returning gr.* into v_ride;

      insert into public.group_ride_events (
        ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
      )
      values (v_ride.id, v_caller_id, null, 'sweep_changed', '{}'::jsonb, v_now)
      returning id into v_latest_event_id;
    end if;
  elsif p_sweep_user_id is not null then
    if not public._group_ride_is_active_participant(v_ride.id, p_sweep_user_id) then
      raise exception using
        errcode = '23514',
        message = 'Sweep rider must be an active participant in this ride.';
    end if;
    if p_sweep_user_id = v_effective_leader then
      raise exception using
        errcode = '23514',
        message = 'The ride leader cannot also be assigned as sweep.';
    end if;

    v_effective_sweep := p_sweep_user_id;
    if v_ride.sweep_user_id is distinct from v_effective_sweep then
      update public.group_ride_participants as grp
      set role = 'rider', updated_at = v_now
      where grp.ride_id = v_ride.id
        and grp.status = 'active'
        and grp.role = 'sweep';

      update public.group_ride_participants as grp
      set role = 'sweep', updated_at = v_now
      where grp.ride_id = v_ride.id
        and grp.user_id = v_effective_sweep
        and grp.status = 'active';

      update public.group_rides as gr
      set sweep_user_id = v_effective_sweep, updated_at = v_now
      where gr.id = v_ride.id
      returning gr.* into v_ride;

      insert into public.group_ride_events (
        ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
      )
      values (v_ride.id, v_caller_id, v_effective_sweep, 'sweep_changed', '{}'::jsonb, v_now)
      returning id into v_latest_event_id;
    end if;
  end if;

  perform public._group_ride_emit_invalidation('role_updated', v_ride.id);

  return query
  select
    v_ride.id,
    v_ride.leader_user_id,
    v_ride.sweep_user_id,
    v_ride.updated_at,
    public._group_ride_participants_json(v_ride.id),
    public._group_ride_events_json(v_ride.id, 20),
    v_latest_event_id;
end;
$$;

revoke all on function public.update_group_ride_roles(uuid, uuid, uuid, boolean) from public, anon;
grant execute on function public.update_group_ride_roles(uuid, uuid, uuid, boolean) to authenticated;
