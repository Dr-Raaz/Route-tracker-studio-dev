-- Phase 2B: Secure Friends database foundation.
-- Preserves public.profiles and its RLS policies untouched; exposes minimal peer
-- profile fields only through hardened SECURITY DEFINER RPCs.

create table public.friend_requests (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  sender_id uuid not null references public.profiles (user_id) on delete cascade,
  recipient_id uuid not null references public.profiles (user_id) on delete cascade,
  status text not null default 'pending',
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  responded_at timestamptz,
  constraint friend_requests_distinct_users
    check (sender_id <> recipient_id),
  constraint friend_requests_status_valid
    check (status in ('pending', 'accepted', 'declined', 'canceled')),
  constraint friend_requests_responded_at_consistency
    check (
      (status = 'pending' and responded_at is null)
      or (status <> 'pending' and responded_at is not null)
    )
);

-- Prevents duplicate and simultaneous crossed pending requests for the same unordered user pair.
create unique index friend_requests_one_pending_per_pair
  on public.friend_requests (
    least(sender_id, recipient_id),
    greatest(sender_id, recipient_id)
  )
  where status = 'pending';

create index friend_requests_recipient_status_created_idx
  on public.friend_requests (recipient_id, status, created_at desc);

create index friend_requests_sender_status_created_idx
  on public.friend_requests (sender_id, status, created_at desc);

alter table public.friend_requests enable row level security;

create policy friend_requests_select_participant_verified
  on public.friend_requests
  for select
  to authenticated
  using (
    (sender_id = (select auth.uid()) or recipient_id = (select auth.uid()))
    and (select public.is_verified_profile_owner())
  );

revoke all on table public.friend_requests from public, anon, authenticated;
grant select on table public.friend_requests to authenticated;

create table public.friendships (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  user_low uuid not null references public.profiles (user_id) on delete cascade,
  user_high uuid not null references public.profiles (user_id) on delete cascade,
  created_at timestamptz not null default pg_catalog.now(),
  constraint friendships_canonical_order
    check (user_low < user_high),
  constraint friendships_pair_unique
    unique (user_low, user_high)
);

create index friendships_user_low_idx on public.friendships (user_low);
create index friendships_user_high_idx on public.friendships (user_high);

alter table public.friendships enable row level security;

create policy friendships_select_member_verified
  on public.friendships
  for select
  to authenticated
  using (
    (user_low = (select auth.uid()) or user_high = (select auth.uid()))
    and (select public.is_verified_profile_owner())
  );

revoke all on table public.friendships from public, anon, authenticated;
grant select on table public.friendships to authenticated;

-- Internal per-caller username search rate-limit log. Never exposed to clients.
create table public.username_lookup_events (
  id bigint generated always as identity primary key,
  caller_id uuid not null references public.profiles (user_id) on delete cascade,
  created_at timestamptz not null default pg_catalog.now()
);

create index username_lookup_events_caller_created_idx
  on public.username_lookup_events (caller_id, created_at desc);

create index username_lookup_events_created_idx
  on public.username_lookup_events (created_at);

alter table public.username_lookup_events enable row level security;
revoke all on table public.username_lookup_events from public, anon, authenticated;

-- 1. Exact username lookup with atomic per-caller rate limit (25 / 60s).
create or replace function public.lookup_profile_by_username(candidate_username text)
returns table (
  user_id uuid,
  username text,
  display_name text,
  relationship_status text,
  pending_request_id uuid
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_trimmed text;
  v_normalized text;
  v_now timestamptz;
  v_window_start timestamptz;
  v_recent_count bigint;
  v_target record;
  v_low uuid;
  v_high uuid;
  v_pending record;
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
      message = 'A verified account with a completed profile is required to search usernames.';
  end if;

  v_trimmed := pg_catalog.btrim(pg_catalog.coalesce(candidate_username, ''), ' ');
  if (v_trimmed collate "C") !~ '^[A-Za-z0-9_]{3,24}$' then
    raise exception using
      errcode = '23514',
      message = 'Username must be 3 to 24 ASCII letters, numbers, or underscores.';
  end if;
  v_normalized := pg_catalog.lower(v_trimmed collate "C");

  -- Serialize rate-limit checks and event writes per caller without blocking other callers.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('lookup_profile_by_username:' || v_caller_id::text, 0)
  );

  v_now := pg_catalog.now();
  v_window_start := v_now - interval '60 seconds';

  -- Clean up this caller's expired rows deterministically, plus a bounded batch of globally stale rows.
  delete from public.username_lookup_events as e
  where e.caller_id = v_caller_id
    and e.created_at < v_window_start;

  delete from public.username_lookup_events as e
  where e.id in (
    select stale.id
    from public.username_lookup_events as stale
    where stale.created_at < (v_now - interval '1 hour')
    limit 50
    for update skip locked
  );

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

  v_low := least(v_caller_id, v_target.user_id);
  v_high := greatest(v_caller_id, v_target.user_id);

  if exists (
    select 1
    from public.friendships as f
    where f.user_low = v_low
      and f.user_high = v_high
  ) then
    return query
    select v_target.user_id, v_target.username, v_target.display_name, 'friends'::text, null::uuid;
    return;
  end if;

  select r.id, r.sender_id
  into v_pending
  from public.friend_requests as r
  where least(r.sender_id, r.recipient_id) = v_low
    and greatest(r.sender_id, r.recipient_id) = v_high
    and r.status = 'pending';

  if found then
    if v_pending.sender_id = v_caller_id then
      return query
      select v_target.user_id, v_target.username, v_target.display_name, 'outgoing_pending'::text, v_pending.id;
    else
      return query
      select v_target.user_id, v_target.username, v_target.display_name, 'incoming_pending'::text, v_pending.id;
    end if;
    return;
  end if;

  return query
  select v_target.user_id, v_target.username, v_target.display_name, 'none'::text, null::uuid;
