-- Chat presence and message delivery receipts.
-- Presence is friend-only and best-effort; clients heartbeat only while foregrounded.

alter table public.conversation_participants
  add column if not exists last_delivered_at timestamptz,
  add column if not exists last_delivered_message_id uuid;

create table if not exists public.user_presence (
  user_id uuid primary key references public.profiles(user_id) on delete cascade,
  last_seen_at timestamptz not null default pg_catalog.now()
);

alter table public.user_presence enable row level security;
drop policy if exists user_presence_select_friends on public.user_presence;
create policy user_presence_select_friends
  on public.user_presence
  for select
  to authenticated
  using (
    user_id = (select auth.uid())
    or exists (
      select 1
      from public.friendships f
      where f.user_low = least((select auth.uid()), user_presence.user_id)
        and f.user_high = greatest((select auth.uid()), user_presence.user_id)
    )
    and (select public.is_verified_profile_owner())
  );

revoke all on table public.user_presence from public, anon, authenticated;
grant select on table public.user_presence to authenticated;

create or replace function public.touch_my_presence()
returns timestamptz
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_last_seen timestamptz;
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles p where p.user_id = v_uid) then
    raise exception using errcode = '42501', message = 'Verified account required.';
  end if;

  insert into public.user_presence(user_id, last_seen_at)
  values (v_uid, v_now)
  on conflict (user_id) do update
    set last_seen_at = excluded.last_seen_at
  returning last_seen_at into v_last_seen;

  return v_last_seen;
end;
$$;
revoke all on function public.touch_my_presence() from public, anon;
grant execute on function public.touch_my_presence() to authenticated;

-- Make presence changes available to authenticated friend subscribers. RLS above
-- remains the authorization boundary for both table reads and Realtime changes.
do $$
begin
  if not exists (
    select 1 from pg_catalog.pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'user_presence'
  ) then
    alter publication supabase_realtime add table public.user_presence;
  end if;
end;
$$;

create or replace function public.mark_conversation_delivered(
  p_conversation_id uuid,
  p_message_id uuid
)
returns timestamptz
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_conv public.conversations%rowtype;
  v_message public.messages%rowtype;
  v_peer uuid;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_result timestamptz;
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles p where p.user_id = v_uid) then
    raise exception using errcode = '42501', message = 'Verified account required.';
  end if;

  select c.* into v_conv
  from public.conversations c
  where c.id = p_conversation_id;
  if not found or (v_conv.user_low <> v_uid and v_conv.user_high <> v_uid) then
    raise exception using errcode = '42501', message = 'Not a conversation participant.';
  end if;

  select m.* into v_message
  from public.messages m
  where m.id = p_message_id
    and m.conversation_id = p_conversation_id
    and m.sender_id <> v_uid;
  if not found then
    raise exception using errcode = '22023', message = 'Delivered message must be an incoming message in this conversation.';
  end if;

  v_peer := case when v_conv.user_low = v_uid then v_conv.user_high else v_conv.user_low end;

  insert into public.conversation_participants(
    conversation_id, user_id, last_delivered_at, last_delivered_message_id, created_at, updated_at
  )
  values(p_conversation_id, v_uid, v_message.created_at, v_message.id, v_now, v_now)
  on conflict (conversation_id, user_id) do update
    set last_delivered_at = case
          when public.conversation_participants.last_delivered_at is null
            or excluded.last_delivered_at > public.conversation_participants.last_delivered_at
            or (excluded.last_delivered_at = public.conversation_participants.last_delivered_at
              and (public.conversation_participants.last_delivered_message_id is null
                or excluded.last_delivered_message_id > public.conversation_participants.last_delivered_message_id))
          then excluded.last_delivered_at
          else public.conversation_participants.last_delivered_at
        end,
        last_delivered_message_id = case
          when public.conversation_participants.last_delivered_at is null
            or excluded.last_delivered_at > public.conversation_participants.last_delivered_at
            or (excluded.last_delivered_at = public.conversation_participants.last_delivered_at
              and (public.conversation_participants.last_delivered_message_id is null
                or excluded.last_delivered_message_id > public.conversation_participants.last_delivered_message_id))
          then excluded.last_delivered_message_id
          else public.conversation_participants.last_delivered_message_id
        end,
        updated_at = case
          when public.conversation_participants.last_delivered_at is null
            or excluded.last_delivered_at > public.conversation_participants.last_delivered_at
            or (excluded.last_delivered_at = public.conversation_participants.last_delivered_at
              and (public.conversation_participants.last_delivered_message_id is null
                or excluded.last_delivered_message_id > public.conversation_participants.last_delivered_message_id))
          then excluded.updated_at
          else public.conversation_participants.updated_at
        end
  returning last_delivered_at into v_result;

  perform realtime.send(
    payload => pg_catalog.jsonb_build_object('kind','receipt_updated','conversation_id',p_conversation_id::text),
    event => 'chat_invalidation',
    topic => 'user:' || v_peer::text,
    private => true
  );

  return v_result;
end;
$$;
revoke all on function public.mark_conversation_delivered(uuid,uuid) from public, anon;
grant execute on function public.mark_conversation_delivered(uuid,uuid) to authenticated;

