-- Stage 6: Family Safety (For Parents & For Kids)
-- Additive migration preserving existing friendships, normal chat, and normal location sharing.
-- Enforces one-way Family location authorization (inviter/parent -> accepting recipient/child),
-- mandatory persisted consent acceptance records, non-friend Family chat/presence support,
-- and atomic revocation + live-location purge.

-- ============================================================================
-- 1. Core Family Tables
-- ============================================================================

create table if not exists public.family_groups (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  organizer_user_id uuid not null unique references public.profiles (user_id) on delete cascade,
  name text not null default 'Family',
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  constraint family_groups_name_length
    check (pg_catalog.char_length(pg_catalog.btrim(name, E' \t\r\n')) between 1 and 60)
);

alter table public.family_groups enable row level security;

create table if not exists public.family_invitations (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  group_id uuid not null references public.family_groups (id) on delete cascade,
  inviter_user_id uuid not null references public.profiles (user_id) on delete cascade,
  recipient_user_id uuid not null references public.profiles (user_id) on delete cascade,
  status text not null default 'pending',
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  expires_at timestamptz not null default (pg_catalog.clock_timestamp() + interval '7 days'),
  responded_at timestamptz,
  constraint family_invitations_distinct_users
    check (inviter_user_id <> recipient_user_id),
  constraint family_invitations_status_valid
    check (status in ('pending', 'accepted', 'declined', 'canceled', 'expired')),
  constraint family_invitations_responded_at_consistency
    check (
      (status = 'pending' and responded_at is null)
      or (status <> 'pending' and responded_at is not null)
    )
);

create unique index if not exists family_invitations_one_pending_per_group_recipient
  on public.family_invitations (group_id, recipient_user_id)
  where status = 'pending';

create index if not exists family_invitations_recipient_status_created_idx
  on public.family_invitations (recipient_user_id, status, created_at desc);

create index if not exists family_invitations_inviter_status_created_idx
  on public.family_invitations (inviter_user_id, status, created_at desc);

alter table public.family_invitations enable row level security;

create table if not exists public.family_memberships (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  group_id uuid not null references public.family_groups (id) on delete cascade,
  organizer_user_id uuid not null references public.profiles (user_id) on delete cascade,
  member_user_id uuid not null references public.profiles (user_id) on delete cascade,
  invitation_id uuid references public.family_invitations (id) on delete set null,
  role text not null default 'member',
  status text not null default 'active',
  joined_at timestamptz not null default pg_catalog.clock_timestamp(),
  revoked_at timestamptz,
  revoked_by uuid references public.profiles (user_id) on delete set null,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  constraint family_memberships_distinct_users
    check (organizer_user_id <> member_user_id),
  constraint family_memberships_role_valid
    check (role in ('member')),
  constraint family_memberships_status_valid
    check (status in ('active', 'revoked')),
  constraint family_memberships_revocation_consistency
    check (
      (status = 'active' and revoked_at is null)
      or (status = 'revoked' and revoked_at is not null)
    )
);

create unique index if not exists family_memberships_one_active_per_group_member
  on public.family_memberships (group_id, member_user_id)
  where status = 'active';

create unique index if not exists family_memberships_one_active_per_organizer_member
  on public.family_memberships (organizer_user_id, member_user_id)
  where status = 'active';

create index if not exists family_memberships_member_status_idx
  on public.family_memberships (member_user_id, status, joined_at desc);

alter table public.family_memberships enable row level security;

create table if not exists public.family_consent_records (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  invitation_id uuid not null unique references public.family_invitations (id) on delete cascade,
  membership_id uuid not null unique references public.family_memberships (id) on delete cascade,
  group_id uuid not null references public.family_groups (id) on delete cascade,
  inviter_user_id uuid not null references public.profiles (user_id) on delete cascade,
  recipient_user_id uuid not null references public.profiles (user_id) on delete cascade,
  consent_version text not null,
  consent_summary text not null,
  accepted_at timestamptz not null default pg_catalog.clock_timestamp(),
  constraint family_consent_records_distinct_users
    check (inviter_user_id <> recipient_user_id),
  constraint family_consent_records_version_valid
    check (pg_catalog.char_length(pg_catalog.btrim(consent_version, E' \t\r\n')) between 3 and 64),
  constraint family_consent_records_summary_valid
    check (pg_catalog.char_length(pg_catalog.btrim(consent_summary, E' \t\r\n')) between 16 and 4000)
);

alter table public.family_consent_records enable row level security;

create table if not exists public.family_location_authorizations (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  membership_id uuid not null unique references public.family_memberships (id) on delete cascade,
  group_id uuid not null references public.family_groups (id) on delete cascade,
  viewer_user_id uuid not null references public.profiles (user_id) on delete cascade,
  subject_user_id uuid not null references public.profiles (user_id) on delete cascade,
  status text not null default 'active',
  granted_at timestamptz not null default pg_catalog.clock_timestamp(),
  revoked_at timestamptz,
  revoked_by uuid references public.profiles (user_id) on delete set null,
  constraint family_location_auth_distinct_users
    check (viewer_user_id <> subject_user_id),
  constraint family_location_auth_status_valid
    check (status in ('active', 'revoked')),
  constraint family_location_auth_revocation_consistency
    check (
      (status = 'active' and revoked_at is null)
      or (status = 'revoked' and revoked_at is not null)
    )
);

create unique index if not exists family_location_auth_one_active_pair
  on public.family_location_authorizations (viewer_user_id, subject_user_id)
  where status = 'active';

create index if not exists family_location_auth_subject_status_idx
  on public.family_location_authorizations (subject_user_id, status);

alter table public.family_location_authorizations enable row level security;

create table if not exists public.family_live_locations (
  user_id uuid primary key references public.profiles (user_id) on delete cascade,
  latitude double precision not null,
  longitude double precision not null,
  accuracy_m double precision,
  heading double precision,
  speed double precision,
  captured_at timestamptz not null,
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  constraint family_live_locations_latitude_valid
    check (latitude >= -90 and latitude <= 90),
  constraint family_live_locations_longitude_valid
    check (longitude >= -180 and longitude <= 180),
  constraint family_live_locations_accuracy_valid
    check (accuracy_m is null or (accuracy_m >= 0 and accuracy_m <= 100000)),
  constraint family_live_locations_heading_valid
    check (heading is null or (heading >= 0 and heading <= 360)),
  constraint family_live_locations_speed_valid
    check (speed is null or (speed >= 0 and speed <= 1000))
);

alter table public.family_live_locations enable row level security;

-- Lock down direct table privileges: all mutations and live location reads/writes go through RPCs.
revoke all on table
  public.family_groups,
  public.family_invitations,
  public.family_memberships,
  public.family_consent_records,
  public.family_location_authorizations,
  public.family_live_locations
