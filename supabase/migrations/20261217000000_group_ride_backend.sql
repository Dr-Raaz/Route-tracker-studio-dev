-- ChaTrack Group Ride — Phase 2: Backend Architecture, Database & Secure Invitations
-- Additive migration strictly isolated from Family Safety, Private Chat, Friends,
-- normal Live Location Sharing, and local Journey history.
--
-- Security model:
--   * Direct client table access is revoked across all Group Ride tables; all reads
--     and writes go through SECURITY DEFINER RPCs with set search_path = ''.
--   * Invitation bearer tokens and manual join codes are generated with CSPRNG
--     entropy inside PostgreSQL and NEVER stored in plaintext (SHA-256 hashes only).
--   * Raw tokens/codes are returned exclusively to the ride leader at issuance time.
--   * Capacity (max 20 active participants including leader) is enforced transactionally
--     using per-ride advisory locks and row locks.
--   * Real-time updates fan out only metadata invalidations over each active member's
--     authorized private `user:<uid>` Realtime topic.

-- ============================================================================
-- 1. Core Group Ride Tables
-- ============================================================================

create table if not exists public.group_rides (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  name text not null,
  destination text,
  description text,
  transport_category text not null,
  owner_user_id uuid not null references public.profiles (user_id) on delete cascade,
  leader_user_id uuid not null references public.profiles (user_id) on delete cascade,
  sweep_user_id uuid references public.profiles (user_id) on delete set null,
  max_participants integer not null default 20,
  joining_policy text not null default 'invitation-only',
  status text not null default 'lobby',
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  started_at timestamptz,
  ended_at timestamptz,
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  constraint group_rides_name_length
    check (pg_catalog.char_length(pg_catalog.btrim(name, E' \t\r\n')) between 3 and 80),
  constraint group_rides_destination_length
    check (destination is null or pg_catalog.char_length(destination) <= 120),
  constraint group_rides_description_length
    check (description is null or pg_catalog.char_length(description) <= 280),
  constraint group_rides_transport_valid
    check (transport_category in ('motorcycle', 'car', 'bicycle', 'walking')),
  constraint group_rides_max_participants_valid
    check (max_participants between 2 and 20),
  constraint group_rides_joining_policy_valid
    check (joining_policy = 'invitation-only'),
  constraint group_rides_status_valid
    check (status in ('lobby', 'active', 'completed', 'cancelled')),
  constraint group_rides_leader_sweep_distinct
    check (sweep_user_id is null or sweep_user_id <> leader_user_id),
  constraint group_rides_lifecycle_timestamps
    check (
      (status = 'lobby' and started_at is null and ended_at is null)
      or (status = 'active' and started_at is not null and ended_at is null)
      or (status in ('completed', 'cancelled') and ended_at is not null)
    )
);

create index if not exists group_rides_leader_status_idx
  on public.group_rides (leader_user_id, status, created_at desc);

create index if not exists group_rides_status_created_idx
  on public.group_rides (status, created_at desc);

alter table public.group_rides enable row level security;

create table if not exists public.group_ride_invitations (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  ride_id uuid not null references public.group_rides (id) on delete cascade,
  created_by uuid not null references public.profiles (user_id) on delete cascade,
  token_hash text not null unique,
  code_hash text not null unique,
  code_hint text not null,
  label text,
  max_uses integer not null default 20,
  use_count integer not null default 0,
  status text not null default 'active',
  expires_at timestamptz not null,
  revoked_at timestamptz,
  revoked_by uuid references public.profiles (user_id) on delete set null,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  constraint group_ride_invitations_token_hash_format
    check (token_hash ~ '^[0-9a-f]{64}$'),
  constraint group_ride_invitations_code_hash_format
    check (code_hash ~ '^[0-9a-f]{64}$'),
  constraint group_ride_invitations_label_length
    check (label is null or pg_catalog.char_length(label) <= 60),
  constraint group_ride_invitations_max_uses_valid
    check (max_uses between 1 and 20),
  constraint group_ride_invitations_use_count_valid
    check (use_count >= 0 and use_count <= max_uses),
  constraint group_ride_invitations_status_valid
    check (status in ('active', 'revoked', 'exhausted', 'expired')),
  constraint group_ride_invitations_revocation_consistency
    check (
      (status = 'revoked' and revoked_at is not null)
      or (status <> 'revoked' and revoked_at is null)
    )
);

