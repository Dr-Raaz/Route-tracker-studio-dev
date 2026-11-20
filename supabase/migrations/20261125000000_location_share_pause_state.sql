-- Per-participant pause state for active location-sharing sessions.
create table public.location_share_participant_state (
  session_id uuid not null references public.location_share_sessions(id) on delete cascade,
  user_id uuid not null references public.profiles(user_id) on delete cascade,
  is_paused boolean not null default false,
  updated_at timestamptz not null default pg_catalog.now(),
  primary key (session_id, user_id)
);

alter table public.location_share_participant_state enable row level security;
revoke all on table public.location_share_participant_state from public, anon, authenticated;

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
  v_session public.location_share_sessions%rowtype;
begin
  if v_user_id is null or not (select public.is_verified_profile_owner()) then
    raise exception using errcode = '42501', message = 'A verified account is required.';
  end if;

  select s.* into v_session
  from public.location_share_sessions as s
  where s.id = set_location_share_paused.session_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Location-sharing session not found.';
  end if;

  if v_session.status <> 'active'
     or v_session.expires_at <= pg_catalog.clock_timestamp()
     or (v_session.user_low <> v_user_id and v_session.user_high <> v_user_id) then
    raise exception using errcode = '42501', message = 'You cannot pause this location-sharing session.';
  end if;

  insert into public.location_share_participant_state(session_id, user_id, is_paused, updated_at)
  values (v_session.id, v_user_id, paused, pg_catalog.clock_timestamp())
  on conflict (session_id, user_id) do update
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

create or replace function public.get_location_share_pause_states(session_id uuid)
returns table(user_id uuid, is_paused boolean, updated_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := (select auth.uid());
  v_session public.location_share_sessions%rowtype;
begin
  if v_user_id is null or not (select public.is_verified_profile_owner()) then
    raise exception using errcode = '42501', message = 'A verified account is required.';
  end if;

  select s.* into v_session
  from public.location_share_sessions as s
  where s.id = get_location_share_pause_states.session_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Location-sharing session not found.';
  end if;

  if v_session.status <> 'active'
     or (v_session.user_low <> v_user_id and v_session.user_high <> v_user_id) then
    raise exception using errcode = '42501', message = 'You cannot view this location-sharing session.';
  end if;

  return query
  select participant.user_id,
         coalesce(state.is_paused, false),
         coalesce(state.updated_at, v_session.accepted_at)
  from (values (v_session.user_low), (v_session.user_high)) as participant(user_id)
  left join public.location_share_participant_state as state
    on state.session_id = v_session.id and state.user_id = participant.user_id;
end;
$$;

revoke all on function public.get_location_share_pause_states(uuid) from public, anon;
grant execute on function public.get_location_share_pause_states(uuid) to authenticated;

-- Defense in depth: paused users cannot publish from another tab/device either.
create or replace function public.reject_paused_location_publish()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
    from public.location_share_participant_state as state
    where state.session_id = new.session_id
      and state.user_id = new.user_id
      and state.is_paused
  ) then
    raise exception using errcode = '55000', message = 'Location sharing is paused for this participant.';
  end if;
  return new;
end;
$$;

revoke all on function public.reject_paused_location_publish() from public, anon, authenticated;
drop trigger if exists live_locations_reject_paused_publish on public.live_locations;
create trigger live_locations_reject_paused_publish
before insert or update on public.live_locations
for each row execute function public.reject_paused_location_publish();