from public, anon, authenticated;

grant select on table
  public.family_groups,
  public.family_invitations,
  public.family_memberships,
  public.family_consent_records,
  public.family_location_authorizations
to authenticated;

-- RLS policies for read isolation
drop policy if exists family_groups_select_participant_verified on public.family_groups;
create policy family_groups_select_participant_verified
  on public.family_groups
  for select
  to authenticated
  using (
    (
      organizer_user_id = (select auth.uid())
      or exists (
        select 1
        from public.family_memberships as m
        where m.group_id = family_groups.id
          and m.member_user_id = (select auth.uid())
          and m.status = 'active'
      )
    )
    and (select public.is_verified_profile_owner())
  );

drop policy if exists family_invitations_select_participant_verified on public.family_invitations;
create policy family_invitations_select_participant_verified
  on public.family_invitations
  for select
  to authenticated
  using (
    (inviter_user_id = (select auth.uid()) or recipient_user_id = (select auth.uid()))
    and (select public.is_verified_profile_owner())
  );

drop policy if exists family_memberships_select_participant_verified on public.family_memberships;
create policy family_memberships_select_participant_verified
  on public.family_memberships
  for select
  to authenticated
  using (
    (organizer_user_id = (select auth.uid()) or member_user_id = (select auth.uid()))
    and (select public.is_verified_profile_owner())
  );

drop policy if exists family_consent_records_select_participant_verified on public.family_consent_records;
create policy family_consent_records_select_participant_verified
  on public.family_consent_records
  for select
  to authenticated
  using (
    (inviter_user_id = (select auth.uid()) or recipient_user_id = (select auth.uid()))
    and (select public.is_verified_profile_owner())
  );

drop policy if exists family_location_auth_select_participant_verified on public.family_location_authorizations;
create policy family_location_auth_select_participant_verified
  on public.family_location_authorizations
  for select
  to authenticated
  using (
    (viewer_user_id = (select auth.uid()) or subject_user_id = (select auth.uid()))
    and (select public.is_verified_profile_owner())
  );

-- ============================================================================
-- 2. Relationship & Realtime Helper Functions
-- ============================================================================

create or replace function public.is_active_family_pair(p_user_a uuid, p_user_b uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.family_memberships as m
    where m.status = 'active'
      and (
        (m.organizer_user_id = p_user_a and m.member_user_id = p_user_b)
        or (m.organizer_user_id = p_user_b and m.member_user_id = p_user_a)
      )
  );
$$;

revoke all on function public.is_active_family_pair(uuid, uuid) from public, anon, authenticated;

create or replace function public.is_chat_authorized_pair(p_user_a uuid, p_user_b uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.friendships as f
    where f.user_low = least(p_user_a, p_user_b)
      and f.user_high = greatest(p_user_a, p_user_b)
  ) or public.is_active_family_pair(p_user_a, p_user_b);
$$;

revoke all on function public.is_chat_authorized_pair(uuid, uuid) from public, anon, authenticated;

create or replace function public.emit_family_invalidation(
  p_event_kind text,
  p_invitation_id uuid,
  p_user_a uuid,
  p_user_b uuid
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
    'invitation_id', case when p_invitation_id is null then null else p_invitation_id::text end
  );

  if p_user_a is not null then
    perform realtime.send(
      payload => v_payload,
      event => 'family_invalidation',
      topic => 'user:' || p_user_a::text,
      private => true
    );
  end if;

  if p_user_b is not null and p_user_b <> p_user_a then
    perform realtime.send(
      payload => v_payload,
      event => 'family_invalidation',
      topic => 'user:' || p_user_b::text,
      private => true
    );
  end if;
end;
$$;

revoke all on function public.emit_family_invalidation(text, uuid, uuid, uuid)
  from public, anon, authenticated;

-- ============================================================================
-- 3. Family Group, Invitation, Consent & One-Way Authorization RPCs
-- ============================================================================