create index if not exists group_ride_invitations_ride_status_idx
  on public.group_ride_invitations (ride_id, status, created_at desc);

alter table public.group_ride_invitations enable row level security;

create table if not exists public.group_ride_participants (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  ride_id uuid not null references public.group_rides (id) on delete cascade,
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  role text not null default 'rider',
  transport_category text not null,
  status text not null default 'active',
  readiness text not null default 'waiting',
  invitation_id uuid references public.group_ride_invitations (id) on delete set null,
  joined_at timestamptz not null default pg_catalog.clock_timestamp(),
  left_at timestamptz,
  last_active_at timestamptz not null default pg_catalog.clock_timestamp(),
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  constraint group_ride_participants_role_valid
    check (role in ('leader', 'sweep', 'rider')),
  constraint group_ride_participants_transport_valid
    check (transport_category in ('motorcycle', 'car', 'bicycle', 'walking')),
  constraint group_ride_participants_status_valid
    check (status in ('active', 'left', 'removed')),
  constraint group_ride_participants_readiness_valid
    check (readiness in ('waiting', 'ready')),
  constraint group_ride_participants_left_consistency
    check (
      (status = 'active' and left_at is null)
      or (status <> 'active' and left_at is not null)
    )
);

create unique index if not exists group_ride_participants_one_active_per_user
  on public.group_ride_participants (ride_id, user_id)
  where status = 'active';

create unique index if not exists group_ride_participants_one_active_leader
  on public.group_ride_participants (ride_id)
  where status = 'active' and role = 'leader';

create unique index if not exists group_ride_participants_one_active_sweep
  on public.group_ride_participants (ride_id)
  where status = 'active' and role = 'sweep';

create index if not exists group_ride_participants_user_status_idx
  on public.group_ride_participants (user_id, status, joined_at desc);

alter table public.group_ride_participants enable row level security;

create table if not exists public.group_ride_invitation_redemptions (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  invitation_id uuid not null references public.group_ride_invitations (id) on delete cascade,
  ride_id uuid not null references public.group_rides (id) on delete cascade,
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  redeemed_at timestamptz not null default pg_catalog.clock_timestamp()
);

create index if not exists group_ride_invitation_redemptions_invite_idx
  on public.group_ride_invitation_redemptions (invitation_id, redeemed_at desc);

alter table public.group_ride_invitation_redemptions enable row level security;

create table if not exists public.group_ride_events (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  ride_id uuid not null references public.group_rides (id) on delete cascade,
  actor_user_id uuid references public.profiles (user_id) on delete set null,
  target_user_id uuid references public.profiles (user_id) on delete set null,
  event_type text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  constraint group_ride_events_type_valid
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
        'invitation_created',
        'invitation_revoked',
        'fuel_requested',
        'break_requested',
        'help_requested',
        'sos_requested'
      )
    )
);

create index if not exists group_ride_events_ride_created_idx
  on public.group_ride_events (ride_id, created_at desc);

alter table public.group_ride_events enable row level security;

-- Latest live location state per rider inside a ride (schema foundation for Phase 4).
-- Bounded to one row per (ride_id, user_id), with mock coordinates blocked at DB level.
create table if not exists public.group_ride_location_latest (
  ride_id uuid not null references public.group_rides (id) on delete cascade,
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  latitude double precision not null,
  longitude double precision not null,
  accuracy_m double precision,
  speed_mps double precision,
  heading_deg double precision,
  source text not null default 'gps',
  is_mock boolean not null default false,
  captured_at timestamptz not null,
  received_at timestamptz not null default pg_catalog.clock_timestamp(),
  primary key (ride_id, user_id),
  constraint group_ride_location_lat_valid
    check (latitude >= -90 and latitude <= 90),
  constraint group_ride_location_lng_valid
    check (longitude >= -180 and longitude <= 180),
  constraint group_ride_location_accuracy_valid
    check (accuracy_m is null or (accuracy_m >= 0 and accuracy_m <= 100000)),
  constraint group_ride_location_speed_valid
    check (speed_mps is null or (speed_mps >= 0 and speed_mps <= 200)),
  constraint group_ride_location_heading_valid
    check (heading_deg is null or (heading_deg >= 0 and heading_deg <= 360)),
  constraint group_ride_location_source_valid
    check (source in ('gps', 'network', 'fused')),
  constraint group_ride_location_no_mock
    check (is_mock = false)
);

