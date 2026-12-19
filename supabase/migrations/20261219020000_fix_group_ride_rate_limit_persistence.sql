-- Fix Group Ride credential rate limiting persistence (transaction rollback bug).
--
-- Root cause:
--   In 20261219000000_group_ride_joining_qr_and_credentials.sql,
--   public.preview_group_ride_by_credentials and public.request_join_group_ride
--   called public._group_ride_log_join_attempt(..., false) and immediately
--   raised an exception (42501 / P0002). PostgreSQL rolled back the attempt log
--   insert whenever the exception propagated, preventing the rate limiter from
--   ever counting failed attempts.
--
-- Fix:
--   Return an empty result set on invalid credentials (or inactive/nonexistent
--   target rides) after logging the failed attempt, allowing the transaction to
--   commit and durably persist the failure row in group_ride_join_attempt_logs.
--   Preserve exact RPC signatures, return types, SECURITY DEFINER,
--   SET search_path = '', rate-limit thresholds (6 failed attempts in 5 min,
--   20 total attempts in 1 min), password verification, and execute grants.
--
-- Forward-only migration: never modifies previously applied migration history.

create index if not exists group_ride_join_attempt_logs_caller_time_idx
  on public.group_ride_join_attempt_logs (caller_user_id, created_at desc);

create or replace function public._group_ride_check_join_rate_limit(
  p_caller_id uuid,
  p_attempt_kind text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_recent_failures integer;
  v_recent_total integer;
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('gr_rl:' || p_caller_id::text)
  );

  delete from public.group_ride_join_attempt_logs as log
  where log.caller_user_id = p_caller_id
    and log.created_at < v_now - interval '1 hour';

  delete from public.group_ride_join_attempt_logs as log
  where log.id in (
    select stale.id
    from public.group_ride_join_attempt_logs as stale
    where stale.created_at < v_now - interval '1 hour'
    limit 50
    for update skip locked
  );

  select count(*)::integer into v_recent_failures
  from public.group_ride_join_attempt_logs as log
  where log.caller_user_id = p_caller_id
    and log.succeeded = false
    and log.created_at >= v_now - interval '5 minutes';

  if v_recent_failures >= 6 then
    raise exception using
      errcode = 'P0429',
      message = 'Too many failed Group Ride joining attempts. Please wait a few minutes before trying again.';
  end if;

  select count(*)::integer into v_recent_total
  from public.group_ride_join_attempt_logs as log
  where log.caller_user_id = p_caller_id
    and log.created_at >= v_now - interval '1 minute';

  if v_recent_total >= 20 then
    raise exception using
      errcode = 'P0429',
      message = 'Too many Group Ride lookup requests. Please wait a moment and try again.';
  end if;
end;
$$;

revoke all on function public._group_ride_check_join_rate_limit(uuid, text) from public, anon, authenticated;