create or replace function public.create_or_get_my_family_group(p_name text default 'Family')
returns table (
  group_id uuid,
  organizer_user_id uuid,
  name text,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
  v_name text;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_group public.family_groups%rowtype;
begin
  if v_caller_id is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'A verified account with a completed profile is required for Family.';
  end if;

  v_name := pg_catalog.btrim(coalesce(p_name, 'Family'), E' \t\r\n');
  if pg_catalog.char_length(v_name) = 0 then
    v_name := 'Family';
  end if;
  if pg_catalog.char_length(v_name) > 60 then
    raise exception using
      errcode = '23514',
      message = 'Family group name must be 60 characters or fewer.';
  end if;

  select g.*
  into v_group
  from public.family_groups as g
  where g.organizer_user_id = v_caller_id;

  if not found then
    insert into public.family_groups (organizer_user_id, name, created_at, updated_at)
    values (v_caller_id, v_name, v_now, v_now)
    on conflict on constraint family_groups_organizer_user_id_key do update
      set updated_at = public.family_groups.updated_at
    returning * into v_group;
  elsif p_name is not null and v_name <> v_group.name then
    update public.family_groups as g
    set name = v_name,
        updated_at = v_now
    where g.id = v_group.id
    returning * into v_group;
  end if;

  return query
  select v_group.id, v_group.organizer_user_id, v_group.name, v_group.created_at, v_group.updated_at;
end;
$$;

revoke all on function public.create_or_get_my_family_group(text) from public, anon;
grant execute on function public.create_or_get_my_family_group(text) to authenticated;

create or replace function public.get_my_family_group()
returns table (
  group_id uuid,
  organizer_user_id uuid,
  name text,
  created_at timestamptz,
  updated_at timestamptz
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
      message = 'A verified account with a completed profile is required for Family.';
  end if;

  return query
  select g.id, g.organizer_user_id, g.name, g.created_at, g.updated_at
  from public.family_groups as g
  where g.organizer_user_id = v_caller_id;
end;
$$;

revoke all on function public.get_my_family_group() from public, anon;
grant execute on function public.get_my_family_group() to authenticated;

create or replace function public.lookup_family_invite_candidate(candidate_username text)
returns table (
  user_id uuid,
  username text,
  display_name text,
  invite_status text,
  pending_invitation_id uuid
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
  v_trimmed text;
  v_normalized text;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_window_start timestamptz;
  v_recent_count bigint;
  v_target record;
  v_group_id uuid;
  v_pending_id uuid;
begin
  if v_caller_id is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'A verified account with a completed profile is required to search ChaTrack usernames.';
  end if;

  v_trimmed := pg_catalog.btrim(coalesce(candidate_username, ''), ' ');
  if (v_trimmed collate "C") !~ '^[A-Za-z0-9_]{3,24}$' then
    raise exception using
      errcode = '23514',
      message = 'Username must be 3 to 24 ASCII letters, numbers, or underscores.';
  end if;
  v_normalized := pg_catalog.lower(v_trimmed collate "C");

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('lookup_profile_by_username:' || v_caller_id::text, 0)
  );

  v_window_start := v_now - interval '60 seconds';

  delete from public.username_lookup_events as e
  where e.caller_id = v_caller_id
    and e.created_at < v_window_start;

  select pg_catalog.count(*)
  into v_recent_count
  from public.username_lookup_events as e
  where e.caller_id = v_caller_id
    and e.created_at >= v_window_start;

  if v_recent_count >= 25 then
    raise exception using
      errcode = 'P0429',
      message = 'Too many username searches. Please wait a minute and try again.';
  end if;

  insert into public.username_lookup_events (caller_id, created_at)
  values (v_caller_id, v_now);

  select p.user_id, p.username, p.display_name
  into v_target
  from public.profiles as p
  where (p.username collate "C") = v_normalized;

  if not found then
    return;
  end if;

  if v_target.user_id = v_caller_id then
    return query
    select v_target.user_id, v_target.username, v_target.display_name, 'self'::text, null::uuid;
    return;
  end if;

  select g.id
  into v_group_id
  from public.family_groups as g
  where g.organizer_user_id = v_caller_id;

  if v_group_id is not null then
    if exists (
      select 1
      from public.family_memberships as m
      where m.group_id = v_group_id
        and m.member_user_id = v_target.user_id
        and m.status = 'active'
    ) then
      return query
      select v_target.user_id, v_target.username, v_target.display_name, 'already_member'::text, null::uuid;
      return;
    end if;

    select i.id
    into v_pending_id
    from public.family_invitations as i
    where i.group_id = v_group_id
      and i.recipient_user_id = v_target.user_id
      and i.status = 'pending'
      and i.expires_at > v_now;

    if found then
      return query
      select v_target.user_id, v_target.username, v_target.display_name, 'pending_invited'::text, v_pending_id;
      return;
    end if;
  end if;

  return query
  select v_target.user_id, v_target.username, v_target.display_name, 'eligible'::text, null::uuid;
end;
$$;

revoke all on function public.lookup_family_invite_candidate(text) from public, anon;
grant execute on function public.lookup_family_invite_candidate(text) to authenticated;

create or replace function public.invite_family_member(target_user_id uuid)
returns table (
  invitation_id uuid,
  group_id uuid,
  outcome text,
  status text,
  inviter_user_id uuid,
  recipient_user_id uuid,
  created_at timestamptz,
  expires_at timestamptz
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_group public.family_groups%rowtype;
  v_existing public.family_invitations%rowtype;
  v_inserted public.family_invitations%rowtype;
begin
  if v_caller_id is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'A verified account with a completed profile is required to invite Family members.';
  end if;

  if target_user_id is null then
    raise exception using errcode = '22023', message = 'Target user is required.';
  end if;

  if target_user_id = v_caller_id then
    raise exception using errcode = '22023', message = 'You cannot send a Family invitation to yourself.';
  end if;

  if not exists (select 1 from public.profiles as tp where tp.user_id = target_user_id) then
    raise exception using errcode = 'P0002', message = 'Target user profile not found.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('family_group_invite:' || v_caller_id::text || ':' || target_user_id::text, 0)
  );

  select g.*
  into v_group
  from public.family_groups as g
  where g.organizer_user_id = v_caller_id
  for update;

  if not found then
    insert into public.family_groups (organizer_user_id, name, created_at, updated_at)
    values (v_caller_id, 'Family', v_now, v_now)
    returning * into v_group;
  end if;

  if exists (
    select 1
    from public.family_memberships as m
    where m.group_id = v_group.id
      and m.member_user_id = target_user_id
      and m.status = 'active'
  ) then
    raise exception using
      errcode = '23505',
      message = 'This person is already an active member of your Family group.';
  end if;

  -- Expire stale pending invitations for this recipient in caller's group.
  update public.family_invitations as i
  set status = 'expired',
      responded_at = coalesce(i.responded_at, i.expires_at),
      updated_at = v_now
  where i.group_id = v_group.id
    and i.recipient_user_id = target_user_id
    and i.status = 'pending'
    and i.expires_at <= v_now;

  select i.*
  into v_existing
  from public.family_invitations as i
  where i.group_id = v_group.id
    and i.recipient_user_id = target_user_id
    and i.status = 'pending'
    and i.expires_at > v_now
  for update;

  if found then
    return query
    select
      v_existing.id,
      v_existing.group_id,
      'already_pending'::text,
      v_existing.status,
      v_existing.inviter_user_id,
      v_existing.recipient_user_id,
      v_existing.created_at,
      v_existing.expires_at;
    return;
  end if;

  insert into public.family_invitations (
    group_id,
    inviter_user_id,
    recipient_user_id,
    status,
    created_at,
    updated_at,
    expires_at
  )
  values (
    v_group.id,
    v_caller_id,
    target_user_id,
    'pending',
    v_now,
    v_now,
    v_now + interval '7 days'
  )
  returning * into v_inserted;

  perform public.emit_family_invalidation(
    'family_invitation_created',
    v_inserted.id,
    v_caller_id,
    target_user_id
  );

  return query
  select
    v_inserted.id,
    v_inserted.group_id,
    'created'::text,
    v_inserted.status,
    v_inserted.inviter_user_id,
    v_inserted.recipient_user_id,
    v_inserted.created_at,
    v_inserted.expires_at;
end;
$$;

revoke all on function public.invite_family_member(uuid) from public, anon;
grant execute on function public.invite_family_member(uuid) to authenticated;

create or replace function public.respond_family_invitation(
  p_invitation_id uuid,
  p_decision text,
  p_consent_version text default null,
  p_consent_summary text default null
)
returns table (
  invitation_id uuid,
  status text,
  membership_id uuid,
  responded_at timestamptz
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_inv public.family_invitations%rowtype;
  v_membership_id uuid := null;
  v_consent_ver text;
  v_consent_sum text;
begin
  if v_caller_id is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'A verified account with a completed profile is required to respond to Family invitations.';
  end if;

  if p_invitation_id is null or p_decision not in ('accept', 'decline', 'cancel') then
    raise exception using errcode = '22023', message = 'A valid invitation ID and decision are required.';
  end if;

  select i.*
  into v_inv
  from public.family_invitations as i
  where i.id = p_invitation_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Family invitation not found.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('family_group_invite:' || v_inv.inviter_user_id::text || ':' || v_inv.recipient_user_id::text, 0)
  );

  select i.*
  into v_inv
  from public.family_invitations as i
  where i.id = p_invitation_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Family invitation not found.';
  end if;

  if p_decision = 'cancel' then
    if v_inv.inviter_user_id <> v_caller_id then
      raise exception using errcode = '42501', message = 'Only the inviter can cancel this Family invitation.';
    end if;
  else
    if v_inv.recipient_user_id <> v_caller_id then
      raise exception using errcode = '42501', message = 'Only the invited recipient can accept or decline this Family invitation.';
    end if;
  end if;

  if v_inv.status <> 'pending' then
    raise exception using errcode = 'P0001', message = 'This Family invitation has already been resolved.';
  end if;

  if p_decision in ('accept', 'decline') and v_inv.expires_at <= v_now then
    update public.family_invitations as i
    set status = 'expired',
        responded_at = coalesce(i.responded_at, i.expires_at),
        updated_at = v_now
    where i.id = v_inv.id;

    raise exception using errcode = 'P0001', message = 'This Family invitation has expired.';
  end if;

  if p_decision = 'cancel' then
    update public.family_invitations as i
    set status = 'canceled',
        responded_at = v_now,
        updated_at = v_now
    where i.id = v_inv.id
    returning * into v_inv;

    perform public.emit_family_invalidation('family_invitation_updated', v_inv.id, v_inv.inviter_user_id, v_inv.recipient_user_id);

    return query select v_inv.id, v_inv.status, null::uuid, v_inv.responded_at;
    return;
  end if;

  if p_decision = 'decline' then
    update public.family_invitations as i
    set status = 'declined',
        responded_at = v_now,
        updated_at = v_now
    where i.id = v_inv.id
    returning * into v_inv;

    perform public.emit_family_invalidation('family_invitation_updated', v_inv.id, v_inv.inviter_user_id, v_inv.recipient_user_id);

    return query select v_inv.id, v_inv.status, null::uuid, v_inv.responded_at;
    return;
  end if;

  -- p_decision = 'accept': explicit consent payload is mandatory
  v_consent_ver := pg_catalog.btrim(coalesce(p_consent_version, ''), E' \t\r\n');
  v_consent_sum := pg_catalog.btrim(coalesce(p_consent_summary, ''), E' \t\r\n');

  if pg_catalog.char_length(v_consent_ver) < 3 or pg_catalog.char_length(v_consent_sum) < 16 then
    raise exception using
      errcode = '42501',
      message = 'Explicit Family consent acknowledgment is required before joining.';
  end if;

  if exists (
    select 1
    from public.family_memberships as m
    where m.group_id = v_inv.group_id
      and m.member_user_id = v_inv.recipient_user_id
      and m.status = 'active'
  ) then
    raise exception using
      errcode = '23505',
      message = 'You are already an active member of this Family group.';
  end if;

  update public.family_invitations as i
  set status = 'accepted',
      responded_at = v_now,
      updated_at = v_now
  where i.id = v_inv.id
  returning * into v_inv;

  insert into public.family_memberships (
    group_id,
    organizer_user_id,
    member_user_id,
    invitation_id,
    role,
    status,
    joined_at,
    created_at,
    updated_at
  )
  values (
    v_inv.group_id,
    v_inv.inviter_user_id,
    v_inv.recipient_user_id,
    v_inv.id,
    'member',
    'active',
    v_now,
    v_now,
    v_now
  )
  returning id into v_membership_id;

  insert into public.family_consent_records (
    invitation_id,
    membership_id,
    group_id,
    inviter_user_id,
    recipient_user_id,
    consent_version,
    consent_summary,
    accepted_at
  )
  values (
    v_inv.id,
    v_membership_id,
    v_inv.group_id,
    v_inv.inviter_user_id,
    v_inv.recipient_user_id,
    v_consent_ver,
    v_consent_sum,
    v_now
  );

  -- Strictly ONE-WAY authorization: inviter/parent views accepting recipient/child ONLY.
  insert into public.family_location_authorizations (
    membership_id,
    group_id,
    viewer_user_id,
    subject_user_id,
    status,
    granted_at
  )
  values (
    v_membership_id,
    v_inv.group_id,
    v_inv.inviter_user_id,
    v_inv.recipient_user_id,
    'active',
    v_now
  );

  perform public.emit_family_invalidation('family_invitation_updated', v_inv.id, v_inv.inviter_user_id, v_inv.recipient_user_id);

  return query select v_inv.id, v_inv.status, v_membership_id, v_inv.responded_at;
end;
$$;

revoke all on function public.respond_family_invitation(uuid, text, text, text) from public, anon;
grant execute on function public.respond_family_invitation(uuid, text, text, text) to authenticated;

create or replace function public.list_family_invitations()
returns table (
  invitation_id uuid,
  group_id uuid,
  group_name text,
  direction text,
  inviter_user_id uuid,
  inviter_username text,
  inviter_display_name text,
  recipient_user_id uuid,
  recipient_username text,
  recipient_display_name text,
  status text,
  created_at timestamptz,
  expires_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if v_caller_id is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_caller_id) then
    raise exception using
      errcode = '42501',
      message = 'A verified account with a completed profile is required to list Family invitations.';
  end if;

  return query
  select
    i.id as invitation_id,
    i.group_id,
    g.name as group_name,
    case when i.recipient_user_id = v_caller_id then 'incoming'::text else 'outgoing'::text end as direction,
    i.inviter_user_id,
    ip.username as inviter_username,
    ip.display_name as inviter_display_name,
    i.recipient_user_id,
    rp.username as recipient_username,
    rp.display_name as recipient_display_name,
    i.status,
    i.created_at,
    i.expires_at
  from public.family_invitations as i
  join public.family_groups as g on g.id = i.group_id
  join public.profiles as ip on ip.user_id = i.inviter_user_id
  join public.profiles as rp on rp.user_id = i.recipient_user_id
  where i.status = 'pending'
    and i.expires_at > v_now
    and (i.inviter_user_id = v_caller_id or i.recipient_user_id = v_caller_id)
  order by i.created_at desc, i.id desc;
end;
$$;

revoke all on function public.list_family_invitations() from public, anon;
grant execute on function public.list_family_invitations() to authenticated;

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
  consent_accepted_at timestamptz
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
    c.accepted_at as consent_accepted_at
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

create or replace function public.remove_family_member(p_membership_id uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_membership public.family_memberships%rowtype;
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

  -- If the member has no other active Family viewers, purge their stored Family location immediately.
  if not exists (
    select 1
    from public.family_location_authorizations as remaining
    where remaining.subject_user_id = v_membership.member_user_id
      and remaining.status = 'active'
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

-- ============================================================================
-- 4. One-Way Family Live Location Publish & Authorized Read RPCs
-- ============================================================================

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
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_captured_at timestamptz;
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

  if not exists (
    select 1
    from public.family_location_authorizations as a
    join public.family_memberships as m on m.id = a.membership_id
    where a.subject_user_id = v_caller_id
      and a.status = 'active'
      and m.status = 'active'
  ) then
    raise exception using
      errcode = '42501',
      message = 'No active Family sharing authorization found.';
  end if;

  if publish_family_live_location.captured_at > v_now + interval '2 minutes' then
    raise exception using
      errcode = '22023',
      message = 'Coordinate captured_at timestamp cannot be more than 2 minutes in the future.';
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
  server_now timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
  v_now timestamptz := pg_catalog.clock_timestamp();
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

  -- Strict ONE-WAY server-side authorization: caller MUST be viewer_user_id for p_subject_user_id.
  if not exists (
    select 1
    from public.family_location_authorizations as a
    join public.family_memberships as m on m.id = a.membership_id
    where a.viewer_user_id = v_caller_id
      and a.subject_user_id = p_subject_user_id
      and a.status = 'active'
      and m.status = 'active'
  ) then
    raise exception using
      errcode = '42501',
      message = 'You are not authorized to view this Family member''s location.';
  end if;

  return query
  select
    p.user_id as subject_user_id,
    p.username as subject_username,
    p.display_name as subject_display_name,
    l.latitude,
    l.longitude,
    l.accuracy_m,
    l.heading,
    l.speed,
    l.captured_at,
    l.updated_at,
    up.last_seen_at as peer_last_seen_at,
    v_now as server_now
  from public.profiles as p
  left join public.family_live_locations as l
    on l.user_id = p.user_id
  left join public.user_presence as up
    on up.user_id = p.user_id
  where p.user_id = p_subject_user_id;
end;
$$;

revoke all on function public.get_family_member_location(uuid) from public, anon;
grant execute on function public.get_family_member_location(uuid) to authenticated;

-- ============================================================================
-- 5. Additive Support for Non-Friend Active Family Pairs in Chat, Presence & Normal Location Share
--    Preserves existing return schemas, is_friend flag semantics, and trailing n/r/t trim fix.
-- ============================================================================

drop policy if exists user_presence_select_friends on public.user_presence;
create policy user_presence_select_friends
  on public.user_presence
  for select
  to authenticated
  using (
    (
      user_id = (select auth.uid())
      or public.is_chat_authorized_pair((select auth.uid()), user_presence.user_id)
    )
    and (select public.is_verified_profile_owner())
  );

create or replace function public.get_or_create_conversation(target_user_id uuid)
returns table (
  conversation_id uuid,
  peer_user_id uuid,
  peer_username text,
  peer_display_name text,
  is_friend boolean,
  created_at timestamptz,
  last_message_at timestamptz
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
  v_is_friend boolean;
  v_is_family boolean;
  v_target record;
  v_conv public.conversations%rowtype;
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
      message = 'A verified account with a completed profile is required for messaging.';
  end if;

  if target_user_id is null or target_user_id = v_caller_id then
    raise exception using
      errcode = '22023',
      message = 'A valid friend or Family user ID is required to open a conversation.';
  end if;

  select p.user_id, p.username, p.display_name
  into v_target
  from public.profiles as p
  where p.user_id = target_user_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Target user profile not found.';
  end if;

  v_low := least(v_caller_id, target_user_id);
  v_high := greatest(v_caller_id, target_user_id);

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_low::text || ':' || v_high::text, 0)
  );

  v_is_friend := exists (
    select 1
    from public.friendships as f
    where f.user_low = v_low
      and f.user_high = v_high
  );
  v_is_family := public.is_active_family_pair(v_low, v_high);

  select c.*
  into v_conv
  from public.conversations as c
  where c.user_low = v_low
    and c.user_high = v_high;

  v_now := pg_catalog.now();

  if not found then
    if not v_is_friend and not v_is_family then
      raise exception using
        errcode = '42501',
        message = 'You can only start conversations with active friends or Family members.';
    end if;

    insert into public.conversations (user_low, user_high, created_at, updated_at)
    values (v_low, v_high, v_now, v_now)
    returning * into v_conv;
  end if;

  insert into public.conversation_participants (conversation_id, user_id, created_at, updated_at)
  values
    (v_conv.id, v_low, v_now, v_now),
    (v_conv.id, v_high, v_now, v_now)
  on conflict (conversation_id, user_id) do nothing;

  return query
  select
    v_conv.id,
    v_target.user_id,
    v_target.username,
    v_target.display_name,
    v_is_friend,
    v_conv.created_at,
    v_conv.last_message_at;
end;
$$;

revoke all on function public.get_or_create_conversation(uuid) from public, anon;
grant execute on function public.get_or_create_conversation(uuid) to authenticated;

create or replace function public.send_message(
  p_conversation_id uuid,
  p_body text
)
returns table (
  id uuid,
  conversation_id uuid,
  sender_id uuid,
  body text,
  created_at timestamptz
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_trimmed text;
  v_conv public.conversations%rowtype;
  v_peer_id uuid;
  v_sent_at timestamptz;
  v_inserted public.messages%rowtype;
  v_payload jsonb;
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
      message = 'A verified account with a completed profile is required to send messages.';
  end if;

  if p_conversation_id is null then
    raise exception using errcode = '22023', message = 'A valid conversation ID is required.';
  end if;

  v_trimmed := pg_catalog.btrim(coalesce(p_body, ''), E' \t\r\n');
  if pg_catalog.char_length(v_trimmed) < 1 or pg_catalog.char_length(v_trimmed) > 2000 then
    raise exception using errcode = '23514', message = 'Message must be between 1 and 2000 characters.';
  end if;

  select c.* into v_conv from public.conversations as c where c.id = p_conversation_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'Conversation not found.';
  end if;

  if v_conv.user_low <> v_caller_id and v_conv.user_high <> v_caller_id then
    raise exception using errcode = '42501', message = 'You do not have permission to send messages in this conversation.';
  end if;

  v_peer_id := case when v_conv.user_low = v_caller_id then v_conv.user_high else v_conv.user_low end;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_conv.user_low::text || ':' || v_conv.user_high::text, 0)
  );

  if not public.is_chat_authorized_pair(v_conv.user_low, v_conv.user_high) then
    raise exception using errcode = '42501', message = 'You can only send messages to active friends or Family members.';
  end if;

  v_sent_at := pg_catalog.clock_timestamp();

  insert into public.messages (conversation_id, sender_id, body, created_at)
  values (p_conversation_id, v_caller_id, v_trimmed, v_sent_at)
  returning * into v_inserted;

  update public.conversations as c
  set last_message_at = v_inserted.created_at,
      last_message_id = v_inserted.id,
      updated_at = v_inserted.created_at
  where c.id = p_conversation_id;

  insert into public.conversation_participants (
    conversation_id, user_id, last_read_at, last_read_message_id, created_at, updated_at
  )
  values (
    p_conversation_id, v_caller_id, v_inserted.created_at, v_inserted.id, v_inserted.created_at, v_inserted.created_at
  )
  on conflict (conversation_id, user_id) do update
    set last_read_at = case
          when public.conversation_participants.last_read_at is null
            or excluded.last_read_at > public.conversation_participants.last_read_at
            or (excluded.last_read_at = public.conversation_participants.last_read_at
              and excluded.last_read_message_id is not null
              and (public.conversation_participants.last_read_message_id is null
                or excluded.last_read_message_id > public.conversation_participants.last_read_message_id))
          then excluded.last_read_at else public.conversation_participants.last_read_at end,
        last_read_message_id = case
          when public.conversation_participants.last_read_at is null
            or excluded.last_read_at > public.conversation_participants.last_read_at
            or (excluded.last_read_at = public.conversation_participants.last_read_at
              and excluded.last_read_message_id is not null
              and (public.conversation_participants.last_read_message_id is null
                or excluded.last_read_message_id > public.conversation_participants.last_read_message_id))
          then excluded.last_read_message_id else public.conversation_participants.last_read_message_id end,
        updated_at = case
          when public.conversation_participants.last_read_at is null
            or excluded.last_read_at > public.conversation_participants.last_read_at
            or (excluded.last_read_at = public.conversation_participants.last_read_at
              and excluded.last_read_message_id is not null
              and (public.conversation_participants.last_read_message_id is null
                or excluded.last_read_message_id > public.conversation_participants.last_read_message_id))
          then excluded.updated_at else public.conversation_participants.updated_at end;

  v_payload := pg_catalog.jsonb_build_object(
    'kind', 'message_created',
    'conversation_id', p_conversation_id::text,
    'message_id', v_inserted.id::text
  );

  perform realtime.send(payload => v_payload, event => 'chat_invalidation', topic => 'user:' || v_peer_id::text, private => true);
  perform realtime.send(payload => v_payload, event => 'chat_invalidation', topic => 'user:' || v_caller_id::text, private => true);

  return query
  select v_inserted.id, v_inserted.conversation_id, v_inserted.sender_id, v_inserted.body, v_inserted.created_at;
end;
$$;

revoke all on function public.send_message(uuid, text) from public, anon;
grant execute on function public.send_message(uuid, text) to authenticated;

create or replace function public.send_message_v2(
  p_conversation_id uuid, p_body text, p_reply_to_message_id uuid default null
)
returns table (
  id uuid, conversation_id uuid, sender_id uuid, body text, created_at timestamptz,
  reply_to_message_id uuid, reply_body text, reply_sender_id uuid
)
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_conv public.conversations%rowtype;
  v_peer uuid;
  v_body text;
  v_msg public.messages%rowtype;
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles p where p.user_id = v_uid) then
    raise exception using errcode = '42501', message = 'Verified account required.';
  end if;

  v_body := pg_catalog.btrim(coalesce(p_body, ''), E' \t\r\n');

  if pg_catalog.char_length(v_body) not between 1 and 2000 then
    raise exception using errcode = '23514', message = 'Message must be between 1 and 2000 characters.';
  end if;

  select * into v_conv from public.conversations c where c.id = p_conversation_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'Conversation not found.';
  end if;

  if v_conv.user_low <> v_uid and v_conv.user_high <> v_uid then
    raise exception using errcode = '42501', message = 'Not a conversation participant.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_conv.user_low::text || ':' || v_conv.user_high::text, 0)
  );

  select * into v_conv from public.conversations c where c.id = p_conversation_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'Conversation not found.';
  end if;

  v_peer := case when v_conv.user_low = v_uid then v_conv.user_high else v_conv.user_low end;

  if not public.is_chat_authorized_pair(v_conv.user_low, v_conv.user_high) then
    raise exception using errcode = '42501', message = 'You can only send messages to active friends or Family members.';
  end if;

  if p_reply_to_message_id is not null and not exists (
    select 1 from public.messages r
    where r.id = p_reply_to_message_id and r.conversation_id = p_conversation_id
  ) then
    raise exception using errcode = '22023', message = 'The message being replied to is unavailable.';
  end if;

  insert into public.messages(conversation_id, sender_id, body, reply_to_message_id)
    values(p_conversation_id, v_uid, v_body, p_reply_to_message_id)
    returning * into v_msg;

  update public.conversations as c
    set last_message_id = v_msg.id,
        last_message_at = v_msg.created_at,
        updated_at = v_msg.created_at
    where c.id = p_conversation_id;

  insert into public.conversation_participants(
    conversation_id, user_id, last_read_at, last_read_message_id, created_at, updated_at
  )
    values(p_conversation_id, v_uid, v_msg.created_at, v_msg.id, v_msg.created_at, v_msg.created_at)
    on conflict on constraint conversation_participants_pkey
    do update set
      last_read_at = excluded.last_read_at,
      last_read_message_id = excluded.last_read_message_id,
      updated_at = excluded.updated_at;

  insert into public.conversation_user_state(conversation_id, user_id, hidden_before)
    values(p_conversation_id, v_uid, null)
    on conflict on constraint conversation_user_state_pkey do nothing;

  perform realtime.send(
    payload := pg_catalog.jsonb_build_object(
      'kind', 'message_created',
      'conversation_id', p_conversation_id::text,
      'message_id', v_msg.id::text
    ),
    event := 'chat_invalidation',
    topic := 'user:' || v_peer::text,
    private := true
  );

  perform realtime.send(
    payload := pg_catalog.jsonb_build_object(
      'kind', 'message_created',
      'conversation_id', p_conversation_id::text,
      'message_id', v_msg.id::text
    ),
    event := 'chat_invalidation',
    topic := 'user:' || v_uid::text,
    private := true
  );

  return query
    select v_msg.id, v_msg.conversation_id, v_msg.sender_id, v_msg.body, v_msg.created_at,
           v_msg.reply_to_message_id, r.body, r.sender_id
    from (select 1) x
    left join public.messages r on r.id = v_msg.reply_to_message_id;
