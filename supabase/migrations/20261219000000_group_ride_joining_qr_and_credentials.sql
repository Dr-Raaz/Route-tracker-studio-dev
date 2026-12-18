-- ChaTrack Group Ride — Complete Joining System, QR Access, Credentials,
-- Friend Invitations & Participant Removal
-- Forward-only migration: never modifies committed migration history.
-- Preserves Friends, Private Chat, Family Safety, and solo Route Tracker cleanly.

create extension if not exists pgcrypto with schema extensions;

-- ============================================================================
-- 1. Extend group_rides with Username, Password Hash, Joining Controls & QR State
-- ============================================================================

alter table public.group_rides
  add column if not exists group_username text,
  add column if not exists group_password_hash text,
  add column if not exists password_updated_at timestamptz,
  add column if not exists allow_qr_joining boolean not null default true,
  add column if not exists allow_credential_joining boolean not null default true,
  add column if not exists allow_friend_invitations boolean not null default true,
  add column if not exists qr_token_hash text,
  add column if not exists qr_token_version integer not null default 0,
  add column if not exists qr_token_updated_at timestamptz,
  add column if not exists qr_token_revoked_at timestamptz;

alter table public.group_rides
  drop constraint if exists group_rides_group_username_format,
  drop constraint if exists group_rides_qr_token_version_valid,
  drop constraint if exists group_rides_qr_hash_format;

alter table public.group_rides
  add constraint group_rides_group_username_format
    check (group_username is null or (group_username collate "C") ~ '^[a-z0-9_]{3,32}$'),
  add constraint group_rides_qr_token_version_valid
    check (qr_token_version >= 0),
  add constraint group_rides_qr_hash_format
    check (qr_token_hash is null or qr_token_hash ~ '^[0-9a-f]{64}$');

-- Unique ONLY while a ride is lobby or active; ended (completed/cancelled) rides
-- release their group_username automatically for reuse while preserving history.
create unique index if not exists group_rides_active_username_unique
  on public.group_rides ((pg_catalog.lower(group_username collate "C")))
  where group_username is not null and status in ('lobby', 'active');

create unique index if not exists group_rides_qr_token_hash_unique
  on public.group_rides (qr_token_hash)
  where qr_token_hash is not null;

-- ============================================================================
-- 2. Private Locked-Down Tables for Active QR Secrets & Rate-Limit Logs
-- ============================================================================

create table if not exists public.group_ride_qr_secrets (
  ride_id uuid primary key references public.group_rides (id) on delete cascade,
  qr_token text not null,
  token_version integer not null,
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  constraint group_ride_qr_secrets_token_format
    check (pg_catalog.char_length(qr_token) between 24 and 128)
);

alter table public.group_ride_qr_secrets enable row level security;
revoke all on table public.group_ride_qr_secrets from public, anon, authenticated;

drop policy if exists group_ride_qr_secrets_deny_all on public.group_ride_qr_secrets;
create policy group_ride_qr_secrets_deny_all
  on public.group_ride_qr_secrets
  for select
  to authenticated
  using (false);

create table if not exists public.group_ride_join_attempt_logs (
  id bigint generated always as identity primary key,
  caller_user_id uuid not null references public.profiles (user_id) on delete cascade,
  attempt_kind text not null,
  target_key text not null,
  succeeded boolean not null,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  constraint group_ride_join_attempt_kind_valid
    check (attempt_kind in ('credentials_preview', 'credentials_request', 'qr_preview', 'qr_request'))
);

create index if not exists group_ride_join_attempt_logs_caller_idx
  on public.group_ride_join_attempt_logs (caller_user_id, attempt_kind, created_at desc);

alter table public.group_ride_join_attempt_logs enable row level security;
revoke all on table public.group_ride_join_attempt_logs from public, anon, authenticated;

drop policy if exists group_ride_join_attempt_logs_deny_all on public.group_ride_join_attempt_logs;
create policy group_ride_join_attempt_logs_deny_all
  on public.group_ride_join_attempt_logs
  for select
  to authenticated
  using (false);

-- ============================================================================
-- 3. Join Requests & Friend Invitations Tables
-- ============================================================================

create table if not exists public.group_ride_join_requests (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  ride_id uuid not null references public.group_rides (id) on delete cascade,
  requester_user_id uuid not null references public.profiles (user_id) on delete cascade,
  join_method text not null,
  status text not null default 'pending',
  credential_version timestamptz,
  qr_token_version integer,
  reviewed_by uuid references public.profiles (user_id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  constraint group_ride_join_requests_method_valid
    check (join_method in ('qr', 'credentials')),
  constraint group_ride_join_requests_status_valid
    check (status in ('pending', 'approved', 'rejected', 'cancelled', 'invalidated'))
);

create unique index if not exists group_ride_join_requests_one_pending_per_user
  on public.group_ride_join_requests (ride_id, requester_user_id)
  where status = 'pending';

create index if not exists group_ride_join_requests_ride_status_idx
  on public.group_ride_join_requests (ride_id, status, created_at desc);

create index if not exists group_ride_join_requests_requester_idx
  on public.group_ride_join_requests (requester_user_id, status, created_at desc);

alter table public.group_ride_join_requests enable row level security;
revoke all on table public.group_ride_join_requests from public, anon, authenticated;

drop policy if exists group_ride_join_requests_select_policy on public.group_ride_join_requests;
create policy group_ride_join_requests_select_policy
  on public.group_ride_join_requests
  for select
  to authenticated
  using (
    (select public.is_verified_profile_owner())
    and (
      requester_user_id = (select auth.uid())
      or exists (
        select 1
        from public.group_rides as gr
        where gr.id = ride_id
          and gr.leader_user_id = (select auth.uid())
          and public._group_ride_rls_is_active_participant(gr.id)
      )
    )
  );

create table if not exists public.group_ride_friend_invitations (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  ride_id uuid not null references public.group_rides (id) on delete cascade,
  inviter_user_id uuid not null references public.profiles (user_id) on delete cascade,
  invited_user_id uuid not null references public.profiles (user_id) on delete cascade,
  status text not null default 'pending',
  responded_at timestamptz,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  constraint group_ride_friend_invitations_no_self
    check (inviter_user_id <> invited_user_id),
  constraint group_ride_friend_invitations_status_valid
    check (status in ('pending', 'accepted', 'declined', 'cancelled', 'expired'))
);

create unique index if not exists group_ride_friend_invitations_one_pending
  on public.group_ride_friend_invitations (ride_id, invited_user_id)
  where status = 'pending';

create index if not exists group_ride_friend_invitations_invited_idx
  on public.group_ride_friend_invitations (invited_user_id, status, created_at desc);

create index if not exists group_ride_friend_invitations_ride_idx
  on public.group_ride_friend_invitations (ride_id, status, created_at desc);

alter table public.group_ride_friend_invitations enable row level security;
revoke all on table public.group_ride_friend_invitations from public, anon, authenticated;

drop policy if exists group_ride_friend_invitations_select_policy on public.group_ride_friend_invitations;
create policy group_ride_friend_invitations_select_policy
  on public.group_ride_friend_invitations
  for select
  to authenticated
  using (
    (select public.is_verified_profile_owner())
    and (
      invited_user_id = (select auth.uid())
      or exists (
        select 1
        from public.group_rides as gr
        where gr.id = ride_id
          and gr.leader_user_id = (select auth.uid())
          and public._group_ride_rls_is_active_participant(gr.id)
      )
    )
  );

-- Extend event check constraint for joining, credential, QR, and invitation events.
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
      'settings_updated',
      'password_changed',
      'qr_regenerated',
      'qr_revoked',
      'join_requested',
      'join_approved',
      'join_rejected',
      'join_cancelled',
      'friend_invited',
      'friend_invite_accepted',
      'friend_invite_declined',
      'friend_invite_cancelled',
      'fuel_requested',
      'break_requested',
      'help_requested',
      'sos_requested'
    )
  );

