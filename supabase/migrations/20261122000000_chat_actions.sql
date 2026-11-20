-- Chat actions: replies, per-user message/chat deletion, mute preferences, and bilateral deletion.
create table public.conversation_user_state (
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  user_id uuid not null references public.profiles(user_id) on delete cascade,
  hidden_before timestamptz,
  muted_until timestamptz,
  updated_at timestamptz not null default pg_catalog.now(),
  primary key (conversation_id, user_id)
);
create table public.message_user_deletions (
  message_id uuid not null references public.messages(id) on delete cascade,
  user_id uuid not null references public.profiles(user_id) on delete cascade,
  deleted_at timestamptz not null default pg_catalog.now(),
  primary key (message_id, user_id)
);
alter table public.conversation_user_state enable row level security;
alter table public.message_user_deletions enable row level security;
revoke all on table public.conversation_user_state, public.message_user_deletions from public, anon, authenticated;

alter table public.messages
  add column reply_to_message_id uuid references public.messages(id) on delete set null;
create index messages_reply_to_idx on public.messages(reply_to_message_id) where reply_to_message_id is not null;

create or replace function public.list_messages_v2(
  p_conversation_id uuid,
  p_before_created_at timestamptz default null,
  p_before_id uuid default null,
  p_limit integer default 50
)
returns table (
  id uuid, conversation_id uuid, sender_id uuid, body text, created_at timestamptz,
  reply_to_message_id uuid, reply_body text, reply_sender_id uuid
)
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_conv public.conversations%rowtype;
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
  select * into v_conv from public.conversations c where c.id = p_conversation_id;
  if not found then raise exception using errcode = 'P0002', message = 'Conversation not found.'; end if;
  if v_conv.user_low <> v_uid and v_conv.user_high <> v_uid then
    raise exception using errcode = '42501', message = 'Not a conversation participant.';
  end if;
  select s.hidden_before into v_hidden_before from public.conversation_user_state s
    where s.conversation_id = p_conversation_id and s.user_id = v_uid;
  return query
  select m.id, m.conversation_id, m.sender_id, m.body, m.created_at,
    m.reply_to_message_id,
    case when rm.id is not null and not exists (
      select 1 from public.message_user_deletions rd where rd.message_id = rm.id and rd.user_id = v_uid
    ) and (v_hidden_before is null or rm.created_at > v_hidden_before) then rm.body else null end,
    case when rm.id is not null and not exists (
      select 1 from public.message_user_deletions rd where rd.message_id = rm.id and rd.user_id = v_uid
    ) and (v_hidden_before is null or rm.created_at > v_hidden_before) then rm.sender_id else null end
  from public.messages m
  left join public.messages rm on rm.id = m.reply_to_message_id and rm.conversation_id = m.conversation_id
  where m.conversation_id = p_conversation_id
    and (v_hidden_before is null or m.created_at > v_hidden_before)
    and not exists (select 1 from public.message_user_deletions d where d.message_id = m.id and d.user_id = v_uid)
    and (p_before_created_at is null or (m.created_at, m.id) < (p_before_created_at, p_before_id))
  order by m.created_at desc, m.id desc
  limit least(greatest(coalesce(p_limit,50),1),100);
end;
$$;
revoke all on function public.list_messages_v2(uuid,timestamptz,uuid,integer) from public, anon;
grant execute on function public.list_messages_v2(uuid,timestamptz,uuid,integer) to authenticated;

create or replace function public.list_conversations_v2()
returns table (
  conversation_id uuid, peer_user_id uuid, peer_username text, peer_display_name text,
  is_friend boolean, last_message_id uuid, last_message_sender_id uuid, last_message_body text,
  last_message_created_at timestamptz, last_read_at timestamptz, unread_count bigint,
  created_at timestamptz, muted_until timestamptz
)
language plpgsql stable security definer set search_path = ''
as $$
declare v_uid uuid := (select auth.uid());
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles p where p.user_id = v_uid) then
    raise exception using errcode = '42501', message = 'Verified account required.';
  end if;
  return query
  select
    lc.conversation_id, lc.peer_user_id, lc.peer_username, lc.peer_display_name, lc.is_friend,
    lm.id, lm.sender_id, lm.body, lm.created_at, cp.last_read_at,
    (select count(*) from public.messages um
      where um.conversation_id = c.id and um.sender_id <> v_uid
        and (s.hidden_before is null or um.created_at > s.hidden_before)
        and not exists (select 1 from public.message_user_deletions ud where ud.message_id = um.id and ud.user_id = v_uid)
        and (cp.last_read_at is null
          or (cp.last_read_message_id is null and um.created_at > cp.last_read_at)
          or (cp.last_read_message_id is not null and (um.created_at,um.id) > (cp.last_read_at,cp.last_read_message_id)))
    ),
    lc.created_at, s.muted_until
  from public.list_conversations() lc
  join public.conversations c on c.id = lc.conversation_id
  left join public.conversation_user_state s on s.conversation_id = c.id and s.user_id = v_uid
  left join public.conversation_participants cp on cp.conversation_id = c.id and cp.user_id = v_uid
  left join lateral (
    select m.id, m.sender_id, m.body, m.created_at
    from public.messages m
    where m.conversation_id = c.id
      and (s.hidden_before is null or m.created_at > s.hidden_before)
      and not exists (select 1 from public.message_user_deletions d where d.message_id = m.id and d.user_id = v_uid)
    order by m.created_at desc, m.id desc limit 1
  ) lm on true
  where s.hidden_before is null or exists (
    select 1 from public.messages vm where vm.conversation_id = c.id
      and vm.created_at > s.hidden_before
      and not exists (select 1 from public.message_user_deletions vd where vd.message_id = vm.id and vd.user_id = v_uid)
  )
  order by coalesce(lm.created_at, lc.created_at) desc, lc.conversation_id desc;