end;
$$;

revoke all on function public.send_message_v2(uuid, text, uuid) from public, anon;
grant execute on function public.send_message_v2(uuid, text, uuid) to authenticated;

-- Normal friend/family location-sharing request workflow (used by normal chat & Kids requesting Parent)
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
     or not exists (select 1 from public.profiles as caller_profile where caller_profile.user_id = v_caller_id) then
    raise exception using errcode = '42501', message = 'A verified account with a completed profile is required for location sharing.';
  end if;

  if target_user_id is null then
    raise exception using errcode = '22023', message = 'Target user is required.';
  end if;

  if target_user_id = v_caller_id then
    raise exception using errcode = '22023', message = 'You cannot share your location with yourself.';
  end if;

  if not exists (select 1 from public.profiles as target_profile where target_profile.user_id = target_user_id) then
    raise exception using errcode = 'P0002', message = 'Target user profile not found.';
  end if;

  v_low := least(v_caller_id, target_user_id);
  v_high := greatest(v_caller_id, target_user_id);

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_low::text || ':' || v_high::text, 0)
  );

  if not public.is_chat_authorized_pair(v_low, v_high) then
    raise exception using errcode = '42501', message = 'You can only request location sharing with active friends or Family members.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  for v_expired in
    update public.location_share_sessions as s
    set status = 'expired',
        ended_at = coalesce(s.ended_at, s.expires_at),
        updated_at = v_now
    where s.user_low = v_low
      and s.user_high = v_high
      and s.status in ('pending', 'active')
      and s.expires_at <= v_now
    returning *
  loop
    delete from public.live_locations as l where l.session_id = v_expired.id;
    perform public.emit_location_share_invalidation('location_share_expired', v_expired.id, v_low, v_high);
  end loop;

  select s.* into v_existing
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
    user_low, user_high, requester_id, recipient_id, status, requested_at, expires_at, created_at, updated_at
  )
  values (
    v_low, v_high, v_caller_id, target_user_id, 'pending', v_now, v_now + interval '10 minutes', v_now, v_now
  )
  returning * into v_inserted;

  perform public.emit_location_share_invalidation('location_share_requested', v_inserted.id, v_low, v_high);

  return query
  select v_inserted.id, 'created'::text, v_inserted.status, v_inserted.requester_id, v_inserted.recipient_id,
         v_inserted.requested_at, v_inserted.accepted_at, v_inserted.expires_at;