alter table public.group_ride_location_latest enable row level security;

-- ============================================================================
-- 2. Defense-in-depth Table Grants & RLS Policies
-- ============================================================================

revoke all on table public.group_rides from public, anon, authenticated;
revoke all on table public.group_ride_invitations from public, anon, authenticated;
revoke all on table public.group_ride_participants from public, anon, authenticated;
revoke all on table public.group_ride_invitation_redemptions from public, anon, authenticated;
revoke all on table public.group_ride_events from public, anon, authenticated;
revoke all on table public.group_ride_location_latest from public, anon, authenticated;

-- Internal membership helpers (SECURITY DEFINER, private to database functions).
create or replace function public._group_ride_assert_verified_user()
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
begin
  v_uid := (select auth.uid());
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (
       select 1 from public.profiles as p where p.user_id = v_uid
     ) then
    raise exception using
      errcode = '42501',
      message = 'A verified ChaTrack account and profile are required for Group Ride actions.';
  end if;
  return v_uid;
end;
$$;

revoke all on function public._group_ride_assert_verified_user() from public, anon, authenticated;

create or replace function public._group_ride_is_active_participant(
  p_ride_id uuid,
  p_user_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.group_ride_participants as grp
    where grp.ride_id = p_ride_id
      and grp.user_id = p_user_id
      and grp.status = 'active'
  );
$$;

revoke all on function public._group_ride_is_active_participant(uuid, uuid) from public, anon, authenticated;

-- Policies enforce participant-only access if table reads are ever permitted,
-- while invitations and redemptions remain completely inaccessible via table queries.
drop policy if exists group_rides_participant_select on public.group_rides;
create policy group_rides_participant_select
  on public.group_rides
  for select
  to authenticated
  using (
    (select public.is_verified_profile_owner())
    and public._group_ride_is_active_participant(id, (select auth.uid()))
  );

drop policy if exists group_ride_participants_member_select on public.group_ride_participants;
create policy group_ride_participants_member_select
  on public.group_ride_participants
  for select
  to authenticated
  using (
    (select public.is_verified_profile_owner())
    and public._group_ride_is_active_participant(ride_id, (select auth.uid()))
  );

drop policy if exists group_ride_events_member_select on public.group_ride_events;
create policy group_ride_events_member_select
  on public.group_ride_events
  for select
  to authenticated
  using (
    (select public.is_verified_profile_owner())
    and public._group_ride_is_active_participant(ride_id, (select auth.uid()))
  );

drop policy if exists group_ride_location_latest_member_select on public.group_ride_location_latest;
create policy group_ride_location_latest_member_select
  on public.group_ride_location_latest
  for select
  to authenticated
  using (
    (select public.is_verified_profile_owner())
    and public._group_ride_is_active_participant(ride_id, (select auth.uid()))
  );

-- Explicit deny policies for client table access on sensitive invitation tables.
drop policy if exists group_ride_invitations_no_direct_select on public.group_ride_invitations;
create policy group_ride_invitations_no_direct_select
  on public.group_ride_invitations
  for select
  to authenticated
  using (false);

drop policy if exists group_ride_redemptions_no_direct_select on public.group_ride_invitation_redemptions;
create policy group_ride_redemptions_no_direct_select
  on public.group_ride_invitation_redemptions
  for select
  to authenticated
  using (false);

-- ============================================================================
-- 3. Internal Helpers (Hashing, Secret Generation, Realtime Fan-Out, Shaping)
-- ============================================================================

create or replace function public._group_ride_sha256_hex(p_value text)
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

revoke all on function public._group_ride_sha256_hex(text) from public, anon, authenticated;

create or replace function public._group_ride_normalize_code(p_raw text)
returns text
language sql
immutable
security definer
set search_path = ''
as $$
  select pg_catalog.upper(
    pg_catalog.regexp_replace(pg_catalog.btrim(p_raw), '[^A-Za-z0-9]', '', 'g')
  );
$$;

revoke all on function public._group_ride_normalize_code(text) from public, anon, authenticated;

create or replace function public._group_ride_generate_manual_code()
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_entropy bytea;
  v_chars text := '';
  v_idx integer;
  v_pos integer;