end;
$$;

revoke all on function public.lookup_profile_by_username(text) from public, anon;
grant execute on function public.lookup_profile_by_username(text) to authenticated;

-- 2. Send a friend request safely (rejects self/existing friends; handles duplicates & crossed requests).
create or replace function public.send_friend_request(target_user_id uuid)
returns table (
  request_id uuid,
  outcome text,
  status text,
  sender_id uuid,
  recipient_id uuid,
  created_at timestamptz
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
  v_existing public.friend_requests%rowtype;
  v_inserted public.friend_requests%rowtype;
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
      message = 'A verified account with a completed profile is required to send friend requests.';
  end if;

  if target_user_id is null then
    raise exception using
      errcode = '22023',
      message = 'Target user is required.';
  end if;

  if target_user_id = v_caller_id then
    raise exception using
      errcode = '22023',
      message = 'You cannot send a friend request to yourself.';
  end if;

  if not exists (
    select 1
    from public.profiles as target_profile
    where target_profile.user_id = target_user_id
  ) then
    raise exception using
      errcode = 'P0002',
      message = 'Target user profile not found.';
  end if;

  v_low := least(v_caller_id, target_user_id);
  v_high := greatest(v_caller_id, target_user_id);

  -- Canonical pair lock prevents crossed-request races and deadlocks with respond/remove.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_low::text || ':' || v_high::text, 0)
  );

  if exists (
    select 1
    from public.friendships as f
    where f.user_low = v_low
      and f.user_high = v_high
  ) then
    raise exception using
      errcode = 'P0001',
      message = 'You are already friends with this user.';
  end if;

  select r.*
  into v_existing
  from public.friend_requests as r
  where least(r.sender_id, r.recipient_id) = v_low
    and greatest(r.sender_id, r.recipient_id) = v_high
    and r.status = 'pending'
  for update;

  if found then
    if v_existing.sender_id = v_caller_id then
      return query
      select v_existing.id, 'already_pending'::text, v_existing.status, v_existing.sender_id, v_existing.recipient_id, v_existing.created_at;
    else
      -- Crossed request: never auto-accept; surface the incoming request for explicit acceptance/decline.
      return query
      select v_existing.id, 'crossed_incoming'::text, v_existing.status, v_existing.sender_id, v_existing.recipient_id, v_existing.created_at;
    end if;
    return;
  end if;

  insert into public.friend_requests (sender_id, recipient_id, status)
  values (v_caller_id, target_user_id, 'pending')
  returning * into v_inserted;

  return query
  select v_inserted.id, 'created'::text, v_inserted.status, v_inserted.sender_id, v_inserted.recipient_id, v_inserted.created_at;
end;
$$;

revoke all on function public.send_friend_request(uuid) from public, anon;
grant execute on function public.send_friend_request(uuid) to authenticated;