end;
$$;

revoke all on function public.request_location_share(uuid) from public, anon;
grant execute on function public.request_location_share(uuid) to authenticated;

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
     or not exists (select 1 from public.profiles as caller_profile where caller_profile.user_id = v_caller_id) then
    raise exception using errcode = '42501', message = 'A verified account with a completed profile is required for location sharing.';
  end if;

  if session_id is null then
    raise exception using errcode = '22023', message = 'A valid session ID is required.';
  end if;

  select s.user_low, s.user_high into v_pair
  from public.location_share_sessions as s
  where s.id = accept_location_share.session_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Location-sharing session not found.';
  end if;

  if v_pair.user_low <> v_caller_id and v_pair.user_high <> v_caller_id then
    raise exception using errcode = '42501', message = 'You do not have permission to accept this location-sharing request.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_pair.user_low::text || ':' || v_pair.user_high::text, 0)
  );

  select s.* into v_session
  from public.location_share_sessions as s
  where s.id = accept_location_share.session_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Location-sharing session not found.';
  end if;

  if v_session.recipient_id <> v_caller_id then
    raise exception using errcode = '42501', message = 'Only the designated recipient can accept this location-sharing request.';
  end if;

  if not public.is_chat_authorized_pair(v_session.user_low, v_session.user_high) then
    raise exception using errcode = '42501', message = 'You can only accept location sharing from active friends or Family members.';
  end if;

  if v_session.status <> 'pending' then
    raise exception using errcode = 'P0001', message = 'This location-sharing request is no longer pending.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  if v_session.expires_at <= v_now then
    raise exception using errcode = 'P0001', message = 'This location-sharing request has expired.';
  end if;

  delete from public.live_locations as l where l.session_id = v_session.id;

  update public.location_share_sessions as s
  set status = 'active',
      accepted_at = v_now,
      expires_at = v_now + interval '1 hour',
      updated_at = v_now
  where s.id = v_session.id
  returning * into v_updated;

  perform public.emit_location_share_invalidation(
    'location_share_accepted', v_updated.id, v_updated.user_low, v_updated.user_high
  );

  return query
  select v_updated.id, v_updated.status, v_updated.requester_id, v_updated.recipient_id, v_updated.accepted_at, v_updated.expires_at;