begin
  -- 16 CSPRNG bytes from OS-backed UUID v4; take 12 unambiguous 5-bit symbols (60 bits entropy).
  v_entropy := pg_catalog.decode(
    pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''),
    'hex'
  );
  for v_idx in 0..11 loop
    v_pos := (pg_catalog.get_byte(v_entropy, v_idx) & 31) + 1;
    v_chars := v_chars || pg_catalog.substr(v_alphabet, v_pos, 1);
  end loop;
  return 'GRP-' || pg_catalog.substr(v_chars, 1, 4) || '-' || pg_catalog.substr(v_chars, 5, 4) || '-' || pg_catalog.substr(v_chars, 9, 4);
end;
$$;

revoke all on function public._group_ride_generate_manual_code() from public, anon, authenticated;

create or replace function public._group_ride_emit_invalidation(
  p_kind text,
  p_ride_id uuid,
  p_extra_user_ids uuid[] default array[]::uuid[]
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_payload jsonb;
begin
  -- Metadata-only invalidation signal. Never include tokens, codes, or coordinates.
  v_payload := pg_catalog.jsonb_build_object(
    'kind', p_kind,
    'ride_id', p_ride_id::text
  );

  for v_uid in
    select distinct member_uid
    from (
      select grp.user_id as member_uid
      from public.group_ride_participants as grp
      where grp.ride_id = p_ride_id
        and grp.status = 'active'
      union all
      select unnest(coalesce(p_extra_user_ids, array[]::uuid[])) as member_uid
    ) as recipients
    where member_uid is not null
  loop
    perform realtime.send(
      payload => v_payload,
      event => 'group_ride_invalidation',
      topic => 'user:' || v_uid::text,
      private => true
    );
  end loop;
end;
$$;

revoke all on function public._group_ride_emit_invalidation(text, uuid, uuid[]) from public, anon, authenticated;

create or replace function public._group_ride_participants_json(p_ride_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'user_id', grp.user_id,
        'display_name', coalesce(nullif(pg_catalog.btrim(p.display_name), ''), '@' || p.username),
        'username', p.username,
        'role', grp.role,
        'transport_category', grp.transport_category,
        'readiness', grp.readiness,
        'joined_at', grp.joined_at,
        'last_active_at', grp.last_active_at
      )
      order by
        case grp.role when 'leader' then 0 when 'sweep' then 1 else 2 end,
        grp.joined_at asc
    ),
    '[]'::jsonb
  )
  from public.group_ride_participants as grp
  join public.profiles as p on p.user_id = grp.user_id
  where grp.ride_id = p_ride_id
    and grp.status = 'active';
$$;

revoke all on function public._group_ride_participants_json(uuid) from public, anon, authenticated;

create or replace function public._group_ride_events_json(p_ride_id uuid, p_limit integer default 20)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    pg_catalog.jsonb_agg(item order by item_created desc),
    '[]'::jsonb
  )
  from (
    select
      e.created_at as item_created,
      pg_catalog.jsonb_build_object(
        'id', e.id,
        'event_type', e.event_type,
        'actor_user_id', e.actor_user_id,
        'actor_display_name', coalesce(nullif(pg_catalog.btrim(ap.display_name), ''), case when ap.username is not null then '@' || ap.username else null end),
        'target_user_id', e.target_user_id,
        'target_display_name', coalesce(nullif(pg_catalog.btrim(tp.display_name), ''), case when tp.username is not null then '@' || tp.username else null end),
        'metadata', e.metadata,
        'created_at', e.created_at
      ) as item
    from public.group_ride_events as e
    left join public.profiles as ap on ap.user_id = e.actor_user_id
    left join public.profiles as tp on tp.user_id = e.target_user_id
    where e.ride_id = p_ride_id
    order by e.created_at desc
    limit greatest(1, least(coalesce(p_limit, 20), 50))
  ) as sub;
$$;

revoke all on function public._group_ride_events_json(uuid, integer) from public, anon, authenticated;

-- ============================================================================
-- 4. Public Transactional RPCs (Authenticated + Verified Profile Required)
-- ============================================================================

-- 4.1 Create Group Ride (creator automatically becomes Leader)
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
    'invitation-only',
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