create or replace function public.preview_group_ride_by_credentials(
  p_group_username text,
  p_group_password text
)
returns table (
  ride_id uuid,
  name text,
  destination text,
  transport_category text,
  status text,
  group_username text,
  leader_display_name text,
  leader_username text,
  participant_count integer,
  max_participants integer,
  caller_membership_status text,
  existing_request_status text,
  allow_credential_joining boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_username text;
  v_ride public.group_rides%rowtype;
begin
  v_caller_id := public._group_ride_assert_verified_user();
  perform public._group_ride_check_join_rate_limit(v_caller_id, 'credentials_preview');

  if nullif(pg_catalog.btrim(coalesce(p_group_username, '')), '') is null
     or p_group_password is null
     or pg_catalog.char_length(p_group_password) = 0 then
    raise exception using
      errcode = '23514',
      message = 'Enter both Group Username and Group Password.';
  end if;

  v_username := public._group_ride_normalize_username(p_group_username);

  select * into v_ride
  from public.group_rides as gr
  where gr.group_username = v_username
    and gr.status in ('lobby', 'active')
  limit 1;

  if not found
     or not v_ride.allow_credential_joining
     or not public._group_ride_verify_password(p_group_password, v_ride.group_password_hash) then
    perform public._group_ride_log_join_attempt(v_caller_id, 'credentials_preview', v_username, false);
    return;
  end if;

  perform public._group_ride_log_join_attempt(v_caller_id, 'credentials_preview', v_username, true);

  return query select * from public._group_ride_build_safe_preview(v_ride, v_caller_id);
end;
$$;

revoke all on function public.preview_group_ride_by_credentials(text, text) from public, anon;
grant execute on function public.preview_group_ride_by_credentials(text, text) to authenticated;

create or replace function public.request_join_group_ride(
  p_ride_id uuid,
  p_join_method text,
  p_secret text
)
returns table (
  request_id uuid,
  ride_id uuid,
  status text,
  join_method text,
  outcome text,
  event_id uuid,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_ride public.group_rides%rowtype;
  v_attempt_kind text := 'credentials_request';
  v_existing_part_status text;
  v_active_count integer;
  v_existing_req public.group_ride_join_requests%rowtype;
  v_new_req public.group_ride_join_requests%rowtype;
  v_event_id uuid;
begin
  v_caller_id := public._group_ride_assert_verified_user();

  if p_ride_id is null or p_join_method is distinct from 'credentials' then
    raise exception using errcode = '23514', message = 'Invalid Group Ride join request.';
  end if;

  perform public._group_ride_check_join_rate_limit(v_caller_id, v_attempt_kind);

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('group_ride:' || p_ride_id::text));

  select * into v_ride
  from public.group_rides as gr
  where gr.id = p_ride_id
  for update;

  if not found or v_ride.status not in ('lobby', 'active') then
    perform public._group_ride_log_join_attempt(v_caller_id, v_attempt_kind, p_ride_id::text, false);
    return;
  end if;

  if not v_ride.allow_credential_joining
     or not public._group_ride_verify_password(p_secret, v_ride.group_password_hash) then
    perform public._group_ride_log_join_attempt(v_caller_id, v_attempt_kind, v_ride.id::text, false);
    return;
  end if;

  perform public._group_ride_log_join_attempt(v_caller_id, v_attempt_kind, v_ride.id::text, true);

  select grp.status into v_existing_part_status
  from public.group_ride_participants as grp
  where grp.ride_id = v_ride.id
    and grp.user_id = v_caller_id
    and grp.status in ('active', 'removed')
  order by grp.created_at desc
  limit 1;

  if v_existing_part_status = 'active' then
    raise exception using errcode = '23505', message = 'You are already an active participant in this Group Ride.';
  end if;

  if v_existing_part_status = 'removed' then
    raise exception using
      errcode = '42501',
      message = 'You were removed from this Group Ride by the leader and cannot rejoin.';
  end if;

  select * into v_existing_req
  from public.group_ride_join_requests as jr
  where jr.ride_id = v_ride.id
    and jr.requester_user_id = v_caller_id
    and jr.status = 'pending'
  for update;

  if found then
    return query
    select
      v_existing_req.id,
      v_existing_req.ride_id,
      v_existing_req.status,
      v_existing_req.join_method,
      'already_pending'::text,
      null::uuid,
      v_existing_req.created_at;
    return;
  end if;

  select count(*)::integer into v_active_count
  from public.group_ride_participants as grp
  where grp.ride_id = v_ride.id and grp.status = 'active';

  if v_active_count >= least(v_ride.max_participants, 20) then
    raise exception using
      errcode = 'P0001',
      message = 'This Group Ride is full (maximum 20 participants including the leader).';
  end if;

  insert into public.group_ride_join_requests (
    ride_id,
    requester_user_id,
    join_method,
    status,
    credential_version,
    created_at,
    updated_at
  )
  values (
    v_ride.id,
    v_caller_id,
    'credentials',
    'pending',
    v_ride.password_updated_at,
    v_now,
    v_now
  )
  returning * into v_new_req;

  insert into public.group_ride_events (
    ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
  )
  values (
    v_ride.id,
    v_caller_id,
    v_ride.leader_user_id,
    'join_requested',
    pg_catalog.jsonb_build_object('join_method', p_join_method, 'request_id', v_new_req.id),
    v_now
  )
  returning id into v_event_id;

  perform public._group_ride_emit_invalidation(
    'ride_updated',
    v_ride.id,
    array[v_ride.leader_user_id, v_caller_id]
  );

  return query
  select
    v_new_req.id,
    v_new_req.ride_id,
    v_new_req.status,
    v_new_req.join_method,
    'created'::text,
    v_event_id,
    v_new_req.created_at;
end;
$$;

revoke all on function public.request_join_group_ride(uuid, text, text) from public, anon;
grant execute on function public.request_join_group_ride(uuid, text, text) to authenticated;
