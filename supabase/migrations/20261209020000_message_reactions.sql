-- Message Emoji Reactions (Telegram-style, max 3 distinct reactions per user per message)
-- Creates:
--   1. public.message_reactions table + indexes + RLS + REVOKE direct writes
--   2. public.enforce_message_reaction_limit BEFORE INSERT trigger (defense-in-depth max 3 limit)
--   3. public.get_message_reactions(p_message_id uuid) RPC for targeted single-message realtime refresh
--   4. public.toggle_message_reaction(p_message_id uuid, p_emoji text) atomic RPC + chat_invalidation broadcast
--   5. Updated public.list_messages_v2(...) adding 21st column `reactions jsonb`

create table if not exists public.message_reactions (
  id uuid primary key default gen_random_uuid(),
  message_id uuid not null references public.messages(id) on delete cascade,
  user_id uuid not null references public.profiles(user_id) on delete cascade,
  emoji text not null,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  constraint message_reactions_emoji_valid check (
    pg_catalog.char_length(pg_catalog.btrim(emoji)) between 1 and 32
    and emoji = pg_catalog.btrim(emoji)
    and emoji !~ '[[:cntrl:][:space:]]'
  ),
  constraint message_reactions_unique_user_emoji unique (message_id, user_id, emoji)
);

create index if not exists message_reactions_message_created_idx
  on public.message_reactions (message_id, created_at, id);

create index if not exists message_reactions_message_user_idx
  on public.message_reactions (message_id, user_id);

alter table public.message_reactions enable row level security;

revoke all on table public.message_reactions from public, anon, authenticated;
grant select on table public.message_reactions to authenticated;

drop policy if exists message_reactions_select_participant on public.message_reactions;
create policy message_reactions_select_participant
  on public.message_reactions
  for select
  to authenticated
  using (
    (select public.is_verified_profile_owner())
    and exists (
      select 1 from public.profiles p
      where p.user_id = (select auth.uid())
    )
    and exists (
      select 1
      from public.messages m
      join public.conversations c on c.id = m.conversation_id
      left join public.conversation_user_state cus
        on cus.conversation_id = c.id and cus.user_id = (select auth.uid())
      where m.id = message_reactions.message_id
        and (c.user_low = (select auth.uid()) or c.user_high = (select auth.uid()))
        and (cus.hidden_before is null or m.created_at > cus.hidden_before)
        and not exists (
          select 1 from public.message_user_deletions mud
          where mud.message_id = m.id and mud.user_id = (select auth.uid())
        )
    )
  );

create or replace function public.enforce_message_reaction_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing_count integer;
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('message_reaction:' || new.message_id::text || ':' || new.user_id::text, 0)
  );

  select count(*)::integer
  into v_existing_count
  from public.message_reactions mr
  where mr.message_id = new.message_id
    and mr.user_id = new.user_id;

  if v_existing_count >= 3 then
    raise exception using errcode = '23514', message = 'Maximum of 3 reactions per message reached.';
  end if;

  return new;
end;
$$;

drop trigger if exists enforce_message_reaction_limit_trigger on public.message_reactions;
create trigger enforce_message_reaction_limit_trigger
  before insert on public.message_reactions
  for each row
  execute function public.enforce_message_reaction_limit();

create or replace function public.aggregate_message_reactions_json(
  p_message_id uuid,
  p_viewer_id uuid
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (
      select pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'emoji', grouped.emoji,
          'count', grouped.reaction_count,
          'reacted_by_me', grouped.reacted_by_me
        )
        order by grouped.first_created_at asc, grouped.emoji asc
      )
      from (
        select
          mr.emoji,
          count(*)::integer as reaction_count,
          bool_or(mr.user_id = p_viewer_id) as reacted_by_me,
          min(mr.created_at) as first_created_at
        from public.message_reactions mr
        where mr.message_id = p_message_id
        group by mr.emoji
      ) as grouped
    ),
    '[]'::jsonb
  );
$$;

revoke all on function public.aggregate_message_reactions_json(uuid, uuid) from public, anon, authenticated;

create or replace function public.get_message_reactions(
  p_message_id uuid
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_msg public.messages%rowtype;
  v_conv public.conversations%rowtype;
  v_hidden_before timestamptz;
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles p where p.user_id = v_uid) then
    raise exception using errcode = '42501', message = 'Verified account required.';
  end if;

  if p_message_id is null then
    raise exception using errcode = '22023', message = 'Message ID is required.';
  end if;

  select m.* into v_msg
  from public.messages m
  where m.id = p_message_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Message not found.';
  end if;

  select c.* into v_conv
  from public.conversations c
  where c.id = v_msg.conversation_id;

  if not found or (v_conv.user_low <> v_uid and v_conv.user_high <> v_uid) then
    raise exception using errcode = '42501', message = 'Not a conversation participant.';
  end if;

  select s.hidden_before into v_hidden_before
  from public.conversation_user_state s
  where s.conversation_id = v_msg.conversation_id and s.user_id = v_uid;

  if (v_hidden_before is not null and v_msg.created_at <= v_hidden_before)
     or exists (
       select 1 from public.message_user_deletions d
       where d.message_id = v_msg.id and d.user_id = v_uid
     ) then
    raise exception using errcode = 'P0002', message = 'Message is unavailable.';
  end if;

  return public.aggregate_message_reactions_json(p_message_id, v_uid);