-- 4.2 Create Invitation (Leader-only; raw secrets returned ONLY in this response, hashed in DB)
create or replace function public.create_group_ride_invitation(
  p_ride_id uuid,
  p_expires_in_hours integer default 24,
  p_max_uses integer default 20,
  p_label text default null
)
returns table (
  invitation_id uuid,
  ride_id uuid,
  invite_token text,
  invite_code text,
  code_hint text,
  label text,
  max_uses integer,
  use_count integer,
  status text,
  expires_at timestamptz,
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
  v_hours integer;
  v_max_uses integer;
  v_label text;
  v_raw_token text;
  v_raw_code text;
  v_norm_code text;
  v_token_hash text;
  v_code_hash text;
  v_hint text;
  v_expires_at timestamptz;
  v_inv public.group_ride_invitations%rowtype;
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
      message = 'Only the active ride leader can create Group Ride invitations.';
  end if;

  if v_ride.status not in ('lobby', 'active') then
    raise exception using
      errcode = 'P0001',
      message = 'Invitations cannot be created for a completed or cancelled ride.';
  end if;

  v_hours := coalesce(p_expires_in_hours, 24);
  if v_hours < 1 or v_hours > 168 then
    raise exception using
      errcode = '23514',
      message = 'Invitation expiry must be between 1 and 168 hours.';
  end if;

  v_max_uses := coalesce(p_max_uses, v_ride.max_participants);
  if v_max_uses < 1 or v_max_uses > 20 then
    raise exception using
      errcode = '23514',
      message = 'Invitation max uses must be between 1 and 20.';
  end if;

  v_label := nullif(pg_catalog.btrim(coalesce(p_label, ''), E' \t\r\n'), '');
  if v_label is not null and pg_catalog.char_length(v_label) > 60 then
    raise exception using
      errcode = '23514',
      message = 'Invitation label must be 60 characters or fewer.';
  end if;

  v_raw_token := 'gri_' || pg_catalog.replace(
    pg_catalog.gen_random_uuid()::text || pg_catalog.gen_random_uuid()::text,
    '-',
    ''
  );
  v_raw_code := public._group_ride_generate_manual_code();
  v_norm_code := public._group_ride_normalize_code(v_raw_code);
  v_token_hash := public._group_ride_sha256_hex(v_raw_token);
  v_code_hash := public._group_ride_sha256_hex(v_norm_code);
  v_hint := 'GRP-••••-' || pg_catalog.right(v_raw_code, 4);
  v_expires_at := v_now + pg_catalog.make_interval(hours => v_hours);

  insert into public.group_ride_invitations (
    ride_id,
    created_by,
    token_hash,
    code_hash,
    code_hint,
    label,
    max_uses,
    use_count,
    status,
    expires_at,
    created_at,
    updated_at
  )
  values (
    v_ride.id,
    v_caller_id,
    v_token_hash,
    v_code_hash,
    v_hint,
    v_label,
    v_max_uses,
    0,
    'active',
    v_expires_at,
    v_now,
    v_now
  )
  returning * into v_inv;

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
    'invitation_created',
    pg_catalog.jsonb_build_object(
      'invitation_id', v_inv.id,
      'code_hint', v_hint,
      'max_uses', v_max_uses,
      'expires_at', v_expires_at
    ),
    v_now
  );

  perform public._group_ride_emit_invalidation('invitation_updated', v_ride.id);

  return query
  select
    v_inv.id,
    v_inv.ride_id,
    v_raw_token,
    v_raw_code,
    v_inv.code_hint,
    v_inv.label,
    v_inv.max_uses,
    v_inv.use_count,
    v_inv.status,
    v_inv.expires_at,
    v_inv.created_at;
end;
$$;

revoke all on function public.create_group_ride_invitation(uuid, integer, integer, text) from public, anon;
grant execute on function public.create_group_ride_invitation(uuid, integer, integer, text) to authenticated;