end;
$$;
revoke all on function public.list_conversations_v2() from public, anon;
grant execute on function public.list_conversations_v2() to authenticated;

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
  v_body := pg_catalog.btrim(coalesce(p_body,''), E' \t\r\n');
  if pg_catalog.char_length(v_body) not between 1 and 2000 then
    raise exception using errcode = '23514', message = 'Message must be between 1 and 2000 characters.';
  end if;
  select * into v_conv from public.conversations c where c.id = p_conversation_id;
  if not found then raise exception using errcode = 'P0002', message = 'Conversation not found.'; end if;
  if v_conv.user_low <> v_uid and v_conv.user_high <> v_uid then
    raise exception using errcode = '42501', message = 'Not a conversation participant.';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_conv.user_low::text || ':' || v_conv.user_high::text, 0)
  );
  select * into v_conv from public.conversations c where c.id = p_conversation_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'Conversation not found.'; end if;
  v_peer := case when v_conv.user_low = v_uid then v_conv.user_high else v_conv.user_low end;
  if not exists (select 1 from public.friendships f where f.user_low = v_conv.user_low and f.user_high = v_conv.user_high) then
    raise exception using errcode = '42501', message = 'You can only send messages to active friends.';
  end if;
  if p_reply_to_message_id is not null and not exists (
    select 1 from public.messages r where r.id = p_reply_to_message_id and r.conversation_id = p_conversation_id
  ) then
    raise exception using errcode = '22023', message = 'The message being replied to is unavailable.';
  end if;
  insert into public.messages(conversation_id,sender_id,body,reply_to_message_id)
    values(p_conversation_id,v_uid,v_body,p_reply_to_message_id) returning * into v_msg;
  update public.conversations set last_message_id=v_msg.id,last_message_at=v_msg.created_at,updated_at=v_msg.created_at
    where id=p_conversation_id;
  insert into public.conversation_participants(conversation_id,user_id,last_read_at,last_read_message_id,created_at,updated_at)
    values(p_conversation_id,v_uid,v_msg.created_at,v_msg.id,v_msg.created_at,v_msg.created_at)
    on conflict(conversation_id,user_id) do update set last_read_at=excluded.last_read_at,
      last_read_message_id=excluded.last_read_message_id,updated_at=excluded.updated_at;
  insert into public.conversation_user_state(conversation_id,user_id,hidden_before)
    values(p_conversation_id,v_uid,null)
    on conflict(conversation_id,user_id) do nothing;
  perform realtime.send(payload:=pg_catalog.jsonb_build_object('kind','message_created','conversation_id',p_conversation_id::text,'message_id',v_msg.id::text),event:='chat_invalidation',topic:='user:'||v_peer::text,private:=true);
  perform realtime.send(payload:=pg_catalog.jsonb_build_object('kind','message_created','conversation_id',p_conversation_id::text,'message_id',v_msg.id::text),event:='chat_invalidation',topic:='user:'||v_uid::text,private:=true);
  return query select v_msg.id,v_msg.conversation_id,v_msg.sender_id,v_msg.body,v_msg.created_at,
    v_msg.reply_to_message_id,r.body,r.sender_id
    from (select 1) x left join public.messages r on r.id=v_msg.reply_to_message_id;
end;
$$;
revoke all on function public.send_message_v2(uuid,text,uuid) from public, anon;
grant execute on function public.send_message_v2(uuid,text,uuid) to authenticated;

