-- Bound stale Group Ride join-attempt cleanup.
--
-- The previous helper first deleted every expired row for the current caller,
-- then performed a second global cleanup capped at 50 rows. The per-caller
-- DELETE was unbounded and made the global cap ineffective for that caller.
--
-- Keep cleanup bounded to at most 50 expired rows per invocation, oldest first.
-- A dedicated timestamp index keeps the global stale-row selection efficient.
-- Rate-limit thresholds and RPC behavior are unchanged.

create index if not exists group_ride_join_attempt_logs_created_at_idx
  on public.group_ride_join_attempt_logs (created_at asc);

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

  -- Bound maintenance work even when a caller has accumulated many expired
  -- rows. SKIP LOCKED avoids waiting on rows being cleaned by another session.
  delete from public.group_ride_join_attempt_logs as log
  where log.id in (
    select stale.id
    from public.group_ride_join_attempt_logs as stale
    where stale.created_at < v_now - interval '1 hour'
    order by stale.created_at asc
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

revoke all on function public._group_ride_check_join_rate_limit(uuid, text)
  from public, anon, authenticated;