-- 3. Respond to a pending friend request (accept, decline, cancel) with row locking and atomic friendship creation.
create or replace function public.respond_friend_request(request_id uuid, decision text)
returns table (
  id uuid,
  status text,
  friendship_id uuid,
  responded_at timestamptz
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_decision text;
  v_pair record;
  v_low uuid;
  v_high uuid;
  v_req public.friend_requests%rowtype;
  v_now timestamptz;
  v_friendship_id uuid;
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
      message = 'A verified account with a completed profile is required to respond to friend requests.';
  end if;

  v_decision := pg_catalog.lower(pg_catalog.btrim(pg_catalog.coalesce(decision, ''), ' '));
  if request_id is null or v_decision not in ('accept', 'decline', 'cancel') then
    raise exception using
      errcode = '22023',
      message = 'Invalid friend request decision.';
  end if;

  select r.sender_id, r.recipient_id
  into v_pair
  from public.friend_requests as r
  where r.id = request_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Friend request not found.';
  end if;

  v_low := least(v_pair.sender_id, v_pair.recipient_id);
  v_high := greatest(v_pair.sender_id, v_pair.recipient_id);

  -- Acquire canonical pair lock before row lock so all pair RPCs share one deadlock-free lock order.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_low::text || ':' || v_high::text, 0)
  );

  select r.*
  into v_req
  from public.friend_requests as r
  where r.id = request_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Friend request not found.';
  end if;

  if v_decision in ('accept', 'decline') and v_req.recipient_id <> v_caller_id then
    raise exception using
      errcode = '42501',
      message = 'Only the recipient can accept or decline this friend request.';
  end if;

  if v_decision = 'cancel' and v_req.sender_id <> v_caller_id then
    raise exception using
      errcode = '42501',
      message = 'Only the sender can cancel this friend request.';
  end if;

  if v_req.status <> 'pending' then
    raise exception using
      errcode = 'P0001',
      message = 'This friend request is no longer pending.';
  end if;

  v_now := pg_catalog.now();

  if v_decision = 'accept' then
    update public.friend_requests as r
    set status = 'accepted',
        updated_at = v_now,
        responded_at = v_now
    where r.id = v_req.id;

    insert into public.friendships (user_low, user_high)
    values (v_low, v_high)
    on conflict (user_low, user_high) do nothing
    returning friendships.id into v_friendship_id;

    if v_friendship_id is null then
      select f.id
      into v_friendship_id
      from public.friendships as f
      where f.user_low = v_low
        and f.user_high = v_high;
    end if;

    return query
    select v_req.id, 'accepted'::text, v_friendship_id, v_now;
    return;
  end if;

  if v_decision = 'decline' then
    update public.friend_requests as r
    set status = 'declined',
        updated_at = v_now,
        responded_at = v_now
    where r.id = v_req.id;

    return query
    select v_req.id, 'declined'::text, null::uuid, v_now;
    return;
  end if;

  update public.friend_requests as r
  set status = 'canceled',
      updated_at = v_now,
      responded_at = v_now
  where r.id = v_req.id;

  return query
  select v_req.id, 'canceled'::text, null::uuid, v_now;
end;
$$;

revoke all on function public.respond_friend_request(uuid, text) from public, anon;
grant execute on function public.respond_friend_request(uuid, text) to authenticated;

-- 4. List caller's incoming and outgoing pending requests with minimal profile info.
create or replace function public.list_friend_requests()
returns table (
  request_id uuid,
  direction text,
  peer_user_id uuid,
  peer_username text,
  peer_display_name text,
  status text,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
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
      message = 'A verified account with a completed profile is required to list friend requests.';
  end if;

  return query
  select
    r.id as request_id,
    case
      when r.recipient_id = v_caller_id then 'incoming'::text
      else 'outgoing'::text
    end as direction,
    p.user_id as peer_user_id,
    p.username as peer_username,
    p.display_name as peer_display_name,
    r.status,
    r.created_at
  from public.friend_requests as r
  join public.profiles as p
    on p.user_id = case
      when r.recipient_id = v_caller_id then r.sender_id
      else r.recipient_id
    end
  where r.status = 'pending'
    and (r.recipient_id = v_caller_id or r.sender_id = v_caller_id)
  order by r.created_at desc, r.id desc;
end;
$$;

revoke all on function public.list_friend_requests() from public, anon;
grant execute on function public.list_friend_requests() to authenticated;

-- 5. List caller's accepted friends with minimal profile info.
create or replace function public.list_friends()
returns table (
  friendship_id uuid,
  friend_user_id uuid,
  username text,
  display_name text,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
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
      message = 'A verified account with a completed profile is required to list friends.';
  end if;

  return query
  select
    f.id as friendship_id,
    p.user_id as friend_user_id,
    p.username,
    p.display_name,
    f.created_at
  from public.friendships as f
  join public.profiles as p
    on p.user_id = case
      when f.user_low = v_caller_id then f.user_high
      else f.user_low
    end
  where f.user_low = v_caller_id or f.user_high = v_caller_id
  order by p.username asc, f.id asc;
end;
$$;

revoke all on function public.list_friends() from public, anon;
grant execute on function public.list_friends() to authenticated;

-- 6. Remove only the friendship between the authenticated caller and target_user_id.
create or replace function public.remove_friend(target_user_id uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_low uuid;
  v_high uuid;
  v_deleted_id uuid;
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
      message = 'A verified account with a completed profile is required to remove friends.';
  end if;

  if target_user_id is null or target_user_id = v_caller_id then
    raise exception using
      errcode = '22023',
      message = 'A valid friend user ID is required.';
  end if;

  v_low := least(v_caller_id, target_user_id);
  v_high := greatest(v_caller_id, target_user_id);

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_low::text || ':' || v_high::text, 0)
  );

  delete from public.friendships as f
  where f.user_low = v_low
    and f.user_high = v_high
  returning f.id into v_deleted_id;

  return v_deleted_id is not null;
end;
$$;

revoke all on function public.remove_friend(uuid) from public, anon;
grant execute on function public.remove_friend(uuid) to authenticated;