-- ============================================================================
-- 4. Private Security Helpers (search_path = '', non-colliding names)
-- ============================================================================

create or replace function public._group_ride_hash_qr_token(p_value text)
returns text
language sql
immutable
security definer
set search_path = ''
as $$
  select pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(p_value, 'UTF8')),
    'hex'
  );
$$;

revoke all on function public._group_ride_hash_qr_token(text) from public, anon, authenticated;

create or replace function public._group_ride_normalize_username(p_raw text)
returns text
language plpgsql
immutable
security definer
set search_path = ''
as $$
declare
  v_clean text;
begin
  v_clean := pg_catalog.btrim(coalesce(p_raw, ''), E' \t\r\n');
  if pg_catalog.left(v_clean, 1) = '@' then
    v_clean := pg_catalog.substr(v_clean, 2);
  end if;
  v_clean := pg_catalog.lower(v_clean collate "C");
  if (v_clean collate "C") !~ '^[a-z0-9_]{3,32}$' then
    raise exception using
      errcode = '23514',
      message = 'Group Username must be 3 to 32 letters, numbers, or underscores.';
  end if;
  return v_clean;
end;
$$;

revoke all on function public._group_ride_normalize_username(text) from public, anon, authenticated;

create or replace function public._group_ride_hash_password(p_password text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_len integer;
begin
  v_len := pg_catalog.char_length(coalesce(p_password, ''));
  if v_len < 6 or v_len > 128 then
    raise exception using
      errcode = '23514',
      message = 'Group Password must be between 6 and 128 characters.';
  end if;
  return extensions.crypt(p_password, extensions.gen_salt('bf', 10));
end;
$$;

revoke all on function public._group_ride_hash_password(text) from public, anon, authenticated;

create or replace function public._group_ride_verify_password(
  p_password text,
  p_hash text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    p_password is not null
    and p_hash is not null
    and pg_catalog.char_length(p_password) between 1 and 128
    and extensions.crypt(p_password, p_hash) = p_hash;
$$;

revoke all on function public._group_ride_verify_password(text, text) from public, anon, authenticated;

create or replace function public._group_ride_mint_qr_secret(
  p_ride_id uuid,
  p_now timestamptz
)
returns table (
  qr_token text,
  qr_token_version integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_raw_token text;
  v_token_hash text;
  v_next_version integer;
begin
  v_raw_token := 'grq_' || pg_catalog.encode(extensions.gen_random_bytes(24), 'hex');
  v_token_hash := public._group_ride_hash_qr_token(v_raw_token);

  update public.group_rides as gr
  set
    qr_token_hash = v_token_hash,
    qr_token_version = coalesce(gr.qr_token_version, 0) + 1,
    qr_token_updated_at = p_now,
    qr_token_revoked_at = null,
    updated_at = p_now
  where gr.id = p_ride_id
  returning gr.qr_token_version into v_next_version;

  insert into public.group_ride_qr_secrets (ride_id, qr_token, token_version, updated_at)
  values (p_ride_id, v_raw_token, v_next_version, p_now)
  on conflict (ride_id) do update
  set
    qr_token = excluded.qr_token,
    token_version = excluded.token_version,
    updated_at = excluded.updated_at;

  return query select v_raw_token, v_next_version;
end;
$$;

revoke all on function public._group_ride_mint_qr_secret(uuid, timestamptz) from public, anon, authenticated;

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

create or replace function public._group_ride_log_join_attempt(
  p_caller_id uuid,
  p_attempt_kind text,
  p_target_key text,
  p_succeeded boolean
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.group_ride_join_attempt_logs (
    caller_user_id,
    attempt_kind,
    target_key,
    succeeded
  )
  values (
    p_caller_id,
    p_attempt_kind,
    coalesce(nullif(pg_catalog.left(p_target_key, 80), ''), 'unknown'),
    p_succeeded
  );
$$;

revoke all on function public._group_ride_log_join_attempt(uuid, text, text, boolean) from public, anon, authenticated;

-- ============================================================================
-- 5. Updated Core Lifecycle RPCs (Backward-Compatible + Joining Metadata)
-- ============================================================================

drop function if exists public.create_group_ride(text, text, text, text);
create or replace function public.create_group_ride(
  p_name text,
  p_transport_category text,
  p_destination text default null,
  p_description text default null,
  p_group_username text default null,
  p_group_password text default null,
  p_allow_qr_joining boolean default true,
  p_allow_credential_joining boolean default null,
  p_allow_friend_invitations boolean default true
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
  group_username text,
  has_password boolean,
  allow_qr_joining boolean,
  allow_credential_joining boolean,
  allow_friend_invitations boolean,
  qr_active boolean,
  qr_token_version integer,
  pending_join_request_count integer,
  pending_friend_invite_count integer,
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
  v_username text;
  v_password_hash text;
  v_password_updated_at timestamptz;
  v_allow_qr boolean := coalesce(p_allow_qr_joining, true);
  v_allow_credentials boolean;
  v_allow_friends boolean := coalesce(p_allow_friend_invitations, true);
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

  v_allow_credentials := coalesce(
    p_allow_credential_joining,
    (p_group_username is not null or p_group_password is not null)
  );

  if p_group_username is not null or p_group_password is not null or v_allow_credentials then
    if nullif(pg_catalog.btrim(coalesce(p_group_username, '')), '') is null then
      raise exception using
        errcode = '23514',
        message = 'Enter a Group Username when credential joining is enabled.';
    end if;
    if p_group_password is null or pg_catalog.char_length(p_group_password) = 0 then
      raise exception using
        errcode = '23514',
        message = 'Enter a Group Password when credential joining is enabled.';
    end if;

    v_username := public._group_ride_normalize_username(p_group_username);
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext('gr_uname:' || v_username)
    );

    if exists (
      select 1
      from public.group_rides as gr
      where gr.group_username = v_username
        and gr.status in ('lobby', 'active')
    ) then
      raise exception using
        errcode = '23505',
        message = 'That Group Username is already in use by another active ride.';
    end if;

    v_password_hash := public._group_ride_hash_password(p_group_password);
    v_password_updated_at := v_now;
  else
    v_username := null;
    v_password_hash := null;
    v_password_updated_at := null;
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
    group_username,
    group_password_hash,
    password_updated_at,
    allow_qr_joining,
    allow_credential_joining,
    allow_friend_invitations,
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
    v_username,
    v_password_hash,
    v_password_updated_at,
    v_allow_qr,
    v_allow_credentials,
    v_allow_friends,
    v_now,
    v_now
  )
  returning * into v_ride;

  if v_allow_qr then
    perform * from public._group_ride_mint_qr_secret(v_ride.id, v_now);
    select * into v_ride from public.group_rides where id = v_ride.id;
  end if;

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
    pg_catalog.jsonb_build_object(
      'transport_category', v_ride.transport_category,
      'allow_qr_joining', v_allow_qr,
      'allow_credential_joining', v_allow_credentials,
      'allow_friend_invitations', v_allow_friends
    ),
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
    v_ride.group_username,
    (v_ride.group_password_hash is not null),
    v_ride.allow_qr_joining,
    v_ride.allow_credential_joining,
    v_ride.allow_friend_invitations,
    (v_ride.allow_qr_joining and v_ride.qr_token_hash is not null and v_ride.qr_token_revoked_at is null),
    v_ride.qr_token_version,
    0,
    0,
    v_ride.created_at,
    v_ride.started_at,
    v_ride.ended_at,
    v_ride.updated_at,
    public._group_ride_participants_json(v_ride.id),
    public._group_ride_events_json(v_ride.id, 20);
end;
$$;

revoke all on function public.create_group_ride(text, text, text, text, text, text, boolean, boolean, boolean) from public, anon;
grant execute on function public.create_group_ride(text, text, text, text, text, text, boolean, boolean, boolean) to authenticated;

drop function if exists public.list_my_group_rides();
create or replace function public.list_my_group_rides()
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
  group_username text,
  has_password boolean,
  allow_qr_joining boolean,
  allow_credential_joining boolean,
  allow_friend_invitations boolean,
  qr_active boolean,
  qr_token_version integer,
  pending_join_request_count integer,
  pending_friend_invite_count integer,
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
begin
  v_caller_id := public._group_ride_assert_verified_user();

  return query
  select
    gr.id,
    gr.name,
    gr.destination,
    gr.description,
    gr.transport_category,
    gr.status,
    gr.joining_policy,
    gr.max_participants,
    gr.owner_user_id,
    gr.leader_user_id,
    gr.sweep_user_id,
    gr.group_username,
    (gr.group_password_hash is not null),
    gr.allow_qr_joining,
    gr.allow_credential_joining,
    gr.allow_friend_invitations,
    (gr.allow_qr_joining and gr.qr_token_hash is not null and gr.qr_token_revoked_at is null),
    gr.qr_token_version,
    case
      when gr.leader_user_id = v_caller_id then (
        select count(*)::integer
        from public.group_ride_join_requests as jr
        where jr.ride_id = gr.id and jr.status = 'pending'
      )
      else 0
    end,
    case
      when gr.leader_user_id = v_caller_id then (
        select count(*)::integer
        from public.group_ride_friend_invitations as fi
        where fi.ride_id = gr.id and fi.status = 'pending'
      )
      else 0
    end,
    gr.created_at,
    gr.started_at,
    gr.ended_at,
    gr.updated_at,
    public._group_ride_participants_json(gr.id),
    public._group_ride_events_json(gr.id, 15)
  from public.group_rides as gr
  join public.group_ride_participants as my_part
    on my_part.ride_id = gr.id
   and my_part.user_id = v_caller_id
   and my_part.status = 'active'
  where gr.status in ('lobby', 'active')
  order by gr.created_at desc;
end;
$$;

revoke all on function public.list_my_group_rides() from public, anon;
grant execute on function public.list_my_group_rides() to authenticated;

drop function if exists public.get_group_ride_details(uuid);
create or replace function public.get_group_ride_details(
  p_ride_id uuid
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
  group_username text,
  has_password boolean,
  allow_qr_joining boolean,
  allow_credential_joining boolean,
  allow_friend_invitations boolean,
  qr_active boolean,
  qr_token_version integer,
  pending_join_request_count integer,
  pending_friend_invite_count integer,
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
begin
  v_caller_id := public._group_ride_assert_verified_user();
  if p_ride_id is null then
    raise exception using errcode = '23514', message = 'Ride ID is required.';
  end if;

  if not public._group_ride_is_active_participant(p_ride_id, v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'You do not have permission to view this Group Ride.';
  end if;

  return query
  select
    gr.id,
    gr.name,
    gr.destination,
    gr.description,
    gr.transport_category,
    gr.status,
    gr.joining_policy,
    gr.max_participants,
    gr.owner_user_id,
    gr.leader_user_id,
    gr.sweep_user_id,
    gr.group_username,
    (gr.group_password_hash is not null),
    gr.allow_qr_joining,
    gr.allow_credential_joining,
    gr.allow_friend_invitations,
    (gr.allow_qr_joining and gr.qr_token_hash is not null and gr.qr_token_revoked_at is null),
    gr.qr_token_version,
    case
      when gr.leader_user_id = v_caller_id then (
        select count(*)::integer
        from public.group_ride_join_requests as jr
        where jr.ride_id = gr.id and jr.status = 'pending'
      )
      else 0
    end,
    case
      when gr.leader_user_id = v_caller_id then (
        select count(*)::integer
        from public.group_ride_friend_invitations as fi
        where fi.ride_id = gr.id and fi.status = 'pending'
      )
      else 0
    end,
    gr.created_at,
    gr.started_at,
    gr.ended_at,
    gr.updated_at,
    public._group_ride_participants_json(gr.id),
    public._group_ride_events_json(gr.id, 30)
  from public.group_rides as gr
  where gr.id = p_ride_id;
end;
$$;

revoke all on function public.get_group_ride_details(uuid) from public, anon;
grant execute on function public.get_group_ride_details(uuid) to authenticated;

-- Update end_group_ride and leave_group_ride to clean up QR secrets and pending
-- requests/invites when a ride closes, freeing active group_username immediately.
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

  update public.group_rides
  set
    status = v_next_status,
    ended_at = v_now,
    qr_token_hash = null,
    qr_token_revoked_at = coalesce(qr_token_revoked_at, v_now),
    updated_at = v_now
  where id = v_ride.id
  returning * into v_ride;

  delete from public.group_ride_qr_secrets where ride_id = v_ride.id;

  update public.group_ride_join_requests
  set status = 'invalidated', updated_at = v_now
  where ride_id = v_ride.id and status = 'pending';

  update public.group_ride_friend_invitations
  set status = 'expired', responded_at = v_now, updated_at = v_now
  where ride_id = v_ride.id and status = 'pending';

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

    update public.group_rides
    set
      status = case when status = 'active' then 'completed' else 'cancelled' end,
      ended_at = v_now,
      qr_token_hash = null,
      qr_token_revoked_at = coalesce(qr_token_revoked_at, v_now),
      updated_at = v_now
    where id = v_ride.id
    returning * into v_ride;

    delete from public.group_ride_qr_secrets where ride_id = v_ride.id;

    update public.group_ride_join_requests
    set status = 'invalidated', updated_at = v_now
    where ride_id = v_ride.id and status = 'pending';

    update public.group_ride_friend_invitations
    set status = 'expired', responded_at = v_now, updated_at = v_now
    where ride_id = v_ride.id and status = 'pending';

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

-- ============================================================================
-- 6. Username Availability & Leader Credential / Settings / QR / Removal RPCs
-- ============================================================================

create or replace function public.check_group_username_availability(
  p_group_username text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_norm text;
begin
  v_caller_id := public._group_ride_assert_verified_user();
  v_norm := public._group_ride_normalize_username(p_group_username);

  return not exists (
    select 1
    from public.group_rides as gr
    where gr.group_username = v_norm
      and gr.status in ('lobby', 'active')
  );
end;
$$;

revoke all on function public.check_group_username_availability(text) from public, anon;
grant execute on function public.check_group_username_availability(text) to authenticated;

create or replace function public.update_group_ride_joining_settings(
  p_ride_id uuid,
  p_allow_qr_joining boolean,
  p_allow_credential_joining boolean,
  p_allow_friend_invitations boolean
)
returns table (
  ride_id uuid,
  allow_qr_joining boolean,
  allow_credential_joining boolean,
  allow_friend_invitations boolean,
  qr_active boolean,
  qr_token_version integer,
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
      message = 'Only the active ride leader can update joining settings.';
  end if;

  if v_ride.status not in ('lobby', 'active') then
    raise exception using
      errcode = 'P0001',
      message = 'Joining settings cannot be changed after a ride ends.';
  end if;

  if coalesce(p_allow_credential_joining, false)
     and (v_ride.group_username is null or v_ride.group_password_hash is null) then
    raise exception using
      errcode = 'P0001',
      message = 'Set a Group Username and Group Password before enabling username/password joining.';
  end if;

  update public.group_rides as gr
  set
    allow_qr_joining = coalesce(p_allow_qr_joining, gr.allow_qr_joining),
    allow_credential_joining = coalesce(p_allow_credential_joining, gr.allow_credential_joining),
    allow_friend_invitations = coalesce(p_allow_friend_invitations, gr.allow_friend_invitations),
    updated_at = v_now
  where gr.id = v_ride.id
  returning gr.* into v_ride;

  if v_ride.allow_qr_joining and (v_ride.qr_token_hash is null or v_ride.qr_token_revoked_at is not null) then
    perform * from public._group_ride_mint_qr_secret(v_ride.id, v_now);
    select * into v_ride from public.group_rides where id = v_ride.id;
  end if;

  insert into public.group_ride_events (
    ride_id, actor_user_id, event_type, metadata, created_at
  )
  values (
    v_ride.id,
    v_caller_id,
    'settings_updated',
    pg_catalog.jsonb_build_object(
      'allow_qr_joining', v_ride.allow_qr_joining,
      'allow_credential_joining', v_ride.allow_credential_joining,
      'allow_friend_invitations', v_ride.allow_friend_invitations
    ),
    v_now
  )
  returning id into v_event_id;

  perform public._group_ride_emit_invalidation('ride_updated', v_ride.id);

  return query
  select
    v_ride.id,
    v_ride.allow_qr_joining,
    v_ride.allow_credential_joining,
    v_ride.allow_friend_invitations,
    (v_ride.allow_qr_joining and v_ride.qr_token_hash is not null and v_ride.qr_token_revoked_at is null),
    v_ride.qr_token_version,
    v_ride.updated_at,
    v_event_id;
end;
$$;

revoke all on function public.update_group_ride_joining_settings(uuid, boolean, boolean, boolean) from public, anon;
grant execute on function public.update_group_ride_joining_settings(uuid, boolean, boolean, boolean) to authenticated;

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

  update public.group_ride_join_requests
  set
    status = 'invalidated',
    reviewed_by = v_caller_id,
    reviewed_at = v_now,
    updated_at = v_now
  where ride_id = v_ride.id
    and status = 'pending'
    and join_method = 'credentials';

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

create or replace function public.get_group_ride_qr_token(
  p_ride_id uuid
)
returns table (
  ride_id uuid,
  qr_token text,
  qr_token_version integer,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_ride public.group_rides%rowtype;
  v_secret public.group_ride_qr_secrets%rowtype;
  v_minted record;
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
      message = 'Only the active ride leader can display the Group Ride QR code.';
  end if;

  if v_ride.status not in ('lobby', 'active') then
    raise exception using
      errcode = 'P0001',
      message = 'QR access is unavailable after a ride ends.';
  end if;

  if not v_ride.allow_qr_joining then
    raise exception using
      errcode = 'P0001',
      message = 'QR joining is currently disabled for this ride. Enable it in Group Details or regenerate a fresh QR code.';
  end if;

  select * into v_secret
  from public.group_ride_qr_secrets as s
  where s.ride_id = v_ride.id;

  if not found
     or v_ride.qr_token_hash is null
     or v_ride.qr_token_revoked_at is not null
     or public._group_ride_hash_qr_token(v_secret.qr_token) <> v_ride.qr_token_hash then
    select * into v_minted from public._group_ride_mint_qr_secret(v_ride.id, v_now);
    return query select v_ride.id, v_minted.qr_token, v_minted.qr_token_version, v_now;
    return;
  end if;

  return query select v_ride.id, v_secret.qr_token, v_secret.token_version, v_secret.updated_at;
end;
$$;

revoke all on function public.get_group_ride_qr_token(uuid) from public, anon;
grant execute on function public.get_group_ride_qr_token(uuid) to authenticated;

create or replace function public.regenerate_group_ride_qr_token(
  p_ride_id uuid
)
returns table (
  ride_id uuid,
  qr_token text,
  qr_token_version integer,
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
  v_minted record;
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
      message = 'Only the active ride leader can regenerate the Group Ride QR code.';
  end if;

  if v_ride.status not in ('lobby', 'active') then
    raise exception using
      errcode = 'P0001',
      message = 'Cannot regenerate QR access after a ride ends.';
  end if;

  select coalesce(pg_catalog.array_agg(jr.requester_user_id), array[]::uuid[])
  into v_affected_requesters
  from public.group_ride_join_requests as jr
  where jr.ride_id = v_ride.id
    and jr.status = 'pending'
    and jr.join_method = 'qr';

  update public.group_ride_join_requests
  set status = 'invalidated', reviewed_by = v_caller_id, reviewed_at = v_now, updated_at = v_now
  where ride_id = v_ride.id
    and status = 'pending'
    and join_method = 'qr';

  update public.group_rides
  set allow_qr_joining = true, updated_at = v_now
  where id = v_ride.id;

  select * into v_minted from public._group_ride_mint_qr_secret(v_ride.id, v_now);

  insert into public.group_ride_events (
    ride_id, actor_user_id, event_type, metadata, created_at
  )
  values (
    v_ride.id, v_caller_id, 'qr_regenerated',
    pg_catalog.jsonb_build_object('qr_token_version', v_minted.qr_token_version),
    v_now
  )
  returning id into v_event_id;

  perform public._group_ride_emit_invalidation('ride_updated', v_ride.id, v_affected_requesters);

  return query select v_ride.id, v_minted.qr_token, v_minted.qr_token_version, v_now, v_event_id;
end;
$$;

revoke all on function public.regenerate_group_ride_qr_token(uuid) from public, anon;
grant execute on function public.regenerate_group_ride_qr_token(uuid) to authenticated;

create or replace function public.revoke_group_ride_qr_token(
  p_ride_id uuid
)
returns table (
  ride_id uuid,
  qr_active boolean,
  revoked_at timestamptz,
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
      message = 'Only the active ride leader can revoke the Group Ride QR code.';
  end if;

  if v_ride.status not in ('lobby', 'active') then
    raise exception using
      errcode = 'P0001',
      message = 'Cannot revoke QR access after a ride ends.';
  end if;

  select coalesce(pg_catalog.array_agg(jr.requester_user_id), array[]::uuid[])
  into v_affected_requesters
  from public.group_ride_join_requests as jr
  where jr.ride_id = v_ride.id
    and jr.status = 'pending'
    and jr.join_method = 'qr';

  update public.group_ride_join_requests
  set status = 'invalidated', reviewed_by = v_caller_id, reviewed_at = v_now, updated_at = v_now
  where ride_id = v_ride.id
    and status = 'pending'
    and join_method = 'qr';

  delete from public.group_ride_qr_secrets where ride_id = v_ride.id;

  update public.group_rides as gr
  set
    allow_qr_joining = false,
    qr_token_hash = null,
    qr_token_revoked_at = v_now,
    updated_at = v_now
  where gr.id = v_ride.id
  returning gr.* into v_ride;

  insert into public.group_ride_events (
    ride_id, actor_user_id, event_type, metadata, created_at
  )
  values (
    v_ride.id, v_caller_id, 'qr_revoked', '{}'::jsonb, v_now
  )
  returning id into v_event_id;

  perform public._group_ride_emit_invalidation('ride_updated', v_ride.id, v_affected_requesters);

  return query select v_ride.id, false, v_now, v_event_id;
end;
$$;

revoke all on function public.revoke_group_ride_qr_token(uuid) from public, anon;
grant execute on function public.revoke_group_ride_qr_token(uuid) to authenticated;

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

  update public.group_ride_participants
  set
    status = 'removed',
    role = 'rider',
    left_at = v_now,
    updated_at = v_now
  where id = v_target.id;

  if v_ride.sweep_user_id = p_target_user_id then
    update public.group_rides
    set sweep_user_id = null, updated_at = v_now
    where id = v_ride.id;
  end if;

  delete from public.group_ride_location_latest
  where ride_id = v_ride.id
    and user_id = p_target_user_id;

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

-- ============================================================================
-- 7. QR & Credential Safe Preview + Request to Join + Leader Approval Flow
-- ============================================================================

create or replace function public._group_ride_build_safe_preview(
  p_ride public.group_rides,
  p_caller_id uuid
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
  allow_qr_joining boolean,
  allow_credential_joining boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    p_ride.id,
    p_ride.name,
    p_ride.destination,
    p_ride.transport_category,
    p_ride.status,
    p_ride.group_username,
    coalesce(nullif(pg_catalog.btrim(lp.display_name), ''), '@' || lp.username),
    lp.username,
    (
      select count(*)::integer
      from public.group_ride_participants as grp
      where grp.ride_id = p_ride.id and grp.status = 'active'
    ),
    p_ride.max_participants,
    (
      select grp.status
      from public.group_ride_participants as grp
      where grp.ride_id = p_ride.id and grp.user_id = p_caller_id
      order by grp.created_at desc
      limit 1
    ),
    (
      select jr.status
      from public.group_ride_join_requests as jr
      where jr.ride_id = p_ride.id and jr.requester_user_id = p_caller_id
      order by jr.created_at desc
      limit 1
    ),
    p_ride.allow_qr_joining,
    p_ride.allow_credential_joining
  from public.profiles as lp
  where lp.user_id = p_ride.leader_user_id;
$$;

revoke all on function public._group_ride_build_safe_preview(public.group_rides, uuid) from public, anon, authenticated;

create or replace function public.preview_group_ride_by_qr(
  p_qr_token text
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
  allow_qr_joining boolean,
  allow_credential_joining boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_trimmed text;
  v_token_hash text;
  v_ride public.group_rides%rowtype;
begin
  v_caller_id := public._group_ride_assert_verified_user();
  perform public._group_ride_check_join_rate_limit(v_caller_id, 'qr_preview');

  v_trimmed := pg_catalog.btrim(coalesce(p_qr_token, ''), E' \t\r\n');
  if pg_catalog.char_length(v_trimmed) < 16 or pg_catalog.char_length(v_trimmed) > 256 then
    perform public._group_ride_log_join_attempt(v_caller_id, 'qr_preview', 'short_qr', false);
    raise exception using errcode = 'P0002', message = 'That Group Ride QR code is invalid or expired.';
  end if;

  v_token_hash := public._group_ride_hash_qr_token(v_trimmed);

  select * into v_ride
  from public.group_rides as gr
  where gr.qr_token_hash = v_token_hash
  limit 1;

  if not found then
    perform public._group_ride_log_join_attempt(v_caller_id, 'qr_preview', 'unknown_qr', false);
    raise exception using errcode = 'P0002', message = 'That Group Ride QR code is invalid, revoked, or expired.';
  end if;

  if v_ride.status not in ('lobby', 'active') then
    perform public._group_ride_log_join_attempt(v_caller_id, 'qr_preview', v_ride.id::text, false);
    raise exception using errcode = 'P0001', message = 'This Group Ride has already ended.';
  end if;

  if not v_ride.allow_qr_joining or v_ride.qr_token_revoked_at is not null then
    perform public._group_ride_log_join_attempt(v_caller_id, 'qr_preview', v_ride.id::text, false);
    raise exception using errcode = 'P0001', message = 'QR joining is currently disabled by the ride leader.';
  end if;

  perform public._group_ride_log_join_attempt(v_caller_id, 'qr_preview', v_ride.id::text, true);

  return query select * from public._group_ride_build_safe_preview(v_ride, v_caller_id);
end;
$$;

revoke all on function public.preview_group_ride_by_qr(text) from public, anon;
grant execute on function public.preview_group_ride_by_qr(text) to authenticated;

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
  allow_qr_joining boolean,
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
    raise exception using
      errcode = '42501',
      message = 'Group Username or Password is incorrect, or credential joining is disabled.';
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
  v_attempt_kind text;
  v_existing_part_status text;
  v_active_count integer;
  v_existing_req public.group_ride_join_requests%rowtype;
  v_new_req public.group_ride_join_requests%rowtype;
  v_event_id uuid;
begin
  v_caller_id := public._group_ride_assert_verified_user();

  if p_ride_id is null or p_join_method not in ('qr', 'credentials') then
    raise exception using errcode = '23514', message = 'Invalid Group Ride join request.';
  end if;

  v_attempt_kind := case when p_join_method = 'qr' then 'qr_request' else 'credentials_request' end;
  perform public._group_ride_check_join_rate_limit(v_caller_id, v_attempt_kind);

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('group_ride:' || p_ride_id::text));

  select * into v_ride
  from public.group_rides as gr
  where gr.id = p_ride_id
  for update;

  if not found or v_ride.status not in ('lobby', 'active') then
    perform public._group_ride_log_join_attempt(v_caller_id, v_attempt_kind, p_ride_id::text, false);
    raise exception using errcode = 'P0002', message = 'This Group Ride is no longer active.';
  end if;

  if p_join_method = 'qr' then
    if not v_ride.allow_qr_joining
       or v_ride.qr_token_revoked_at is not null
       or v_ride.qr_token_hash is null
       or public._group_ride_hash_qr_token(pg_catalog.btrim(coalesce(p_secret, ''), E' \t\r\n')) <> v_ride.qr_token_hash then
      perform public._group_ride_log_join_attempt(v_caller_id, v_attempt_kind, v_ride.id::text, false);
      raise exception using errcode = '42501', message = 'That Group Ride QR code is invalid or revoked.';
    end if;
  else
    if not v_ride.allow_credential_joining
       or not public._group_ride_verify_password(p_secret, v_ride.group_password_hash) then
      perform public._group_ride_log_join_attempt(v_caller_id, v_attempt_kind, v_ride.id::text, false);
      raise exception using errcode = '42501', message = 'Group credentials are no longer valid.';
    end if;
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
    qr_token_version,
    created_at,
    updated_at
  )
  values (
    v_ride.id,
    v_caller_id,
    p_join_method,
    'pending',
    case when p_join_method = 'credentials' then v_ride.password_updated_at else null end,
    case when p_join_method = 'qr' then v_ride.qr_token_version else null end,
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

create or replace function public.respond_group_ride_join_request(
  p_request_id uuid,
  p_decision text
)
returns table (
  request_id uuid,
  ride_id uuid,
  status text,
  reviewed_at timestamptz,
  event_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_req public.group_ride_join_requests%rowtype;
  v_ride public.group_rides%rowtype;
  v_existing_part_status text;
  v_active_count integer;
  v_event_id uuid;
begin
  v_caller_id := public._group_ride_assert_verified_user();

  if p_request_id is null or p_decision not in ('approve', 'reject', 'cancel') then
    raise exception using errcode = '23514', message = 'Invalid Group Ride request decision.';
  end if;

  select * into v_req
  from public.group_ride_join_requests as jr
  where jr.id = p_request_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Join request could not be found.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('group_ride:' || v_req.ride_id::text));

  select * into v_req
  from public.group_ride_join_requests as jr
  where jr.id = p_request_id
  for update;

  select * into v_ride
  from public.group_rides as gr
  where gr.id = v_req.ride_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Group Ride could not be found.';
  end if;

  if v_req.status <> 'pending' then
    raise exception using
      errcode = 'P0001',
      message = 'This join request has already been handled or invalidated.';
  end if;

  if p_decision = 'cancel' then
    if v_req.requester_user_id <> v_caller_id then
      raise exception using errcode = '42501', message = 'Only the requester can cancel their join request.';
    end if;

    update public.group_ride_join_requests
    set status = 'cancelled', reviewed_by = v_caller_id, reviewed_at = v_now, updated_at = v_now
    where id = v_req.id
    returning * into v_req;

    insert into public.group_ride_events (
      ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
    )
    values (
      v_ride.id, v_caller_id, v_ride.leader_user_id, 'join_cancelled',
      pg_catalog.jsonb_build_object('request_id', v_req.id), v_now
    )
    returning id into v_event_id;

    perform public._group_ride_emit_invalidation(
      'ride_updated',
      v_ride.id,
      array[v_ride.leader_user_id, v_caller_id]
    );

    return query select v_req.id, v_req.ride_id, v_req.status, v_req.reviewed_at, v_event_id;
    return;
  end if;

  -- Approve / Reject are strictly leader-only and cannot self-approve.
  if v_ride.leader_user_id <> v_caller_id or not public._group_ride_is_active_participant(v_ride.id, v_caller_id) then
    raise exception using errcode = '42501', message = 'Only the active ride leader can approve or reject join requests.';
  end if;

  if v_req.requester_user_id = v_caller_id then
    raise exception using errcode = '42501', message = 'A user cannot approve their own join request.';
  end if;

  if v_ride.status not in ('lobby', 'active') then
    raise exception using errcode = 'P0001', message = 'This Group Ride has already ended.';
  end if;

  if p_decision = 'reject' then
    update public.group_ride_join_requests
    set status = 'rejected', reviewed_by = v_caller_id, reviewed_at = v_now, updated_at = v_now
    where id = v_req.id
    returning * into v_req;

    insert into public.group_ride_events (
      ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
    )
    values (
      v_ride.id, v_caller_id, v_req.requester_user_id, 'join_rejected',
      pg_catalog.jsonb_build_object('request_id', v_req.id), v_now
    )
    returning id into v_event_id;

    perform public._group_ride_emit_invalidation(
      'ride_updated',
      v_ride.id,
      array[v_caller_id, v_req.requester_user_id]
    );

    return query select v_req.id, v_req.ride_id, v_req.status, v_req.reviewed_at, v_event_id;
    return;
  end if;

  -- Approve path: re-validate credentials/QR version and participant cap.
  if v_req.join_method = 'credentials'
     and v_req.credential_version is distinct from v_ride.password_updated_at then
    update public.group_ride_join_requests
    set status = 'invalidated', reviewed_by = v_caller_id, reviewed_at = v_now, updated_at = v_now
    where id = v_req.id;
    raise exception using
      errcode = 'P0001',
      message = 'This request used an older group password and was invalidated.';
  end if;

  if v_req.join_method = 'qr'
     and (not v_ride.allow_qr_joining or v_req.qr_token_version is distinct from v_ride.qr_token_version) then
    update public.group_ride_join_requests
    set status = 'invalidated', reviewed_by = v_caller_id, reviewed_at = v_now, updated_at = v_now
    where id = v_req.id;
    raise exception using
      errcode = 'P0001',
      message = 'This request used an older or revoked QR code and was invalidated.';
  end if;

  select grp.status into v_existing_part_status
  from public.group_ride_participants as grp
  where grp.ride_id = v_ride.id
    and grp.user_id = v_req.requester_user_id
    and grp.status in ('active', 'removed')
  order by grp.created_at desc
  limit 1;

  if v_existing_part_status = 'active' then
    raise exception using errcode = '23505', message = 'This rider is already an active participant.';
  end if;

  if v_existing_part_status = 'removed' then
    raise exception using errcode = '42501', message = 'Removed participants cannot be approved via join request.';
  end if;

  select count(*)::integer into v_active_count
  from public.group_ride_participants as grp
  where grp.ride_id = v_ride.id and grp.status = 'active';

  if v_active_count >= least(v_ride.max_participants, 20) then
    raise exception using
      errcode = 'P0001',
      message = 'This Group Ride is full (maximum 20 participants including the leader).';
  end if;

  insert into public.group_ride_participants (
    ride_id, user_id, role, transport_category, status, readiness,
    joined_at, last_active_at, created_at, updated_at
  )
  values (
    v_ride.id, v_req.requester_user_id, 'rider', v_ride.transport_category, 'active', 'waiting',
    v_now, v_now, v_now, v_now
  );

  update public.group_ride_join_requests
  set status = 'approved', reviewed_by = v_caller_id, reviewed_at = v_now, updated_at = v_now
  where id = v_req.id
  returning * into v_req;

  insert into public.group_ride_events (
    ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
  )
  values (
    v_ride.id, v_caller_id, v_req.requester_user_id, 'join_approved',
    pg_catalog.jsonb_build_object('request_id', v_req.id, 'join_method', v_req.join_method),
    v_now
  )
  returning id into v_event_id;

  insert into public.group_ride_events (
    ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
  )
  values (
    v_ride.id, v_req.requester_user_id, v_req.requester_user_id, 'participant_joined',
    pg_catalog.jsonb_build_object('join_method', v_req.join_method),
    v_now
  );

  perform public._group_ride_emit_invalidation(
    'participant_joined',
    v_ride.id,
    array[v_req.requester_user_id]
  );

  return query select v_req.id, v_req.ride_id, v_req.status, v_req.reviewed_at, v_event_id;
end;
$$;

revoke all on function public.respond_group_ride_join_request(uuid, text) from public, anon;
grant execute on function public.respond_group_ride_join_request(uuid, text) to authenticated;

create or replace function public.list_group_ride_join_requests(
  p_ride_id uuid
)
returns table (
  request_id uuid,
  ride_id uuid,
  requester_user_id uuid,
  requester_username text,
  requester_display_name text,
  join_method text,
  status text,
  created_at timestamptz,
  reviewed_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_ride public.group_rides%rowtype;
begin
  v_caller_id := public._group_ride_assert_verified_user();
  if p_ride_id is null then
    raise exception using errcode = '23514', message = 'Ride ID is required.';
  end if;

  select * into v_ride
  from public.group_rides as gr
  where gr.id = p_ride_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Group Ride could not be found.';
  end if;

  if v_ride.leader_user_id <> v_caller_id or not public._group_ride_is_active_participant(v_ride.id, v_caller_id) then
    raise exception using errcode = '42501', message = 'Only the active ride leader can view pending join requests.';
  end if;

  return query
  select
    jr.id,
    jr.ride_id,
    jr.requester_user_id,
    p.username,
    coalesce(nullif(pg_catalog.btrim(p.display_name), ''), '@' || p.username),
    jr.join_method,
    jr.status,
    jr.created_at,
    jr.reviewed_at
  from public.group_ride_join_requests as jr
  join public.profiles as p on p.user_id = jr.requester_user_id
  where jr.ride_id = v_ride.id
    and jr.status = 'pending'
  order by jr.created_at asc;
end;
$$;

revoke all on function public.list_group_ride_join_requests(uuid) from public, anon;
grant execute on function public.list_group_ride_join_requests(uuid) to authenticated;

create or replace function public.list_my_group_ride_requests()
returns table (
  request_id uuid,
  ride_id uuid,
  ride_name text,
  group_username text,
  destination text,
  transport_category text,
  ride_status text,
  join_method text,
  status text,
  created_at timestamptz,
  reviewed_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
begin
  v_caller_id := public._group_ride_assert_verified_user();

  return query
  select
    jr.id,
    jr.ride_id,
    gr.name,
    gr.group_username,
    gr.destination,
    gr.transport_category,
    gr.status,
    jr.join_method,
    jr.status,
    jr.created_at,
    jr.reviewed_at
  from public.group_ride_join_requests as jr
  join public.group_rides as gr on gr.id = jr.ride_id
  where jr.requester_user_id = v_caller_id
    and jr.status in ('pending', 'rejected', 'invalidated')
    and jr.created_at >= pg_catalog.clock_timestamp() - interval '7 days'
  order by jr.created_at desc
  limit 20;
end;
$$;

revoke all on function public.list_my_group_ride_requests() from public, anon;
grant execute on function public.list_my_group_ride_requests() to authenticated;

-- ============================================================================
-- 8. Friend Invitations RPCs (Leader-Only Invite Accepted Friends, Explicit Consent)
-- ============================================================================

create or replace function public.invite_friends_to_group_ride(
  p_ride_id uuid,
  p_friend_user_ids uuid[]
)
returns table (
  invitation_id uuid,
  ride_id uuid,
  invited_user_id uuid,
  status text,
  outcome text,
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
  v_target_uid uuid;
  v_low uuid;
  v_high uuid;
  v_existing_part_status text;
  v_existing_inv public.group_ride_friend_invitations%rowtype;
  v_new_inv public.group_ride_friend_invitations%rowtype;
  v_event_id uuid;
  v_distinct_ids uuid[];
begin
  v_caller_id := public._group_ride_assert_verified_user();

  if p_ride_id is null or p_friend_user_ids is null or pg_catalog.array_length(p_friend_user_ids, 1) is null then
    raise exception using errcode = '23514', message = 'Select at least one friend to invite.';
  end if;

  select pg_catalog.array_agg(distinct uid)
  into v_distinct_ids
  from unnest(p_friend_user_ids) as uid
  where uid is not null;

  if v_distinct_ids is null or pg_catalog.array_length(v_distinct_ids, 1) > 20 then
    raise exception using errcode = '23514', message = 'You can invite up to 20 friends at a time.';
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
      message = 'Only the active ride leader can invite friends to this Group Ride.';
  end if;

  if v_ride.status not in ('lobby', 'active') then
    raise exception using errcode = 'P0001', message = 'Friends cannot be invited after a ride ends.';
  end if;

  if not v_ride.allow_friend_invitations then
    raise exception using errcode = 'P0001', message = 'Friend invitations are disabled for this Group Ride.';
  end if;

  foreach v_target_uid in array v_distinct_ids loop
    if v_target_uid = v_caller_id then
      raise exception using errcode = '23514', message = 'You cannot invite yourself to a Group Ride.';
    end if;

    v_low := least(v_caller_id, v_target_uid);
    v_high := greatest(v_caller_id, v_target_uid);

    if not exists (
      select 1
      from public.friendships as f
      where f.user_low = v_low
        and f.user_high = v_high
    ) then
      raise exception using
        errcode = '42501',
        message = 'Only accepted ChaTrack friends can be invited directly to this Group Ride.';
    end if;

    select grp.status into v_existing_part_status
    from public.group_ride_participants as grp
    where grp.ride_id = v_ride.id
      and grp.user_id = v_target_uid
      and grp.status in ('active', 'removed')
    order by grp.created_at desc
    limit 1;

    if v_existing_part_status = 'active' then
      raise exception using errcode = '23505', message = 'One or more selected friends are already in this Group Ride.';
    end if;

    if v_existing_part_status = 'removed' then
      raise exception using errcode = '42501', message = 'A removed rider cannot be re-invited via friend invitation.';
    end if;

    select * into v_existing_inv
    from public.group_ride_friend_invitations as fi
    where fi.ride_id = v_ride.id
      and fi.invited_user_id = v_target_uid
      and fi.status = 'pending'
    for update;

    if found then
      invitation_id := v_existing_inv.id;
      ride_id := v_ride.id;
      invited_user_id := v_target_uid;
      status := v_existing_inv.status;
      outcome := 'already_pending';
      event_id := null;
      return next;
      continue;
    end if;

    insert into public.group_ride_friend_invitations (
      ride_id, inviter_user_id, invited_user_id, status, created_at, updated_at
    )
    values (
      v_ride.id, v_caller_id, v_target_uid, 'pending', v_now, v_now
    )
    returning * into v_new_inv;

    insert into public.group_ride_events (
      ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
    )
    values (
      v_ride.id, v_caller_id, v_target_uid, 'friend_invited',
      pg_catalog.jsonb_build_object('invitation_id', v_new_inv.id),
      v_now
    )
    returning id into v_event_id;

    perform public._group_ride_emit_invalidation(
      'ride_updated',
      v_ride.id,
      array[v_caller_id, v_target_uid]
    );

    invitation_id := v_new_inv.id;
    ride_id := v_ride.id;
    invited_user_id := v_target_uid;
    status := v_new_inv.status;
    outcome := 'created';
    event_id := v_event_id;
    return next;
  end loop;
end;
$$;

revoke all on function public.invite_friends_to_group_ride(uuid, uuid[]) from public, anon;
grant execute on function public.invite_friends_to_group_ride(uuid, uuid[]) to authenticated;

create or replace function public.respond_group_ride_friend_invitation(
  p_invitation_id uuid,
  p_decision text
)
returns table (
  invitation_id uuid,
  ride_id uuid,
  status text,
  responded_at timestamptz,
  event_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_inv public.group_ride_friend_invitations%rowtype;
  v_ride public.group_rides%rowtype;
  v_existing_part_status text;
  v_active_count integer;
  v_event_id uuid;
begin
  v_caller_id := public._group_ride_assert_verified_user();

  if p_invitation_id is null or p_decision not in ('accept', 'decline', 'cancel') then
    raise exception using errcode = '23514', message = 'Invalid friend invitation response.';
  end if;

  select * into v_inv
  from public.group_ride_friend_invitations as fi
  where fi.id = p_invitation_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Group Ride invitation could not be found.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('group_ride:' || v_inv.ride_id::text));

  select * into v_inv
  from public.group_ride_friend_invitations as fi
  where fi.id = p_invitation_id
  for update;

  select * into v_ride
  from public.group_rides as gr
  where gr.id = v_inv.ride_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Group Ride could not be found.';
  end if;

  if v_inv.status <> 'pending' then
    raise exception using errcode = 'P0001', message = 'This Group Ride invitation is no longer pending.';
  end if;

  if p_decision = 'cancel' then
    if v_ride.leader_user_id <> v_caller_id and v_inv.inviter_user_id <> v_caller_id then
      raise exception using errcode = '42501', message = 'Only the ride leader can cancel this invitation.';
    end if;

    update public.group_ride_friend_invitations
    set status = 'cancelled', responded_at = v_now, updated_at = v_now
    where id = v_inv.id
    returning * into v_inv;

    insert into public.group_ride_events (
      ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
    )
    values (
      v_ride.id, v_caller_id, v_inv.invited_user_id, 'friend_invite_cancelled',
      pg_catalog.jsonb_build_object('invitation_id', v_inv.id), v_now
    )
    returning id into v_event_id;

    perform public._group_ride_emit_invalidation(
      'ride_updated',
      v_ride.id,
      array[v_caller_id, v_inv.invited_user_id]
    );

    return query select v_inv.id, v_inv.ride_id, v_inv.status, v_inv.responded_at, v_event_id;
    return;
  end if;

  -- Explicit recipient consent required for accept / decline.
  if v_inv.invited_user_id <> v_caller_id then
    raise exception using errcode = '42501', message = 'Only the invited friend can accept or decline this invitation.';
  end if;

  if p_decision = 'decline' then
    update public.group_ride_friend_invitations
    set status = 'declined', responded_at = v_now, updated_at = v_now
    where id = v_inv.id
    returning * into v_inv;

    insert into public.group_ride_events (
      ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
    )
    values (
      v_ride.id, v_caller_id, v_ride.leader_user_id, 'friend_invite_declined',
      pg_catalog.jsonb_build_object('invitation_id', v_inv.id), v_now
    )
    returning id into v_event_id;

    perform public._group_ride_emit_invalidation(
      'ride_updated',
      v_ride.id,
      array[v_caller_id, v_ride.leader_user_id]
    );

    return query select v_inv.id, v_inv.ride_id, v_inv.status, v_inv.responded_at, v_event_id;
    return;
  end if;

  -- Accept path: enforce ride state + participant status + 20-rider cap.
  if v_ride.status not in ('lobby', 'active') then
    update public.group_ride_friend_invitations
    set status = 'expired', responded_at = v_now, updated_at = v_now
    where id = v_inv.id;
    raise exception using errcode = 'P0001', message = 'This Group Ride has already ended.';
  end if;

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
    raise exception using errcode = '42501', message = 'You were removed from this Group Ride and cannot rejoin.';
  end if;

  select count(*)::integer into v_active_count
  from public.group_ride_participants as grp
  where grp.ride_id = v_ride.id and grp.status = 'active';

  if v_active_count >= least(v_ride.max_participants, 20) then
    raise exception using
      errcode = 'P0001',
      message = 'This Group Ride is full (maximum 20 participants including the leader).';
  end if;

  insert into public.group_ride_participants (
    ride_id, user_id, role, transport_category, status, readiness,
    joined_at, last_active_at, created_at, updated_at
  )
  values (
    v_ride.id, v_caller_id, 'rider', v_ride.transport_category, 'active', 'waiting',
    v_now, v_now, v_now, v_now
  );

  update public.group_ride_friend_invitations
  set status = 'accepted', responded_at = v_now, updated_at = v_now
  where id = v_inv.id
  returning * into v_inv;

  insert into public.group_ride_events (
    ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
  )
  values (
    v_ride.id, v_caller_id, v_ride.leader_user_id, 'friend_invite_accepted',
    pg_catalog.jsonb_build_object('invitation_id', v_inv.id), v_now
  )
  returning id into v_event_id;

  insert into public.group_ride_events (
    ride_id, actor_user_id, target_user_id, event_type, metadata, created_at
  )
  values (
    v_ride.id, v_caller_id, v_caller_id, 'participant_joined',
    pg_catalog.jsonb_build_object('join_method', 'friend_invite'), v_now
  );

  perform public._group_ride_emit_invalidation(
    'participant_joined',
    v_ride.id,
    array[v_caller_id]
  );

  return query select v_inv.id, v_inv.ride_id, v_inv.status, v_inv.responded_at, v_event_id;
end;
$$;

revoke all on function public.respond_group_ride_friend_invitation(uuid, text) from public, anon;
grant execute on function public.respond_group_ride_friend_invitation(uuid, text) to authenticated;

create or replace function public.list_group_ride_friend_invitations(
  p_ride_id uuid
)
returns table (
  invitation_id uuid,
  ride_id uuid,
  invited_user_id uuid,
  invited_username text,
  invited_display_name text,
  status text,
  created_at timestamptz,
  responded_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_ride public.group_rides%rowtype;
begin
  v_caller_id := public._group_ride_assert_verified_user();
  if p_ride_id is null then
    raise exception using errcode = '23514', message = 'Ride ID is required.';
  end if;

  select * into v_ride
  from public.group_rides as gr
  where gr.id = p_ride_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Group Ride could not be found.';
  end if;

  if v_ride.leader_user_id <> v_caller_id or not public._group_ride_is_active_participant(v_ride.id, v_caller_id) then
    raise exception using errcode = '42501', message = 'Only the active ride leader can inspect friend invitations.';
  end if;

  return query
  select
    fi.id,
    fi.ride_id,
    fi.invited_user_id,
    p.username,
    coalesce(nullif(pg_catalog.btrim(p.display_name), ''), '@' || p.username),
    fi.status,
    fi.created_at,
    fi.responded_at
  from public.group_ride_friend_invitations as fi
  join public.profiles as p on p.user_id = fi.invited_user_id
  where fi.ride_id = v_ride.id
    and fi.status = 'pending'
  order by fi.created_at asc;
end;
$$;

revoke all on function public.list_group_ride_friend_invitations(uuid) from public, anon;
grant execute on function public.list_group_ride_friend_invitations(uuid) to authenticated;

create or replace function public.list_my_group_ride_invitations()
returns table (
  invitation_id uuid,
  ride_id uuid,
  ride_name text,
  group_username text,
  destination text,
  transport_category text,
  ride_status text,
  inviter_user_id uuid,
  inviter_username text,
  inviter_display_name text,
  participant_count integer,
  max_participants integer,
  status text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
begin
  v_caller_id := public._group_ride_assert_verified_user();

  return query
  select
    fi.id,
    fi.ride_id,
    gr.name,
    gr.group_username,
    gr.destination,
    gr.transport_category,
    gr.status,
    fi.inviter_user_id,
    ip.username,
    coalesce(nullif(pg_catalog.btrim(ip.display_name), ''), '@' || ip.username),
    (
      select count(*)::integer
      from public.group_ride_participants as grp
      where grp.ride_id = gr.id and grp.status = 'active'
    ),
    gr.max_participants,
    fi.status,
    fi.created_at
  from public.group_ride_friend_invitations as fi
  join public.group_rides as gr on gr.id = fi.ride_id
  join public.profiles as ip on ip.user_id = fi.inviter_user_id
  where fi.invited_user_id = v_caller_id
    and fi.status = 'pending'
    and gr.status in ('lobby', 'active')
  order by fi.created_at desc;
end;
$$;

revoke all on function public.list_my_group_ride_invitations() from public, anon;
grant execute on function public.list_my_group_ride_invitations() to authenticated;