end;
$$;

revoke all on function public.accept_location_share(uuid) from public, anon;
grant execute on function public.accept_location_share(uuid) to authenticated;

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
     or not exists (select 1 from public.profiles as caller_profile where caller_profile.user_id = v_caller_id) then
    raise exception using errcode = '42501', message = 'A verified account with a completed profile is required for location sharing.';
  end if;

  if session_id is null then
    raise exception using errcode = '22023', message = 'A valid session ID is required.';
  end if;

  select s.user_low, s.user_high into v_pair
  from public.location_share_sessions as s
  where s.id = extend_location_share.session_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Location-sharing session not found.';
  end if;

  if v_pair.user_low <> v_caller_id and v_pair.user_high <> v_caller_id then
    raise exception using errcode = '42501', message = 'You do not have permission to extend this location-sharing session.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_pair.user_low::text || ':' || v_pair.user_high::text, 0)
  );

  select s.* into v_session
  from public.location_share_sessions as s
  where s.id = extend_location_share.session_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Location-sharing session not found.';
  end if;

  if not public.is_chat_authorized_pair(v_session.user_low, v_session.user_high) then
    raise exception using errcode = '42501', message = 'You can only extend location sharing with active friends or Family members.';
  end if;

  if v_session.status <> 'active' then
    raise exception using errcode = 'P0001', message = 'Only active location-sharing sessions can be extended.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  if v_session.expires_at <= v_now then
    raise exception using errcode = 'P0001', message = 'Cannot extend an expired location-sharing session.';
  end if;

  update public.location_share_sessions as s
  set expires_at = v_now + interval '1 hour',
      updated_at = v_now
  where s.id = v_session.id
  returning * into v_updated;

  perform public.emit_location_share_invalidation(
    'location_share_extended', v_updated.id, v_updated.user_low, v_updated.user_high
  );

  return query
  select v_updated.id, v_updated.status, v_updated.accepted_at, v_updated.expires_at;
