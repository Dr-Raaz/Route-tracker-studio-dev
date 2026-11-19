-- Phase 2C: Minimum secure private text-messaging foundation.
-- Decouples conversations from public.friendships lifetime so unfriending
-- preserves prior read-only conversation history while blocking new sends.

create table public.conversations (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  user_low uuid not null references public.profiles (user_id) on delete cascade,
  user_high uuid not null references public.profiles (user_id) on delete cascade,
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  last_message_at timestamptz,
  last_message_id uuid,
  constraint conversations_canonical_order
    check (user_low < user_high),
  constraint conversations_pair_unique
    unique (user_low, user_high)
);

create index conversations_user_low_activity_idx
  on public.conversations (user_low, last_message_at desc nulls last, created_at desc);

create index conversations_user_high_activity_idx
  on public.conversations (user_high, last_message_at desc nulls last, created_at desc);

alter table public.conversations enable row level security;

create policy conversations_select_participant_verified
  on public.conversations
  for select
  to authenticated
  using (
    (user_low = (select auth.uid()) or user_high = (select auth.uid()))
    and (select public.is_verified_profile_owner())
  );

revoke all on table public.conversations from public, anon, authenticated;
grant select on table public.conversations to authenticated;

create table public.messages (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  sender_id uuid not null references public.profiles (user_id) on delete cascade,
  body text not null,
  created_at timestamptz not null default pg_catalog.now(),
  constraint messages_body_length
    check (pg_catalog.char_length(pg_catalog.btrim(body, E' \t\r\n')) between 1 and 2000)
);

alter table public.conversations
  add constraint conversations_last_message_id_fkey
  foreign key (last_message_id)
  references public.messages (id)
  on delete set null;

-- Keyset pagination index on (conversation_id, created_at desc, id desc).
create index messages_conversation_created_id_idx
  on public.messages (conversation_id, created_at desc, id desc);

alter table public.messages enable row level security;

create policy messages_select_participant_verified
  on public.messages
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.conversations as c
      where c.id = messages.conversation_id
        and (c.user_low = (select auth.uid()) or c.user_high = (select auth.uid()))
    )
    and (select public.is_verified_profile_owner())
  );

revoke all on table public.messages from public, anon, authenticated;
grant select on table public.messages to authenticated;

create table public.conversation_participants (
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  user_id uuid not null references public.profiles (user_id) on delete cascade,
  last_read_at timestamptz,
  last_read_message_id uuid references public.messages (id) on delete set null,
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  primary key (conversation_id, user_id)
);

create index conversation_participants_user_idx
  on public.conversation_participants (user_id, conversation_id);

alter table public.conversation_participants enable row level security;

create policy conversation_participants_select_own_verified
  on public.conversation_participants
  for select
  to authenticated
  using (
    user_id = (select auth.uid())
    and (select public.is_verified_profile_owner())
  );

revoke all on table public.conversation_participants from public, anon, authenticated;
grant select on table public.conversation_participants to authenticated;

-- Private Realtime broadcast authorization:
-- Verified users may listen only to their own user:<uid> topic;
-- direct client broadcast inserts are denied by omitting any INSERT policy.
create policy realtime_messages_select_own_user_broadcast
  on realtime.messages
  for select
  to authenticated
  using (
    extension = 'broadcast'
    and (select realtime.topic()) = ('user:' || (select auth.uid())::text)
    and (select public.is_verified_profile_owner())
  );

-- 1. Open or create the single canonical 1:1 conversation between caller and target friend.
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
      message = 'A valid friend user ID is required to open a conversation.';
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

  -- Canonical pair lock prevents duplicate conversation races and deadlocks with friend RPCs.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_low::text || ':' || v_high::text, 0)
  );

  v_is_friend := exists (
    select 1
    from public.friendships as f
    where f.user_low = v_low
      and f.user_high = v_high
  );

  select c.*
  into v_conv
  from public.conversations as c
  where c.user_low = v_low
    and c.user_high = v_high;

  v_now := pg_catalog.now();

  if not found then
    if not v_is_friend then
      raise exception using
        errcode = '42501',
        message = 'You can only start conversations with active friends.';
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