-- 4.3 Redeem Invitation (Verified User; Transactional 20-Rider Cap; Never Accepts Bare Ride ID)
create or replace function public.redeem_group_ride_invitation(
  p_token text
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
  events jsonb,
  joined_event_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_trimmed text;
  v_normalized_code text;
  v_token_hash text;
  v_code_hash text;
  v_inv public.group_ride_invitations%rowtype;
  v_ride public.group_rides%rowtype;
  v_active_count integer;
  v_existing_status text;
  v_event_id uuid;
begin
  v_caller_id := public._group_ride_assert_verified_user();

  v_trimmed := pg_catalog.btrim(coalesce(p_token, ''), E' \t\r\n');
  if pg_catalog.char_length(v_trimmed) < 6 or pg_catalog.char_length(v_trimmed) > 256 then
    raise exception using
      errcode = '23514',
      message = 'Enter a valid invitation code or link from the ride leader.';
  end if;

  -- Explicitly reject bare numeric ride IDs or UUIDs so riders cannot bypass invitations.
  if v_trimmed ~ '^\d{1,12}$'
     or v_trimmed ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or v_trimmed ~* '^(ride|ride_id|rideId)[:=]' then
    raise exception using
      errcode = '42501',
      message = 'Access denied: Group Rides are invitation-only and cannot be joined with a bare ride ID.';
  end if;

  v_token_hash := public._group_ride_sha256_hex(v_trimmed);
  v_normalized_code := public._group_ride_normalize_code(v_trimmed);
  v_code_hash := public._group_ride_sha256_hex(v_normalized_code);

  select * into v_inv
  from public.group_ride_invitations as inv
  where inv.token_hash = v_token_hash
     or inv.code_hash = v_code_hash
  limit 1;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Invitation code or link is invalid.';
  end if;

  -- Serialize all joins/revocations/starts/ends per ride before re-checking state.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('group_ride:' || v_inv.ride_id::text));

  select * into v_inv
  from public.group_ride_invitations as inv
  where inv.id = v_inv.id
  for update;

  select * into v_ride
  from public.group_rides as gr
  where gr.id = v_inv.ride_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Group Ride could not be found.';
  end if;

  if v_inv.status = 'revoked' or v_inv.revoked_at is not null then
    raise exception using
      errcode = 'P0001',
      message = 'This invitation has been revoked by the ride leader.';
  end if;

  if v_inv.status = 'expired' or v_inv.expires_at <= v_now then
    if v_inv.status = 'active' then
      update public.group_ride_invitations
      set status = 'expired', updated_at = v_now
      where id = v_inv.id;
    end if;
    raise exception using
      errcode = 'P0001',
      message = 'This invitation has expired. Ask the ride leader for a fresh invite.';
  end if;

  if v_inv.status = 'exhausted' or v_inv.use_count >= v_inv.max_uses then
    if v_inv.status = 'active' then
      update public.group_ride_invitations
      set status = 'exhausted', updated_at = v_now
      where id = v_inv.id;
    end if;
    raise exception using
      errcode = 'P0001',
      message = 'This invitation has reached its maximum number of uses.';
  end if;

  if v_ride.status not in ('lobby', 'active') then
    raise exception using
      errcode = 'P0001',
      message = 'This Group Ride has already ended and can no longer be joined.';
  end if;

  select grp.status into v_existing_status
  from public.group_ride_participants as grp
  where grp.ride_id = v_ride.id
    and grp.user_id = v_caller_id
    and grp.status in ('active', 'removed')
  order by grp.created_at desc
  limit 1;

  if v_existing_status = 'active' then
    raise exception using
      errcode = '23505',
      message = 'You are already an active participant in this Group Ride.';
  end if;

  if v_existing_status = 'removed' then
    raise exception using
      errcode = '42501',
      message = 'You were removed from this Group Ride and cannot rejoin without leader restoration.';
  end if;

  select count(*)::integer into v_active_count
  from public.group_ride_participants as grp
  where grp.ride_id = v_ride.id
    and grp.status = 'active';

  if v_active_count >= least(v_ride.max_participants, 20) then
    raise exception using
      errcode = 'P0001',
      message = 'This Group Ride is full (maximum 20 participants including the leader).';
  end if;

  insert into public.group_ride_participants (
    ride_id,
    user_id,
    role,
    transport_category,
    status,
    readiness,
    invitation_id,
    joined_at,
    last_active_at,
    created_at,
    updated_at
  )
  values (
    v_ride.id,
    v_caller_id,
    'rider',
    v_ride.transport_category,
    'active',
    'waiting',
    v_inv.id,
    v_now,
    v_now,
    v_now,
    v_now
  );

  insert into public.group_ride_invitation_redemptions (
    invitation_id,
    ride_id,
    user_id,
    redeemed_at
  )
  values (
    v_inv.id,
    v_ride.id,
    v_caller_id,
    v_now
  );

  update public.group_ride_invitations
  set
    use_count = use_count + 1,
    status = case when use_count + 1 >= max_uses then 'exhausted' else status end,
    updated_at = v_now
  where id = v_inv.id;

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
    'participant_joined',
    pg_catalog.jsonb_build_object('invitation_id', v_inv.id),
    v_now
  )
  returning id into v_event_id;

  perform public._group_ride_emit_invalidation('participant_joined', v_ride.id);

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
    public._group_ride_events_json(v_ride.id, 20),
    v_event_id;