end;
$$;

revoke all on function public.extend_location_share(uuid) from public, anon;
grant execute on function public.extend_location_share(uuid) to authenticated;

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
     or not exists (select 1 from public.profiles as caller_profile where caller_profile.user_id = v_caller_id) then
    raise exception using errcode = '42501', message = 'A verified account with a completed profile is required to publish location.';
  end if;

  if session_id is null then
    raise exception using errcode = '22023', message = 'A valid session ID is required.';
  end if;

  if captured_at is null then
    raise exception using errcode = '22023', message = 'A valid captured_at timestamp is required and cannot be null.';
  end if;

  if latitude is null or not (latitude >= -90 and latitude <= 90) then
    raise exception using errcode = '23514', message = 'Latitude must be a finite number between -90 and 90.';
  end if;

  if longitude is null or not (longitude >= -180 and longitude <= 180) then
    raise exception using errcode = '23514', message = 'Longitude must be a finite number between -180 and 180.';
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

  select s.user_low, s.user_high into v_pair
  from public.location_share_sessions as s
  where s.id = publish_live_location.session_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Location-sharing session not found.';
  end if;

  if v_pair.user_low <> v_caller_id and v_pair.user_high <> v_caller_id then
    raise exception using errcode = '42501', message = 'You do not have permission to publish location for this session.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_pair.user_low::text || ':' || v_pair.user_high::text, 0)
  );

  select s.* into v_session
  from public.location_share_sessions as s
  where s.id = publish_live_location.session_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Location-sharing session not found.';
  end if;

  if not public.is_chat_authorized_pair(v_session.user_low, v_session.user_high) then
    raise exception using errcode = '42501', message = 'You can only publish location in an active friendship or Family connection.';
  end if;

  if v_session.status = 'pending' then
    raise exception using errcode = '42501', message = 'Cannot publish location before the sharing request is accepted.';
  end if;

  if v_session.status <> 'active' or v_session.accepted_at is null then
    raise exception using errcode = 'P0001', message = 'Cannot publish location to an inactive session.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  if v_session.expires_at <= v_now then
    raise exception using errcode = 'P0001', message = 'Cannot publish location to an expired session.';
  end if;

  if publish_live_location.captured_at < v_session.accepted_at then
    raise exception using errcode = '42501', message = 'Cannot publish coordinates captured before the location-sharing session was accepted.';
  end if;

  if publish_live_location.captured_at > v_now + interval '2 minutes' then
    raise exception using errcode = '22023', message = 'Coordinate captured_at timestamp cannot be more than 2 minutes in the future.';
  end if;

  v_captured_at := publish_live_location.captured_at;

  insert into public.live_locations (
    session_id, user_id, latitude, longitude, accuracy_m, heading, speed, captured_at, updated_at
  )
  values (
    v_session.id, v_caller_id, publish_live_location.latitude, publish_live_location.longitude,
    publish_live_location.accuracy_m, publish_live_location.heading, publish_live_location.speed,
    v_captured_at, v_now
  )
  on conflict on constraint live_locations_pkey do update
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
  v_pair record;
  v_session public.location_share_sessions%rowtype;
  v_now timestamptz;