end;
$$;

revoke all on function public.get_message_reactions(uuid) from public, anon;
grant execute on function public.get_message_reactions(uuid) to authenticated;

create or replace function public.toggle_message_reaction(
  p_message_id uuid,
  p_emoji text
)
returns table (
  message_id uuid,
  conversation_id uuid,
  action text,
  reactions jsonb
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_emoji text;
  v_msg public.messages%rowtype;
  v_conv public.conversations%rowtype;
  v_peer uuid;
  v_hidden_before timestamptz;
  v_existing_id uuid;
  v_user_reaction_count integer;
  v_action text;
  v_reactions jsonb;
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles p where p.user_id = v_uid) then
    raise exception using errcode = '42501', message = 'Verified account required.';
  end if;

  if p_message_id is null then
    raise exception using errcode = '22023', message = 'Message ID is required.';
  end if;

  v_emoji := pg_catalog.btrim(coalesce(p_emoji, ''), E' \t\r\n');
  if pg_catalog.char_length(v_emoji) not between 1 and 32
     or v_emoji ~ '[[:cntrl:][:space:]]' then
    raise exception using errcode = '22023', message = 'Valid reaction emoji is required.';
  end if;

  select m.* into v_msg
  from public.messages m
  where m.id = p_message_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Message not found.';
  end if;

  select c.* into v_conv
  from public.conversations c
  where c.id = v_msg.conversation_id;

  if not found or (v_conv.user_low <> v_uid and v_conv.user_high <> v_uid) then
    raise exception using errcode = '42501', message = 'Not a conversation participant.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('message_reaction:' || p_message_id::text || ':' || v_uid::text, 0)
  );

  select m.* into v_msg
  from public.messages m
  where m.id = p_message_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Message not found.';
  end if;

  select s.hidden_before into v_hidden_before
  from public.conversation_user_state s
  where s.conversation_id = v_msg.conversation_id and s.user_id = v_uid;

  if (v_hidden_before is not null and v_msg.created_at <= v_hidden_before)
     or exists (
       select 1 from public.message_user_deletions d
       where d.message_id = v_msg.id and d.user_id = v_uid
     ) then
    raise exception using errcode = 'P0002', message = 'Message is unavailable.';
  end if;

  v_peer := case when v_conv.user_low = v_uid then v_conv.user_high else v_conv.user_low end;

  select mr.id into v_existing_id
  from public.message_reactions mr
  where mr.message_id = p_message_id
    and mr.user_id = v_uid
    and mr.emoji = v_emoji;

  if v_existing_id is not null then
    delete from public.message_reactions mr
    where mr.id = v_existing_id;
    v_action := 'removed';
  else
    select count(*)::integer into v_user_reaction_count
    from public.message_reactions mr
    where mr.message_id = p_message_id
      and mr.user_id = v_uid;

    if v_user_reaction_count >= 3 then
      raise exception using errcode = '23514', message = 'Maximum of 3 reactions per message reached.';
    end if;

    insert into public.message_reactions (message_id, user_id, emoji)
    values (p_message_id, v_uid, v_emoji);
    v_action := 'added';
  end if;

  v_reactions := public.aggregate_message_reactions_json(p_message_id, v_uid);

  perform realtime.send(
    payload := pg_catalog.jsonb_build_object(
      'kind', 'reaction_updated',
      'conversation_id', v_msg.conversation_id::text,
      'message_id', p_message_id::text
    ),
    event := 'chat_invalidation',
    topic := 'user:' || v_peer::text,
    private := true
  );

  perform realtime.send(
    payload := pg_catalog.jsonb_build_object(
      'kind', 'reaction_updated',
      'conversation_id', v_msg.conversation_id::text,
      'message_id', p_message_id::text
    ),
    event := 'chat_invalidation',
    topic := 'user:' || v_uid::text,
    private := true
  );

  return query
  select p_message_id, v_msg.conversation_id, v_action, v_reactions;
end;
$$;

revoke all on function public.toggle_message_reaction(uuid, text) from public, anon;
grant execute on function public.toggle_message_reaction(uuid, text) to authenticated;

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
  delivery_state text,
  message_type text,
  media_path text,
  media_mime_type text,
  media_duration_ms integer,
  media_size_bytes integer,
  media_waveform jsonb,
  file_name text,
  file_size_bytes bigint,
  downloaded_at timestamptz,
  cloud_deleted_at timestamptz,
  cloud_expires_at timestamptz,
  reactions jsonb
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
    end,
    m.message_type,
    m.media_path,
    m.media_mime_type,
    m.media_duration_ms,
    m.media_size_bytes,
    m.media_waveform,
    m.file_name,
    m.file_size_bytes,
    m.downloaded_at,
    m.cloud_deleted_at,
    m.cloud_expires_at,
    public.aggregate_message_reactions_json(m.id, v_uid)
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