end;
$$;

revoke all on function public.redeem_group_ride_invitation(text) from public, anon;
grant execute on function public.redeem_group_ride_invitation(text) to authenticated;

-- 4.4 Revoke Invitation (Leader-only)
create or replace function public.revoke_group_ride_invitation(
  p_invitation_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_inv public.group_ride_invitations%rowtype;
  v_ride public.group_rides%rowtype;
begin
  v_caller_id := public._group_ride_assert_verified_user();
  if p_invitation_id is null then
    raise exception using errcode = '23514', message = 'Invitation ID is required.';
  end if;

  select * into v_inv
  from public.group_ride_invitations as inv
  where inv.id = p_invitation_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Invitation could not be found.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('group_ride:' || v_inv.ride_id::text));

  select * into v_ride
  from public.group_rides as gr
  where gr.id = v_inv.ride_id
  for update;

  if v_ride.leader_user_id <> v_caller_id or not public._group_ride_is_active_participant(v_ride.id, v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'Only the active ride leader can revoke invitations.';
  end if;

  update public.group_ride_invitations
  set
    status = 'revoked',
    revoked_at = coalesce(revoked_at, v_now),
    revoked_by = coalesce(revoked_by, v_caller_id),
    updated_at = v_now
  where id = v_inv.id
    and status <> 'revoked';

  if found then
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
      'invitation_revoked',
      pg_catalog.jsonb_build_object('invitation_id', v_inv.id, 'code_hint', v_inv.code_hint),
      v_now
    );

    perform public._group_ride_emit_invalidation('invitation_updated', v_ride.id);
  end if;

  return true;
end;
$$;

revoke all on function public.revoke_group_ride_invitation(uuid) from public, anon;
grant execute on function public.revoke_group_ride_invitation(uuid) to authenticated;

-- 4.5 Start Group Ride (Leader-only; lobby -> active)
create or replace function public.start_group_ride(
  p_ride_id uuid
)
returns table (
  ride_id uuid,
  status text,
  started_at timestamptz,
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
      message = 'Only the active ride leader can start the Group Ride.';
  end if;

  if v_ride.status <> 'lobby' then
    raise exception using
      errcode = 'P0001',
      message = 'Only a ride in Lobby status can be started.';
  end if;

  update public.group_rides
  set
    status = 'active',
    started_at = v_now,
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
    'ride_started',
    '{}'::jsonb,
    v_now
  )
  returning id into v_event_id;

  perform public._group_ride_emit_invalidation('ride_updated', v_ride.id);

  return query
  select
    v_ride.id,
    v_ride.status,
    v_ride.started_at,
    v_ride.updated_at,
    v_event_id;
end;
$$;

revoke all on function public.start_group_ride(uuid) from public, anon;
grant execute on function public.start_group_ride(uuid) to authenticated;

-- 4.6 End Group Ride (Leader-only; active -> completed, lobby -> cancelled; preserves participants & events)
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

  -- Close remaining active invitations so finished rides cannot accept late joins.
  update public.group_ride_invitations
  set
    status = 'revoked',
    revoked_at = v_now,
    revoked_by = v_caller_id,
    updated_at = v_now
  where ride_id = v_ride.id
    and status = 'active';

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

-- 4.7 Leave Group Ride (Leader with other riders must transfer leadership first; sole leader closes ride cleanly)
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

  -- If the sole leader leaves, close the open ride cleanly so no leaderless lobby/active ride lingers.
  if v_ride.leader_user_id = v_caller_id and v_other_active_count = 0 then
    update public.group_rides
    set
      status = case when status = 'active' then 'completed' else 'cancelled' end,
      ended_at = v_now,
      updated_at = v_now
    where id = v_ride.id
    returning * into v_ride;

    update public.group_ride_invitations
    set
      status = 'revoked',
      revoked_at = v_now,
      revoked_by = v_caller_id,
      updated_at = v_now
    where ride_id = v_ride.id
      and status = 'active';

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