create or replace function public.chat_delete_message(p_message_id uuid, p_for_both boolean)
returns boolean
language plpgsql volatile security definer set search_path = ''
as $$
declare v_uid uuid := (select auth.uid()); v_msg public.messages%rowtype; v_peer uuid;
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles p where p.user_id = v_uid) then raise exception using errcode='42501',message='Verified account required.'; end if;
  select m.* into v_msg from public.messages m where m.id=p_message_id;
  if not found then return true; end if;
  perform 1 from public.conversations c where c.id=v_msg.conversation_id for update;
  select m.* into v_msg from public.messages m where m.id=p_message_id;
  if not found then return true; end if;
  if not exists(select 1 from public.conversations c where c.id=v_msg.conversation_id and (c.user_low=v_uid or c.user_high=v_uid)) then
    raise exception using errcode='42501',message='Not a conversation participant.';
  end if;
  select case when user_low=v_uid then user_high else user_low end into v_peer from public.conversations where id=v_msg.conversation_id;
  if p_for_both then
    update public.conversation_participants cp
    set last_read_message_id = (
          select previous_message.id from public.messages previous_message
          where previous_message.conversation_id = v_msg.conversation_id
            and (previous_message.created_at, previous_message.id) < (v_msg.created_at, v_msg.id)
          order by previous_message.created_at desc, previous_message.id desc
          limit 1
        ),
        last_read_at = (
          select previous_message.created_at from public.messages previous_message
          where previous_message.conversation_id = v_msg.conversation_id
            and (previous_message.created_at, previous_message.id) < (v_msg.created_at, v_msg.id)
          order by previous_message.created_at desc, previous_message.id desc
          limit 1
        ),
        updated_at = pg_catalog.now()
    where cp.conversation_id = v_msg.conversation_id
      and cp.last_read_message_id = p_message_id;
    delete from public.messages where id=p_message_id;
    update public.conversations c set
      last_message_id=(select m.id from public.messages m where m.conversation_id=c.id order by m.created_at desc,m.id desc limit 1),
      last_message_at=(select m.created_at from public.messages m where m.conversation_id=c.id order by m.created_at desc,m.id desc limit 1),
      updated_at=pg_catalog.now()
    where c.id=v_msg.conversation_id;
    perform realtime.send(payload:=pg_catalog.jsonb_build_object('kind','message_deleted','conversation_id',v_msg.conversation_id::text,'message_id',p_message_id::text),event:='chat_invalidation',topic:='user:'||v_peer::text,private:=true);
  else
    insert into public.message_user_deletions(message_id,user_id) values(p_message_id,v_uid) on conflict do nothing;
  end if;
  perform realtime.send(payload:=pg_catalog.jsonb_build_object('kind','message_deleted','conversation_id',v_msg.conversation_id::text,'message_id',p_message_id::text),event:='chat_invalidation',topic:='user:'||v_uid::text,private:=true);
  return true;
end;
$$;
revoke all on function public.chat_delete_message(uuid,boolean) from public, anon;
grant execute on function public.chat_delete_message(uuid,boolean) to authenticated;

create or replace function public.chat_delete_conversation(p_conversation_id uuid, p_for_both boolean)
returns boolean
language plpgsql volatile security definer set search_path = ''
as $$
declare v_uid uuid := (select auth.uid()); v_conv public.conversations%rowtype; v_peer uuid; v_now timestamptz:=pg_catalog.clock_timestamp();
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles p where p.user_id = v_uid) then raise exception using errcode='42501',message='Verified account required.'; end if;
  select * into v_conv from public.conversations c where c.id=p_conversation_id for update;
  if not found then return true; end if;
  if v_conv.user_low<>v_uid and v_conv.user_high<>v_uid then raise exception using errcode='42501',message='Not a conversation participant.'; end if;
  v_peer:=case when v_conv.user_low=v_uid then v_conv.user_high else v_conv.user_low end;
  if p_for_both then
    perform realtime.send(payload:=pg_catalog.jsonb_build_object('kind','conversation_deleted','conversation_id',p_conversation_id::text),event:='chat_invalidation',topic:='user:'||v_peer::text,private:=true);
    delete from public.conversations where id=p_conversation_id;
  else
    insert into public.conversation_user_state(conversation_id,user_id,hidden_before,updated_at)
      values(p_conversation_id,v_uid,v_now,v_now)
      on conflict(conversation_id,user_id) do update set hidden_before=excluded.hidden_before,muted_until=null,updated_at=excluded.updated_at;
  end if;
  perform realtime.send(payload:=pg_catalog.jsonb_build_object('kind','conversation_deleted','conversation_id',p_conversation_id::text),event:='chat_invalidation',topic:='user:'||v_uid::text,private:=true);
  return true;
end;
$$;
revoke all on function public.chat_delete_conversation(uuid,boolean) from public, anon;
grant execute on function public.chat_delete_conversation(uuid,boolean) to authenticated;

create or replace function public.chat_set_mute(p_conversation_id uuid, p_muted_until timestamptz)
returns timestamptz
language plpgsql volatile security definer set search_path = ''
as $$
declare v_uid uuid := (select auth.uid());
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles p where p.user_id = v_uid) then raise exception using errcode='42501',message='Verified account required.'; end if;
  if not exists(select 1 from public.conversations c where c.id=p_conversation_id and (c.user_low=v_uid or c.user_high=v_uid)) then
    raise exception using errcode='42501',message='Not a conversation participant.';
  end if;
  insert into public.conversation_user_state(conversation_id,user_id,muted_until,updated_at)
    values(p_conversation_id,v_uid,p_muted_until,pg_catalog.now())
    on conflict(conversation_id,user_id) do update set muted_until=excluded.muted_until,updated_at=excluded.updated_at;
  return p_muted_until;
end;
$$;
revoke all on function public.chat_set_mute(uuid,timestamptz) from public, anon;
grant execute on function public.chat_set_mute(uuid,timestamptz) to authenticated;