-- 2. List caller's conversations ordered by most recent message or creation.
create or replace function public.list_conversations()
returns table (
  conversation_id uuid,
  peer_user_id uuid,
  peer_username text,
  peer_display_name text,
  is_friend boolean,
  last_message_id uuid,
  last_message_sender_id uuid,
  last_message_body text,
  last_message_created_at timestamptz,
  last_read_at timestamptz,
  unread_count bigint,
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
      message = 'A verified account with a completed profile is required to list conversations.';
  end if;

  return query
  select
    c.id as conversation_id,
    p.user_id as peer_user_id,
    p.username as peer_username,
    p.display_name as peer_display_name,
    (f.id is not null) as is_friend,
    lm.id as last_message_id,
    lm.sender_id as last_message_sender_id,
    lm.body as last_message_body,
    lm.created_at as last_message_created_at,
    cp.last_read_at,
    (
      select pg_catalog.count(*)
      from public.messages as m
      where m.conversation_id = c.id
        and m.sender_id <> v_caller_id
        and (
          cp.last_read_at is null
          or (
            cp.last_read_message_id is null
            and m.created_at > cp.last_read_at
          )
          or (
            cp.last_read_message_id is not null
            and (m.created_at, m.id) > (cp.last_read_at, cp.last_read_message_id)
          )
        )
    ) as unread_count,
    c.created_at
  from public.conversations as c
  join public.profiles as p
    on p.user_id = case
      when c.user_low = v_caller_id then c.user_high
      else c.user_low
    end
  left join public.friendships as f
    on f.user_low = c.user_low
   and f.user_high = c.user_high
  left join public.conversation_participants as cp
    on cp.conversation_id = c.id
   and cp.user_id = v_caller_id
  left join public.messages as lm
    on lm.id = c.last_message_id
  where c.user_low = v_caller_id or c.user_high = v_caller_id
  order by COALESCE(c.last_message_at, c.created_at) desc, c.id desc;
end;
$$;

revoke all on function public.list_conversations() from public, anon;
grant execute on function public.list_conversations() to authenticated;

-- 3. List messages in a conversation using (created_at, id) keyset pagination.
create or replace function public.list_messages(
  p_conversation_id uuid,
  p_before_created_at timestamptz default null,
  p_before_id uuid default null,
  p_limit integer default 50
)
returns table (
  id uuid,
  conversation_id uuid,
  sender_id uuid,
  body text,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_conv public.conversations%rowtype;
  v_limit integer;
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
      message = 'A verified account with a completed profile is required to read messages.';
  end if;

  if p_conversation_id is null then
    raise exception using
      errcode = '22023',
      message = 'A valid conversation ID is required.';
  end if;

  if (p_before_created_at is null) <> (p_before_id is null) then
    raise exception using
      errcode = '22023',
      message = 'Both before_created_at and before_id are required for cursor pagination.';
  end if;

  select c.*
  into v_conv
  from public.conversations as c
  where c.id = p_conversation_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Conversation not found.';
  end if;

  if v_conv.user_low <> v_caller_id and v_conv.user_high <> v_caller_id then
    raise exception using
      errcode = '42501',
      message = 'You do not have permission to read this conversation.';
  end if;

  v_limit := least(greatest(COALESCE(p_limit, 50), 1), 100);

  return query
  select
    m.id,
    m.conversation_id,
    m.sender_id,
    m.body,
    m.created_at
  from public.messages as m
  where m.conversation_id = p_conversation_id
    and (
      p_before_created_at is null
      or (m.created_at, m.id) < (p_before_created_at, p_before_id)
    )
  order by m.created_at desc, m.id desc
  limit v_limit;
end;
$$;

revoke all on function public.list_messages(uuid, timestamptz, uuid, integer) from public, anon;
grant execute on function public.list_messages(uuid, timestamptz, uuid, integer) to authenticated;

-- 4. Send a message inside an active friendship conversation and emit metadata-only invalidation.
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
    raise exception using
      errcode = '22023',
      message = 'A valid conversation ID is required.';
  end if;

  v_trimmed := pg_catalog.btrim(COALESCE(p_body, ''), E' \t\r\n');
  if pg_catalog.char_length(v_trimmed) < 1 or pg_catalog.char_length(v_trimmed) > 2000 then
    raise exception using
      errcode = '23514',
      message = 'Message must be between 1 and 2000 characters.';
  end if;

  select c.*
  into v_conv
  from public.conversations as c
  where c.id = p_conversation_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Conversation not found.';
  end if;

  if v_conv.user_low <> v_caller_id and v_conv.user_high <> v_caller_id then
    raise exception using
      errcode = '42501',
      message = 'You do not have permission to send messages in this conversation.';
  end if;

  v_peer_id := case
    when v_conv.user_low = v_caller_id then v_conv.user_high
    else v_conv.user_low
  end;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_conv.user_low::text || ':' || v_conv.user_high::text, 0)
  );

  if not exists (
    select 1
    from public.friendships as f
    where f.user_low = v_conv.user_low
      and f.user_high = v_conv.user_high
  ) then
    raise exception using
      errcode = '42501',
      message = 'You can only send messages to active friends.';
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
            or (
              excluded.last_read_at = public.conversation_participants.last_read_at
              and excluded.last_read_message_id is not null
              and (
                public.conversation_participants.last_read_message_id is null
                or excluded.last_read_message_id > public.conversation_participants.last_read_message_id
              )
            )
          then excluded.last_read_at
          else public.conversation_participants.last_read_at
        end,
        last_read_message_id = case
          when public.conversation_participants.last_read_at is null
            or excluded.last_read_at > public.conversation_participants.last_read_at
            or (
              excluded.last_read_at = public.conversation_participants.last_read_at
              and excluded.last_read_message_id is not null
              and (
                public.conversation_participants.last_read_message_id is null
                or excluded.last_read_message_id > public.conversation_participants.last_read_message_id
              )
            )
          then excluded.last_read_message_id
          else public.conversation_participants.last_read_message_id
        end,
        updated_at = case
          when public.conversation_participants.last_read_at is null
            or excluded.last_read_at > public.conversation_participants.last_read_at
            or (
              excluded.last_read_at = public.conversation_participants.last_read_at
              and excluded.last_read_message_id is not null
              and (
                public.conversation_participants.last_read_message_id is null
                or excluded.last_read_message_id > public.conversation_participants.last_read_message_id
              )
            )
          then excluded.updated_at
          else public.conversation_participants.updated_at
        end;

  -- Invalidation-only payload: never include message body or sender/recipient PII.
  v_payload := pg_catalog.jsonb_build_object(
    'kind', 'message_created',
    'conversation_id', p_conversation_id::text,
    'message_id', v_inserted.id::text
  );

  perform realtime.send(
    payload => v_payload,
    event => 'chat_invalidation',
    topic => 'user:' || v_peer_id::text,
    private => true
  );

  perform realtime.send(
    payload => v_payload,
    event => 'chat_invalidation',
    topic => 'user:' || v_caller_id::text,
    private => true
  );

  return query
  select
    v_inserted.id,
    v_inserted.conversation_id,
    v_inserted.sender_id,
    v_inserted.body,
    v_inserted.created_at;