-- 4.8 Update Roles (Leader-only: assign/clear Sweep and/or transfer Leadership)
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

    -- Demote current leader first so partial unique index on role='leader' holds.
    update public.group_ride_participants
    set role = 'rider', updated_at = v_now
    where ride_id = v_ride.id
      and user_id = v_ride.leader_user_id
      and status = 'active';

    -- If promoted user was sweep, clear sweep on group_rides & participant row first.
    if v_ride.sweep_user_id = p_new_leader_user_id then
      update public.group_rides
      set sweep_user_id = null, updated_at = v_now
      where id = v_ride.id
      returning * into v_ride;
    end if;

    update public.group_ride_participants
    set role = 'leader', updated_at = v_now
    where ride_id = v_ride.id
      and user_id = p_new_leader_user_id
      and status = 'active';

    update public.group_rides
    set leader_user_id = p_new_leader_user_id, updated_at = v_now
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
      p_new_leader_user_id,
      'leader_changed',
      pg_catalog.jsonb_build_object('previous_leader_user_id', v_caller_id),
      v_now
    )
    returning id into v_latest_event_id;
  end if;

  if coalesce(p_clear_sweep, false) then
    if v_ride.sweep_user_id is not null then
      update public.group_ride_participants
      set role = 'rider', updated_at = v_now
      where ride_id = v_ride.id
        and status = 'active'
        and role = 'sweep';

      update public.group_rides
      set sweep_user_id = null, updated_at = v_now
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
        '{}'::jsonb,
        v_now
      )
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
      update public.group_ride_participants
      set role = 'rider', updated_at = v_now
      where ride_id = v_ride.id
        and status = 'active'
        and role = 'sweep';

      update public.group_ride_participants
      set role = 'sweep', updated_at = v_now
      where ride_id = v_ride.id
        and user_id = v_effective_sweep
        and status = 'active';

      update public.group_rides
      set sweep_user_id = v_effective_sweep, updated_at = v_now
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
        v_effective_sweep,
        'sweep_changed',
        '{}'::jsonb,
        v_now
      )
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

-- 4.9 Participant Readiness Toggle (Active participant in lobby)
create or replace function public.set_group_ride_readiness(
  p_ride_id uuid,
  p_readiness text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_ride public.group_rides%rowtype;
begin
  v_caller_id := public._group_ride_assert_verified_user();
  if p_ride_id is null or p_readiness not in ('waiting', 'ready') then
    raise exception using errcode = '23514', message = 'Invalid readiness value.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('group_ride:' || p_ride_id::text));

  select * into v_ride
  from public.group_rides as gr
  where gr.id = p_ride_id;

  if not found or v_ride.status not in ('lobby', 'active') then
    raise exception using errcode = 'P0001', message = 'Ride is not open for readiness updates.';
  end if;

  update public.group_ride_participants
  set
    readiness = p_readiness,
    last_active_at = v_now,
    updated_at = v_now
  where ride_id = p_ride_id
    and user_id = v_caller_id
    and status = 'active';

  if not found then
    raise exception using errcode = '42501', message = 'Only active participants can update readiness.';
  end if;

  perform public._group_ride_emit_invalidation('ride_updated', p_ride_id);
  return true;
end;
$$;

revoke all on function public.set_group_ride_readiness(uuid, text) from public, anon;
grant execute on function public.set_group_ride_readiness(uuid, text) to authenticated;

-- 4.10 Read RPCs (Scoped strictly to authorized members / leader)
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

create or replace function public.list_group_ride_invitations(
  p_ride_id uuid
)
returns table (
  invitation_id uuid,
  ride_id uuid,
  code_hint text,
  label text,
  max_uses integer,
  use_count integer,
  status text,
  expires_at timestamptz,
  revoked_at timestamptz,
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
    raise exception using
      errcode = '42501',
      message = 'Only the active ride leader can inspect Group Ride invitations.';
  end if;

  return query
  select
    inv.id,
    inv.ride_id,
    inv.code_hint,
    inv.label,
    inv.max_uses,
    inv.use_count,
    case
      when inv.status = 'active' and inv.expires_at <= v_now then 'expired'
      when inv.status = 'active' and inv.use_count >= inv.max_uses then 'exhausted'
      else inv.status
    end as effective_status,
    inv.expires_at,
    inv.revoked_at,
    inv.created_at
  from public.group_ride_invitations as inv
  where inv.ride_id = v_ride.id
  order by inv.created_at desc;
end;
$$;

revoke all on function public.list_group_ride_invitations(uuid) from public, anon;
grant execute on function public.list_group_ride_invitations(uuid) to authenticated;