-- Include receipt state in message pages for messages authored by the caller.
drop function if exists public.list_messages_v2(uuid, timestamptz, uuid, integer);
create function public.list_messages_v2(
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
  created_at timestamptz,
  reply_to_message_id uuid,
  reply_body text,
  reply_sender_id uuid,
  delivery_state text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_conv public.conversations%rowtype;
  v_peer uuid;
  v_hidden_before timestamptz;
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles p where p.user_id = v_uid) then
    raise exception using errcode = '42501', message = 'Verified account required.';
  end if;
  if p_conversation_id is null or ((p_before_created_at is null) <> (p_before_id is null)) then
    raise exception using errcode = '22023', message = 'Invalid conversation or pagination cursor.';
  end if;

  select c.* into v_conv from public.conversations c where c.id = p_conversation_id;
  if not found then raise exception using errcode = 'P0002', message = 'Conversation not found.'; end if;
  if v_conv.user_low <> v_uid and v_conv.user_high <> v_uid then
    raise exception using errcode = '42501', message = 'Not a conversation participant.';
  end if;

  v_peer := case when v_conv.user_low = v_uid then v_conv.user_high else v_conv.user_low end;
  select s.hidden_before into v_hidden_before
  from public.conversation_user_state s
  where s.conversation_id = p_conversation_id and s.user_id = v_uid;

  return query
  select
    m.id,
    m.conversation_id,
    m.sender_id,
    m.body,
    m.created_at,
    m.reply_to_message_id,
    case when rm.id is not null
      and not exists (select 1 from public.message_user_deletions rd where rd.message_id = rm.id and rd.user_id = v_uid)
      and (v_hidden_before is null or rm.created_at > v_hidden_before)
      then rm.body else null end,
    case when rm.id is not null
      and not exists (select 1 from public.message_user_deletions rd where rd.message_id = rm.id and rd.user_id = v_uid)
      and (v_hidden_before is null or rm.created_at > v_hidden_before)
      then rm.sender_id else null end,
    case
      when m.sender_id <> v_uid then null
      when peer_cp.last_read_at is not null
        and ((peer_cp.last_read_message_id is null and m.created_at <= peer_cp.last_read_at)
          or (peer_cp.last_read_message_id is not null
            and (m.created_at, m.id) <= (peer_cp.last_read_at, peer_cp.last_read_message_id))) then 'read'
      when peer_cp.last_delivered_message_id is not null
        and (m.created_at, m.id) <= (peer_cp.last_delivered_at, peer_cp.last_delivered_message_id) then 'delivered'
      else 'sent'
    end
  from public.messages m
  left join public.messages rm
    on rm.id = m.reply_to_message_id and rm.conversation_id = m.conversation_id
  left join public.conversation_participants peer_cp
    on peer_cp.conversation_id = m.conversation_id and peer_cp.user_id = v_peer
  where m.conversation_id = p_conversation_id
    and (v_hidden_before is null or m.created_at > v_hidden_before)
    and not exists (
      select 1 from public.message_user_deletions d
      where d.message_id = m.id and d.user_id = v_uid
    )
    and (p_before_created_at is null or (m.created_at, m.id) < (p_before_created_at, p_before_id))
  order by m.created_at desc, m.id desc
  limit least(greatest(coalesce(p_limit,50),1),100);
end;
$$;
revoke all on function public.list_messages_v2(uuid,timestamptz,uuid,integer) from public, anon;
grant execute on function public.list_messages_v2(uuid,timestamptz,uuid,integer) to authenticated;

-- Notify the sender when a recipient reads. Replace the old function to emit to both
-- participant topics; the existing monotonic read-cursor behavior is preserved.
create or replace function public.mark_conversation_read(p_conversation_id uuid)
returns timestamptz
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid := (select auth.uid());
  v_conv public.conversations%rowtype;
  v_peer uuid;
  v_now timestamptz;
  v_read_at timestamptz;
  v_result timestamptz;
begin
  if v_caller_id is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles p where p.user_id = v_caller_id) then
    raise exception using errcode = '42501', message = 'Verified account required.';
  end if;

  select c.* into v_conv from public.conversations c where c.id = p_conversation_id;
  if not found or (v_conv.user_low <> v_caller_id and v_conv.user_high <> v_caller_id) then
    raise exception using errcode = '42501', message = 'Not a conversation participant.';
  end if;
  v_peer := case when v_conv.user_low = v_caller_id then v_conv.user_high else v_conv.user_low end;
  v_now := pg_catalog.clock_timestamp();
  v_read_at := coalesce(v_conv.last_message_at, v_now);

  insert into public.conversation_participants(
    conversation_id, user_id, last_read_at, last_read_message_id, created_at, updated_at
  )
  values(p_conversation_id, v_caller_id, v_read_at, v_conv.last_message_id, v_now, v_now)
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
          then v_now else public.conversation_participants.updated_at end
  returning last_read_at into v_result;

  perform realtime.send(
    payload => pg_catalog.jsonb_build_object('kind','read_updated','conversation_id',p_conversation_id::text),
    event => 'chat_invalidation',
    topic => 'user:' || v_caller_id::text,
    private => true
  );
  perform realtime.send(
    payload => pg_catalog.jsonb_build_object('kind','read_updated','conversation_id',p_conversation_id::text),
    event => 'chat_invalidation',
    topic => 'user:' || v_peer::text,
    private => true
  );

  return v_result;
end;
$$;
revoke all on function public.mark_conversation_read(uuid) from public, anon;
grant execute on function public.mark_conversation_read(uuid) to authenticated;