end;
$$;

revoke all on function public.send_message(uuid, text) from public, anon;
grant execute on function public.send_message(uuid, text) to authenticated;

-- 5. Mark a conversation read up to its latest message for the authenticated participant.
create or replace function public.mark_conversation_read(p_conversation_id uuid)
returns timestamptz
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_conv public.conversations%rowtype;
  v_now timestamptz;
  v_read_at timestamptz;
  v_result timestamptz;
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
      message = 'A verified account with a completed profile is required to mark messages read.';
  end if;

  if p_conversation_id is null then
    raise exception using
      errcode = '22023',
      message = 'A valid conversation ID is required.';
  end if;

  select c.*
  into v_conv
  from public.conversations as c
  where c.id = p_conversation_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Conversation not found.';
  end if;

  if v_conv.user_low <> v_caller_id and v_conv.user_high <> v_caller_id then
    raise exception using
      errcode = '42501',
      message = 'You do not have permission to update this conversation.';
  end if;

  v_now := pg_catalog.now();
  v_read_at := COALESCE(v_conv.last_message_at, v_now);

  insert into public.conversation_participants (
    conversation_id, user_id, last_read_at, last_read_message_id, created_at, updated_at
  )
  values (
    p_conversation_id, v_caller_id, v_read_at, v_conv.last_message_id, v_now, v_now
  )
  on conflict (conversation_id, user_id) do update
    set last_read_at = case
          when public.conversation_participants.last_read_at is null
            or excluded.last_read_at > public.conversation_participants.last_read_at
            or (
              excluded.last_read_at = public.conversation_participants.last_read_at
              and excluded.last_read_message_id is not null
              and (
                public.conversation_participants.last_read_message_id is null
                or excluded.last_read_message_id > public.conversation_participants.last_read_message_id
              )
            )
          then excluded.last_read_at
          else public.conversation_participants.last_read_at
        end,
        last_read_message_id = case
          when public.conversation_participants.last_read_at is null
            or excluded.last_read_at > public.conversation_participants.last_read_at
            or (
              excluded.last_read_at = public.conversation_participants.last_read_at
              and excluded.last_read_message_id is not null
              and (
                public.conversation_participants.last_read_message_id is null
                or excluded.last_read_message_id > public.conversation_participants.last_read_message_id
              )
            )
          then excluded.last_read_message_id
          else public.conversation_participants.last_read_message_id
        end,
        updated_at = case
          when public.conversation_participants.last_read_at is null
            or excluded.last_read_at > public.conversation_participants.last_read_at
            or (
              excluded.last_read_at = public.conversation_participants.last_read_at
              and excluded.last_read_message_id is not null
              and (
                public.conversation_participants.last_read_message_id is null
                or excluded.last_read_message_id > public.conversation_participants.last_read_message_id
              )
            )
          then v_now
          else public.conversation_participants.updated_at
        end
  returning last_read_at into v_result;

  perform realtime.send(
    payload => pg_catalog.jsonb_build_object(
      'kind', 'read_updated',
      'conversation_id', p_conversation_id::text
    ),
    event => 'chat_invalidation',
    topic => 'user:' || v_caller_id::text,
    private => true
  );

  return v_result;
end;
$$;

revoke all on function public.mark_conversation_read(uuid) from public, anon;
grant execute on function public.mark_conversation_read(uuid) to authenticated;