begin
  if v_user_id is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as caller_profile where caller_profile.user_id = v_user_id) then
    raise exception using errcode = '42501', message = 'A verified account is required.';
  end if;

  if set_location_share_paused.session_id is null or set_location_share_paused.paused is null then
    raise exception using errcode = '22023', message = 'A valid session ID and pause state are required.';
  end if;

  select s.user_low, s.user_high into v_pair
  from public.location_share_sessions as s
  where s.id = set_location_share_paused.session_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Location-sharing session not found.';
  end if;

  if v_pair.user_low <> v_user_id and v_pair.user_high <> v_user_id then
    raise exception using errcode = '42501', message = 'You cannot pause this location-sharing session.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_pair.user_low::text || ':' || v_pair.user_high::text, 0)
  );

  select s.* into v_session
  from public.location_share_sessions as s
  where s.id = set_location_share_paused.session_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Location-sharing session not found.';
  end if;

  if not public.is_chat_authorized_pair(v_session.user_low, v_session.user_high) then
    raise exception using errcode = '42501', message = 'You cannot pause this location-sharing session.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  if v_session.status <> 'active' or v_session.expires_at <= v_now then
    raise exception using errcode = '42501', message = 'You cannot pause this location-sharing session.';
  end if;

  insert into public.location_share_participant_state(session_id, user_id, is_paused, updated_at)
  values (v_session.id, v_user_id, set_location_share_paused.paused, v_now)
  on conflict on constraint location_share_participant_state_pkey do update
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
     or not exists (select 1 from public.profiles as caller_profile where caller_profile.user_id = v_caller_id) then
    raise exception using errcode = '42501', message = 'A verified account with a completed profile is required to read live locations.';
  end if;

  if session_id is null then
    raise exception using errcode = '22023', message = 'A valid session ID is required.';
  end if;

  select s.* into v_session
  from public.location_share_sessions as s
  where s.id = get_live_locations.session_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Location-sharing session not found.';
  end if;

  if v_session.user_low <> v_caller_id and v_session.user_high <> v_caller_id then
    raise exception using errcode = '42501', message = 'You do not have permission to read locations for this session.';
  end if;

  if not public.is_chat_authorized_pair(v_session.user_low, v_session.user_high) then
    raise exception using errcode = '42501', message = 'Locations are unavailable because this connection is no longer active.';
  end if;

  if v_session.status = 'pending' then
    raise exception using errcode = '42501', message = 'Locations cannot be read before the session is accepted.';
  end if;

  if v_session.status <> 'active' or v_session.accepted_at is null then
    raise exception using errcode = 'P0001', message = 'Locations are unavailable because this session is not active.';
  end if;

  v_now := pg_catalog.clock_timestamp();

  if v_session.expires_at <= v_now then
    raise exception using errcode = 'P0001', message = 'Locations are unavailable because this session has expired.';
  end if;

  return query
  select l.user_id, l.latitude, l.longitude, l.accuracy_m, l.heading, l.speed, l.captured_at, l.updated_at
  from public.live_locations as l
  where l.session_id = v_session.id
    and l.captured_at >= v_session.accepted_at
  order by l.captured_at desc, l.updated_at desc, l.user_id asc;
end;
$$;

revoke all on function public.get_live_locations(uuid) from public, anon;
grant execute on function public.get_live_locations(uuid) to authenticated;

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
     or not exists (select 1 from public.profiles as caller_profile where caller_profile.user_id = v_caller_id) then
    raise exception using errcode = '42501', message = 'A verified account with a completed profile is required to list location-sharing sessions.';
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
      and (f.id is not null or public.is_active_family_pair(s.user_low, s.user_high))
    ) as can_accept,
    (
      s.status = 'pending'
      and s.expires_at > v_now
      and s.recipient_id = v_caller_id
      and (f.id is not null or public.is_active_family_pair(s.user_low, s.user_high))
    ) as can_decline,
    (
      s.status = 'active'
      and s.expires_at > v_now
      and (f.id is not null or public.is_active_family_pair(s.user_low, s.user_high))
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
    (s.status = 'active' and s.expires_at > v_now and (f.id is not null or public.is_active_family_pair(s.user_low, s.user_high))) desc,
    (s.status = 'pending' and s.expires_at > v_now and (f.id is not null or public.is_active_family_pair(s.user_low, s.user_high))) desc,
    s.requested_at desc,
    s.id desc;
end;
$$;

revoke all on function public.get_location_share_sessions() from public, anon;
grant execute on function public.get_location_share_sessions() to authenticated;
